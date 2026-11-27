/**
 * Tone governance: readability metrics (Flesch-Kincaid), modality and jargon heuristics, and the
 * AI tone check (`assessTone`) that compares each clause with the active tone profile + samples.
 *
 * Pure helpers are unit-tested; the LLM is injected (defaults to Bedrock completeJson) so tests can mock it.
 */
import { completeJson } from '../llm';

export interface ToneProfile {
    id: string; version: number; name: string; dos: string[]; donts: string[];
    reading_level: number; voice: string; strictness?: string | null;
}
export interface ToneSample { title?: string | null; body: string }
export interface ToneClause { clauseId?: string | null; eid: string; heading?: string | null; text: string }

export interface ClauseToneResult {
    clauseId: string | null; eid: string; toneMatch: number; grade: number; score: number;
    issues: string[]; suggestion: string | null; flagged: boolean;
}
export interface ToneResult {
    profileId: string; profileVersion: number; score: number; threshold: number;
    readability: { grade: number; ease: number; target: number; score: number };
    modality: Record<string, number>; jargon: string[]; summary: string;
    clauses: ClauseToneResult[]; flagged: ClauseToneResult[];
}

export type JsonLlm = <T>(system: string, user: string, maxTokens?: number) => Promise<T>;

// ------------------------------------------------------------------ readability

/** Heuristic English syllable count (good enough for Flesch-Kincaid). */
export function countSyllables(word: string): number {
    let w = word.toLowerCase().replace(/[^a-z]/g, '');
    if (!w) return 0;
    if (w.length <= 3) return 1;
    w = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
    const groups = w.match(/[aeiouy]{1,2}/g);
    return Math.max(1, groups ? groups.length : 1);
}

