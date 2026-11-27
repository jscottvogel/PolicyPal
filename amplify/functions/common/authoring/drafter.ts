/**
 * AI drafting from controls.
 *
 * Licensing rule: control statement text is only sent to the model when we are allowed to use it
 * (SCF, NIST, HIPAA, GDPR, other open frameworks, or text the customer uploaded under licence —
 * metadata.licensed / metadata.source = 'licensed-upload'). ISO 27001, PCI DSS and SOC 2 (AICPA TSC)
 * controls are drafted from their ref + title only unless licensed text was imported.
 *
 * The draft is Markdown whose clauses end with control tags like `[[C1, C4]]`; `parseControlTags`
 * strips them and returns which block maps to which controls (so mappings are created on save).
 */
import { complete } from '../llm';
import { profileBlock, type ToneProfile, type ToneSample } from './tone';

export interface DraftControl {
    id: string; ref: string; title: string; description?: string | null; family?: string | null;
    framework: string; metadata?: Record<string, any> | null;
}
export interface PromptControl { tag: string; id: string; framework: string; ref: string; title: string; text?: string }

/** Framework keys whose control text is copyrighted (title only unless licensed import). */
export const COPYRIGHTED_FRAMEWORKS = ['iso27001-2022', 'pci-dss-4', 'soc2-tsc'];
export const isCopyrightedFramework = (key: string) =>
    COPYRIGHTED_FRAMEWORKS.includes(key) || /^(iso[-_]?27\d{3}|iso\/iec|pci|soc[-_ ]?2|aicpa)/i.test(key);
export const isLicensedText = (md: Record<string, any> | null | undefined) =>
    !!md && (md.licensed === true || md.source === 'licensed-upload');

/** May this control's statement text go to the model? */
export function canSendText(c: Pick<DraftControl, 'framework' | 'metadata' | 'description'>): boolean {
    if (!c.description?.trim()) return false;
    if (c.metadata?.stub) return false;
    if (isCopyrightedFramework(c.framework)) return isLicensedText(c.metadata);
    return true;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);
export const MAX_DRAFT_CONTROLS = 40;

/** Assign short tags (C1..Cn) and apply the licensing rule. */
export function promptControls(controls: DraftControl[]): PromptControl[] {
    return controls.slice(0, MAX_DRAFT_CONTROLS).map((c, i) => ({
        tag: `C${i + 1}`, id: c.id, framework: c.framework, ref: c.ref, title: c.title,
        ...(canSendText(c) ? { text: clip(c.description!.replace(/\s+/g, ' ').trim(), 700) } : {}),
    }));
}

export interface DraftOptions {
    title: string; audience?: string; organization?: string; sections?: string[]; instructions?: string;
}

export const DEFAULT_SECTIONS = ['Purpose', 'Scope', 'Roles and responsibilities', 'Policy statements', 'Exceptions', 'Enforcement', 'Review'];

const controlLine = (c: PromptControl) => `${c.tag} | ${c.framework} ${c.ref} | ${c.title}${c.text ? ` | ${c.text}` : ' | (title only)'}`;

export function buildDraftPrompt(controls: PromptControl[], o: DraftOptions, profile: ToneProfile | null, samples: ToneSample[]) {
    const sections = (o.sections?.length ? o.sections : DEFAULT_SECTIONS).map((s) => String(s).trim()).filter(Boolean);
    const system = `You draft organisational policies in Markdown from compliance controls.
Rules:
- Start sections at "##" (no "#" title). Use exactly these sections, in order: ${sections.join('; ')}.
- Write each requirement as its own paragraph or list item.
- End EVERY paragraph or list item that satisfies one or more controls with a tag listing them, e.g. "... within 24 hours. [[C2, C5]]". Use only the given tags. Headings never get tags.
- Address every control at least once where it makes sense; never invent controls, laws or numbers not implied by the controls or instructions.
- For controls marked "(title only)" write the requirement from the title in your own words; do not reproduce standard text you may remember.
- Output only the Markdown policy, no preamble.
${profile ? `\n${profileBlock(profile, samples)}` : ''}`;
    const user = [
        `Policy title: ${o.title}`,
        o.audience ? `Audience: ${o.audience}` : '',
        o.organization ? `Organisation details: ${o.organization}` : '',
        o.instructions ? `Extra instructions: ${clip(o.instructions, 1500)}` : '',
        `Controls (tag | framework ref | title | statement):\n${controls.map(controlLine).join('\n')}`,
    ].filter(Boolean).join('\n\n');
    return { system, user };
}

export function buildRewritePrompt(clause: string, o: { instructions?: string; controls?: PromptControl[] }, profile: ToneProfile | null, samples: ToneSample[]) {
    const system = `You rewrite a single policy clause. Keep its meaning and every obligation; keep any trailing control tag like [[C1, C2]] exactly.
Return only the rewritten clause text (Markdown allowed, no preamble).${profile ? `\n\n${profileBlock(profile, samples)}` : ''}`;
    const user = [
        `Clause:\n${clip(clause, 3000)}`,
        o.instructions ? `Instructions: ${clip(o.instructions, 800)}` : 'Instructions: improve clarity and match the tone profile.',
        o.controls?.length ? `Controls it covers:\n${o.controls.map(controlLine).join('\n')}` : '',
    ].filter(Boolean).join('\n\n');
    return { system, user };
}

