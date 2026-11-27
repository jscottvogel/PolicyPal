import { describe, it, expect } from 'vitest';
import { rrfFuse, toKeywordQuery, RRF_K } from '../retrieval';
import { remapCitations, escalationReason } from '../../chat/handler';

describe('rrfFuse', () => {
    it('scores 1/(k+rank) summed across lists', () => {
        const out = rrfFuse([['a', 'b', 'c'], ['b', 'a', 'd']]);
        const s = Object.fromEntries(out.map((o) => [o.id, o.score]));
        expect(s.a).toBeCloseTo(1 / (RRF_K + 1) + 1 / (RRF_K + 2));
        expect(s.b).toBeCloseTo(1 / (RRF_K + 2) + 1 / (RRF_K + 1));
        expect(s.c).toBeCloseTo(1 / (RRF_K + 3));
        expect(s.d).toBeCloseTo(1 / (RRF_K + 3));
        expect(out.slice(0, 2).map((o) => o.id).sort()).toEqual(['a', 'b']);
    });

    it('rewards appearing in both lists over a single top rank', () => {
        const out = rrfFuse([['x', 'both'], ['y', 'z', 'w', 'both']]);
        expect(out[0].id).toBe('both');
    });

    it('ignores duplicates within a list and handles empty lists', () => {
        expect(rrfFuse([['a', 'a'], []])).toEqual([{ id: 'a', score: 1 / (RRF_K + 1) }]);
        expect(rrfFuse([[], []])).toEqual([]);
    });

    it('is deterministic on ties', () => {
        expect(rrfFuse([['b'], ['a']]).map((o) => o.id)).toEqual(['a', 'b']);
    });
});

describe('toKeywordQuery', () => {
    it('ORs distinct words', () => {
        expect(toKeywordQuery('How many vacation days do I get?')).toBe('how or many or vacation or days or do or get');
        expect(toKeywordQuery('?!')).toBe('');
    });
});

describe('chat helpers', () => {
    it('remaps citations to referenced sources only', () => {
        const r = remapCitations('A [3]. B [1][3]. C [9].', ['s1', 's2', 's3']);
        expect(r.answer).toBe('A [2]. B [1][2]. C [9].');
        expect(r.citations).toEqual(['s1', 's3']);
        expect(r.map).toEqual({ 1: 1, 3: 2 });
    });

    it('decides escalation reasons', () => {
        const v = (confidence: number, contradiction = false) => ({ confidence, contradiction } as any);
        expect(escalationReason(0, null)).toBe('no_context');
        expect(escalationReason(3, v(0.9, true))).toBe('contradiction');
        expect(escalationReason(3, v(0.59))).toBe('low_confidence');
        expect(escalationReason(3, v(0.6))).toBeNull();
    });
});