const words = (text: string) => text.match(/[A-Za-z][A-Za-z'’-]*/g) ?? [];
const sentences = (text: string) => Math.max(1, (text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? []).filter((s) => /[A-Za-z]/.test(s)).length);

/** Flesch-Kincaid grade level and Flesch reading ease. */
export function readability(text: string): { grade: number; ease: number; words: number; sentences: number } {
    const ws = words(text);
    if (!ws.length) return { grade: 0, ease: 100, words: 0, sentences: 0 };
    const s = sentences(text);
    const syl = ws.reduce((n, w) => n + countSyllables(w), 0);
    const wps = ws.length / s, spw = syl / ws.length;
    const r1 = (n: number) => Math.round(n * 10) / 10;
    return { grade: r1(Math.max(0, 0.39 * wps + 11.8 * spw - 15.59)), ease: r1(206.835 - 1.015 * wps - 84.6 * spw), words: ws.length, sentences: s };
}

/** 100 at/below the target grade; -12 points per grade above it. */
export const readabilityScore = (grade: number, target: number) => Math.max(0, Math.min(100, Math.round(100 - 12 * Math.max(0, grade - target))));

const MODALS = ['must', 'must not', 'shall', 'shall not', 'should', 'may', 'will', 'required', 'prohibited'] as const;
/** Counts of modal verbs / obligation words (case-insensitive, whole words; "must not" not double-counted as "must"). */
export function modalityProfile(text: string): Record<string, number> {
    const t = ` ${text.toLowerCase()} `;
    const out: Record<string, number> = {};
    for (const m of MODALS) {
        const re = new RegExp(`\\b${m.replace(' ', '\\s+')}\\b`, 'g');
        out[m] = (t.match(re) ?? []).length;
    }
    out['must'] -= out['must not'];
    out['shall'] -= out['shall not'];
    return out;
}

export const DEFAULT_JARGON = ['hereby', 'herein', 'hereinafter', 'thereof', 'whereas', 'aforementioned', 'notwithstanding', 'pursuant to',
    'in accordance with', 'utilize', 'leverage', 'synergy', 'heretofore', 'forthwith', 'inter alia', 'shall'];

export function jargonTerms(text: string, list: string[] = DEFAULT_JARGON): string[] {
    const t = text.toLowerCase();
    return list.filter((j) => new RegExp(`\\b${j.replace(/\s+/g, '\\s+')}\\b`).test(t));
}

// ------------------------------------------------------------------ scoring

const clamp = (n: number) => Math.max(0, Math.min(100, n));

/** Clause score = 70% AI tone match + 30% readability vs target. */
export const clauseScore = (toneMatch: number, grade: number, target: number) =>
    Math.round(0.7 * clamp(toneMatch) + 0.3 * readabilityScore(grade, target));

/**
 * Combine per-clause LLM judgements with local readability into the overall result.
 * Overall score = word-count-weighted mean of clause scores (short headings matter less).
 */
export function scoreTone(
    clauses: ToneClause[], judged: { eid: string; toneMatch?: number; issues?: string[]; suggestion?: string | null }[],
    profile: Pick<ToneProfile, 'id' | 'version' | 'reading_level'>, threshold: number, summary = '',
): ToneResult {
    const byEid = new Map(judged.map((j) => [String(j.eid), j]));
    const target = Number(profile.reading_level) || 9;
    let wsum = 0, total = 0;
    const out: ClauseToneResult[] = clauses.map((c) => {
        const j = byEid.get(c.eid);
        const r = readability(c.text);
        const toneMatch = j?.toneMatch == null || Number.isNaN(Number(j.toneMatch)) ? 75 : clamp(Number(j.toneMatch));
        const score = clauseScore(toneMatch, r.grade, target);
        const w = Math.max(1, r.words);
        wsum += w; total += w * score;
        return {
            clauseId: c.clauseId ?? null, eid: c.eid, toneMatch, grade: r.grade, score,
            issues: (j?.issues ?? []).map(String).slice(0, 5), suggestion: j?.suggestion ? String(j.suggestion) : null,
            flagged: score < threshold,
        };
    });
    const all = clauses.map((c) => c.text).join('\n');
    const r = readability(all);
    return {
        profileId: profile.id, profileVersion: profile.version,
        score: wsum ? Math.round((total / wsum) * 10) / 10 : 0, threshold,
        readability: { grade: r.grade, ease: r.ease, target, score: readabilityScore(r.grade, target) },
        modality: modalityProfile(all), jargon: jargonTerms(all), summary,
        clauses: out, flagged: out.filter((c) => c.flagged),
    };
}

// ------------------------------------------------------------------ prompt

export const MAX_TONE_CLAUSES = 60;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);

export function profileBlock(profile: ToneProfile, samples: ToneSample[]): string {
    return [
        `TONE PROFILE v${profile.version}: ${profile.name}`,
        `Voice: ${profile.voice}. Target reading level: Flesch-Kincaid grade ${profile.reading_level} or lower.`,
        profile.strictness ? `Obligation wording: ${profile.strictness}` : '',
        profile.dos.length ? `DO:\n${profile.dos.map((d) => `- ${d}`).join('\n')}` : '',
        profile.donts.length ? `DON'T:\n${profile.donts.map((d) => `- ${d}`).join('\n')}` : '',
        samples.length ? `STYLE EXAMPLES (match this voice; do not copy content):\n${samples.slice(0, 5).map((s, i) => `<example ${i + 1}${s.title ? ` title="${s.title}"` : ''}>\n${clip(s.body, 1200)}\n</example>`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n');
}

export function buildTonePrompt(profile: ToneProfile, samples: ToneSample[], clauses: ToneClause[]) {
    const system = `You are a policy style editor. Compare each clause with the house tone profile and its style examples.
For each clause return toneMatch (0-100: how well voice, plain language, modality and jargon match the profile),
up to 3 short issues, and — only when toneMatch < 80 — a rewritten clause in the profile's style that keeps the exact meaning and obligations.
${profileBlock(profile, samples)}`;
    const user = `Clauses (JSON):\n${JSON.stringify(clauses.slice(0, MAX_TONE_CLAUSES).map((c) => ({ eid: c.eid, heading: c.heading || undefined, text: clip(c.text, 700) })))}
Return: {"summary": "<one sentence>", "clauses": [{"eid": "...", "toneMatch": 0-100, "issues": ["..."], "suggestion": "..." | null}]}`;
    return { system, user };
}

/** Run the AI tone check. Clauses with no prose (empty) are skipped. */
export async function assessTone(
    p: { profile: ToneProfile; samples: ToneSample[]; clauses: ToneClause[]; threshold: number },
    llm: JsonLlm = completeJson,
): Promise<ToneResult> {
    const clauses = p.clauses.filter((c) => c.text?.trim()).slice(0, MAX_TONE_CLAUSES);
    if (!clauses.length) return scoreTone([], [], p.profile, p.threshold, 'No text to assess');
    const { system, user } = buildTonePrompt(p.profile, p.samples, clauses);
    const out = await llm<{ summary?: string; clauses?: any[] }>(system, user, 3000);
    return scoreTone(clauses, Array.isArray(out?.clauses) ? out.clauses : [], p.profile, p.threshold, String(out?.summary ?? ''));
}

// ------------------------------------------------------------------ re-evaluation triggers

export interface ReevalInput {
    activeProfileId: string | null;
    checkedProfileId: string | null;           // policy_version.tone_profile_version_id
    lastReviewAt: Date | string | null;        // max(publish, approval, 'reviewed' event)
    lastAssessedAt: Date | string | null;      // latest assessment against the ACTIVE profile
    overdueDays: number;
    now?: Date;
}

/** Why (if at all) a published version needs a tone re-evaluation. */
export function reevaluationReasons(i: ReevalInput): ('overdue' | 'profile_changed')[] {
    if (!i.activeProfileId) return [];
    const now = i.now ?? new Date();
    const cutoff = now.getTime() - i.overdueDays * 86400_000;
    const ts = (d: Date | string | null) => (d == null ? null : new Date(d).getTime());
    const assessed = ts(i.lastAssessedAt);
    if (assessed != null && assessed > cutoff) return []; // already checked against the active profile within the window
    const reasons: ('overdue' | 'profile_changed')[] = [];
    const rev = ts(i.lastReviewAt);
    if (rev == null || rev < cutoff) reasons.push('overdue');
    if (i.checkedProfileId !== i.activeProfileId) reasons.push('profile_changed');
    return reasons;
}

/** A refresh review opens when the score is below threshold and none is open already. */
export const shouldOpenRefresh = (score: number, threshold: number, hasOpenRefresh: boolean) => !hasOpenRefresh && score < threshold;

/**
 * Orchestrates one re-evaluation: assess -> store -> maybe open a refresh review.
 * All side effects are injected so the decision logic is testable without a DB.
 */
export async function reevaluate(deps: {
    assess: () => Promise<ToneResult>;
    store: (r: ToneResult) => Promise<string>;
    hasOpenRefresh: () => Promise<boolean>;
    openRefresh: (r: ToneResult, assessmentId: string) => Promise<string>;
}): Promise<{ score: number; assessmentId: string; refreshRequestId: string | null }> {
    const r = await deps.assess();
    const assessmentId = await deps.store(r);
    const refreshRequestId = shouldOpenRefresh(r.score, r.threshold, await deps.hasOpenRefresh()) ? await deps.openRefresh(r, assessmentId) : null;
    return { score: r.score, assessmentId, refreshRequestId };
}