// ------------------------------------------------------------------ tags

export interface TaggedBlock { text: string; tags: string[] }
export const TAG_RE = /\s*\[\[\s*((?:C\d+\s*,?\s*)+)\]\]/gi;

/** Normalise block text for matching against parsed clause text. */
export const normBlock = (s: string) => s.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').replace(/[*_`>#]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Strip `[[C1, C2]]` tags from the Markdown and report the blocks (paragraphs / list items) they were on.
 * Unknown tags (not in `known`) are dropped and reported.
 */
export function parseControlTags(markdown: string, known?: Set<string>): { markdown: string; blocks: TaggedBlock[]; unknown: string[] } {
    const blocks: TaggedBlock[] = [];
    const unknown = new Set<string>();
    const lines = markdown.replace(/\r\n/g, '\n').split('\n');
    const out = lines.map((line) => {
        const tags: string[] = [];
        const clean = line.replace(TAG_RE, (_m, list: string) => {
            for (const t of list.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean)) {
                if (known && !known.has(t)) unknown.add(t);
                else if (!tags.includes(t)) tags.push(t);
            }
            return '';
        }).replace(/\s+$/, '');
        if (tags.length && !/^\s*#/.test(clean)) blocks.push({ text: clean.trim(), tags });
        return clean;
    });
    // a tag on a paragraph's last line covers the whole paragraph: widen block text backwards
    for (const b of blocks) {
        const i = out.findIndex((l) => l.trim() === b.text);
        if (i < 0 || /^\s*(?:[-*+]|\d+[.)])\s+/.test(out[i])) continue;
        let s = i;
        while (s > 0 && out[s - 1].trim() && !/^\s*(#|[-*+]\s|\d+[.)]\s)/.test(out[s - 1])) s--;
        b.text = out.slice(s, i + 1).map((l) => l.trim()).join(' ');
    }
    return { markdown: out.join('\n'), blocks, unknown: [...unknown] };
}

/** Which selected controls the draft addresses (by tag) and which are missing. */
export function draftCoverage(blocks: TaggedBlock[], controls: PromptControl[]) {
    const hit = new Map<string, number>();
    for (const b of blocks) for (const t of b.tags) hit.set(t, (hit.get(t) ?? 0) + 1);
    return {
        covered: controls.filter((c) => hit.has(c.tag)).map((c) => ({ ...c, clauses: hit.get(c.tag)! })),
        missing: controls.filter((c) => !hit.has(c.tag)),
        percent: controls.length ? Math.round((100 * controls.filter((c) => hit.has(c.tag)).length) / controls.length) : 0,
    };
}

/**
 * Match tagged blocks to saved clause rows (by normalised text) -> [{clauseId, controlId}] pairs.
 */
export function matchBlocksToClauses(
    blocks: TaggedBlock[], clauses: { clause_id: string; text: string; heading?: string | null }[], tagToControl: Map<string, string>,
): { clauseId: string; controlId: string }[] {
    const rows = clauses.map((c) => ({ id: c.clause_id, n: normBlock(c.text ?? '') })).filter((c) => c.n);
    const pairs = new Map<string, { clauseId: string; controlId: string }>();
    for (const b of blocks) {
        const n = normBlock(b.text);
        if (!n) continue;
        const hit = rows.find((r) => r.n === n) ?? rows.find((r) => r.n.length > 20 && (n.includes(r.n) || r.n.includes(n)))
            ?? rows.find((r) => r.n.slice(0, 60) === n.slice(0, 60));
        if (!hit) continue;
        for (const t of b.tags) {
            const controlId = tagToControl.get(t);
            if (controlId) pairs.set(`${hit.id}:${controlId}`, { clauseId: hit.id, controlId });
        }
    }
    return [...pairs.values()];
}

// ------------------------------------------------------------------ LLM calls

export type TextLlm = (system: string, user: string, maxTokens?: number, temperature?: number) => Promise<string>;

const stripFences = (s: string) => s.replace(/^\s*```(?:markdown|md)?\s*\n/i, '').replace(/\n```\s*$/, '').trim();

export async function generateDraft(
    controls: DraftControl[], o: DraftOptions, profile: ToneProfile | null, samples: ToneSample[], llm: TextLlm = complete,
) {
    const pcs = promptControls(controls);
    const { system, user } = buildDraftPrompt(pcs, o, profile, samples);
    const raw = stripFences(await llm(system, user, 3500, 0.3));
    const parsed = parseControlTags(raw, new Set(pcs.map((c) => c.tag)));
    return { markdown: raw, controls: pcs, coverage: draftCoverage(parsed.blocks, pcs), unknownTags: parsed.unknown };
}

export async function rewriteClause(
    clause: string, o: { instructions?: string; controls?: PromptControl[] }, profile: ToneProfile | null, samples: ToneSample[], llm: TextLlm = complete,
) {
    const { system, user } = buildRewritePrompt(clause, o, profile, samples);
    return stripFences(await llm(system, user, 800, 0.3));
}
