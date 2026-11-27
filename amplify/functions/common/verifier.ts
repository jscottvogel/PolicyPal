/**
 * Answer verification: Bedrock LLM-as-judge NLI.
 * The LLM splits the answer into atomic claims (each tied to the sentence it came
 * from) and labels each against the retrieved clauses. Scoring/filtering are pure
 * functions so they can be unit-tested with a mocked LLM.
 */
import { completeJson } from './llm';

export type NliLabel = 'entailment' | 'neutral' | 'contradiction';

export interface Claim {
    text: string;
    sentence: string;          // exact sentence of the answer the claim came from
    label: NliLabel;
    score: number;             // judge confidence in the label, 0..1
    clauseIds: number[];       // 1-based indices into the clause list shown to the judge
    factual: boolean;          // false for hedges / "contact HR" / greetings: excluded from scoring
}

export interface Verification {
    claims: Claim[];
    supportedRatio: number;
    confidence: number;
    contradiction: boolean;
    removedSentences: string[];
    answer: string;            // answer with unsupported sentences removed
    error?: string;
}

export interface VerifiableClause { text: string; heading?: string | null; num?: string | null; docTitle?: string | null }

const LABELS: NliLabel[] = ['entailment', 'neutral', 'contradiction'];

export function normalizeClaims(raw: unknown): Claim[] {
    const list = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.claims) ? (raw as any).claims : [];
    return list
        .filter((c: any) => c && typeof c.text === 'string')
        .map((c: any) => ({
            text: c.text,
            sentence: typeof c.sentence === 'string' ? c.sentence : c.text,
            label: LABELS.includes(c.label) ? c.label : 'neutral',
            score: Math.min(1, Math.max(0, Number(c.score) || 0)),
            clauseIds: Array.isArray(c.clauseIds) ? c.clauseIds.map(Number).filter(Number.isFinite) : [],
            factual: c.factual !== false,
        }));
}

/**
 * supportedRatio = entailed factual claims / factual claims.
 * confidence     = mean over factual claims of (entailment ? score : 0),
 *                  capped at 0.3 if any contradiction. No factual claims -> 0.
 */
export function scoreClaims(claims: Claim[]): { supportedRatio: number; confidence: number; contradiction: boolean } {
    const factual = claims.filter((c) => c.factual);
    const contradiction = factual.some((c) => c.label === 'contradiction');
    if (!factual.length) return { supportedRatio: 0, confidence: 0, contradiction };
    const entailed = factual.filter((c) => c.label === 'entailment');
    const supportedRatio = entailed.length / factual.length;
    let confidence = entailed.reduce((s, c) => s + c.score, 0) / factual.length;
    if (contradiction) confidence = Math.min(confidence, 0.3);
    return { supportedRatio: round(supportedRatio), confidence: round(confidence), contradiction };
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Drops sentences whose factual claims are all unsupported (neutral/contradiction).
 * A sentence with at least one entailed claim is kept. If everything would be
 * removed, the original answer is returned unchanged (caller escalates instead).
 */
export function filterUnsupported(answer: string, claims: Claim[]): { answer: string; removed: string[] } {
    const bySentence = new Map<string, Claim[]>();
    for (const c of claims.filter((c) => c.factual)) {
        const key = c.sentence.trim();
        if (!key) continue;
        bySentence.set(key, [...(bySentence.get(key) ?? []), c]);
    }
    const removed: string[] = [];
    let out = answer;
    for (const [sentence, cs] of bySentence) {
        if (cs.some((c) => c.label === 'entailment')) continue;
        if (!out.includes(sentence)) continue;
        out = out.replace(sentence, '');
        removed.push(sentence);
    }
    out = out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/ {2,}/g, ' ').trim();
    if (!out || !/[\p{L}\p{N}]/u.test(out)) return { answer, removed: [] };
    return { answer: out, removed };
}

const SYSTEM = `You are a strict natural-language-inference judge for an HR policy assistant.
Given numbered policy CLAUSES and an ANSWER, split the ANSWER into atomic factual claims.
For each claim output: {"text": claim, "sentence": the exact sentence of the ANSWER it came from (verbatim, including any [n] markers),
"label": "entailment" | "neutral" | "contradiction" (relative to the clauses only, no outside knowledge),
"score": your confidence 0..1, "clauseIds": [clause numbers that support or contradict it], "factual": false only for
non-factual text like greetings, hedges or advice to contact HR}.
Output {"claims": [...]}.`;

export function buildJudgePrompt(answer: string, clauses: VerifiableClause[]): string {
    const ctx = clauses.map((c, i) =>
        `[${i + 1}] ${[c.docTitle, c.num, c.heading].filter(Boolean).join(' — ')}\n${c.text}`).join('\n\n');
    return `CLAUSES:\n${ctx || '(none)'}\n\nANSWER:\n${answer}`;
}

export type JudgeFn = (system: string, user: string) => Promise<unknown>;

export async function verifyAnswer(answer: string, clauses: VerifiableClause[], judge: JudgeFn = (s, u) => completeJson(s, u, 2000)): Promise<Verification> {
    try {
        const claims = normalizeClaims(await judge(SYSTEM, buildJudgePrompt(answer, clauses)));
        const s = scoreClaims(claims);
        const f = filterUnsupported(answer, claims);
        return { claims, ...s, removedSentences: f.removed, answer: f.answer };
    } catch (e) {
        console.error('[verifier] judge failed', e);
        return { claims: [], supportedRatio: 0, confidence: 0, contradiction: false, removedSentences: [], answer, error: (e as Error).message };
    }
}
