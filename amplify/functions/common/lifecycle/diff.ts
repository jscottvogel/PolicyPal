/** Clause-level diff between two policy versions, word-level for modified clauses. */
import { diffWords } from 'diff';

export interface DiffClause { clauseId: string; eid: string; heading?: string | null; text: string; ordinal: number }
export interface WordChunk { type: 'add' | 'del' | 'eq'; text: string }
export interface ClauseDiff {
    clauseId: string;
    eid: string;
    change: 'added' | 'removed' | 'modified' | 'unchanged';
    before: string | null;
    after: string | null;
    words?: WordChunk[];
}

export const wordDiff = (a: string, b: string): WordChunk[] =>
    diffWords(a, b).map((p) => ({ type: p.added ? 'add' : p.removed ? 'del' : 'eq', text: p.value }));

const full = (c: DiffClause) => (c.heading ? `${c.heading}\n` : '') + c.text;

export function diffClauses(from: DiffClause[], to: DiffClause[]): ClauseDiff[] {
    const fromMap = new Map(from.map((c) => [c.clauseId, c]));
    const toIds = new Set(to.map((c) => c.clauseId));
    const out: ClauseDiff[] = [];
    for (const c of [...to].sort((a, b) => a.ordinal - b.ordinal)) {
        const prev = fromMap.get(c.clauseId);
        if (!prev) { out.push({ clauseId: c.clauseId, eid: c.eid, change: 'added', before: null, after: full(c) }); continue; }
        const a = full(prev), b = full(c);
        if (a === b) out.push({ clauseId: c.clauseId, eid: c.eid, change: 'unchanged', before: a, after: b });
        else out.push({ clauseId: c.clauseId, eid: c.eid, change: 'modified', before: a, after: b, words: wordDiff(a, b) });
    }
    // removed clauses: insert after the nearest preceding surviving clause (by old ordinal)
    for (const c of [...from].sort((a, b) => a.ordinal - b.ordinal)) {
        if (toIds.has(c.clauseId)) continue;
        const prevSurvivor = [...from].filter((p) => p.ordinal < c.ordinal && toIds.has(p.clauseId)).pop();
        const idx = prevSurvivor ? out.findIndex((o) => o.clauseId === prevSurvivor.clauseId) + 1 : 0;
        out.splice(idx, 0, { clauseId: c.clauseId, eid: c.eid, change: 'removed', before: full(c), after: null });
    }
    return out;
}
