import { describe, it, expect, vi } from 'vitest';
import { filterUnsupported, normalizeClaims, scoreClaims, verifyAnswer, type Claim } from '../verifier';

const claim = (o: Partial<Claim>): Claim => ({ text: 't', sentence: 's', label: 'entailment', score: 1, clauseIds: [1], factual: true, ...o });

describe('scoreClaims', () => {
    it('all entailed', () => {
        expect(scoreClaims([claim({ score: 0.9 }), claim({ score: 0.7 })])).toEqual({ supportedRatio: 1, confidence: 0.8, contradiction: false });
    });
    it('neutral lowers ratio and confidence; non-factual ignored', () => {
        const r = scoreClaims([claim({ score: 1 }), claim({ label: 'neutral', score: 0.9 }), claim({ factual: false, label: 'neutral' })]);
        expect(r).toEqual({ supportedRatio: 0.5, confidence: 0.5, contradiction: false });
    });
    it('contradiction caps confidence at 0.3', () => {
        const r = scoreClaims([claim({}), claim({}), claim({}), claim({ label: 'contradiction' })]);
        expect(r.contradiction).toBe(true);
        expect(r.confidence).toBe(0.3);
        expect(r.supportedRatio).toBe(0.75);
    });
    it('no factual claims -> zero', () => {
        expect(scoreClaims([])).toEqual({ supportedRatio: 0, confidence: 0, contradiction: false });
    });
});

describe('normalizeClaims', () => {
    it('coerces bad fields', () => {
        const c = normalizeClaims({ claims: [{ text: 'a', label: 'maybe', score: 5, clauseIds: ['2', 'x'] }, { nope: 1 }] });
        expect(c).toEqual([{ text: 'a', sentence: 'a', label: 'neutral', score: 1, clauseIds: [2], factual: true }]);
    });
});

describe('filterUnsupported', () => {
    const answer = 'You get 15 vacation days per year [1]. Unused days roll over forever [2]. Contact HR for details.';
    it('drops sentences with only unsupported claims', () => {
        const r = filterUnsupported(answer, [
            claim({ sentence: 'You get 15 vacation days per year [1].' }),
            claim({ sentence: 'Unused days roll over forever [2].', label: 'neutral' }),
            claim({ sentence: 'Contact HR for details.', factual: false, label: 'neutral' }),
        ]);
        expect(r.answer).toBe('You get 15 vacation days per year [1]. Contact HR for details.');
        expect(r.removed).toEqual(['Unused days roll over forever [2].']);
    });
    it('keeps a sentence if any of its claims is entailed', () => {
        const s = 'You get 15 days [1] and they roll over [1].';
        const r = filterUnsupported(s, [claim({ sentence: s }), claim({ sentence: s, label: 'neutral' })]);
        expect(r.answer).toBe(s);
    });
    it('returns original if everything would be removed', () => {
        const r = filterUnsupported('Only claim.', [claim({ sentence: 'Only claim.', label: 'contradiction' })]);
        expect(r).toEqual({ answer: 'Only claim.', removed: [] });
    });
});

describe('verifyAnswer with mocked judge', () => {
    it('runs end to end', async () => {
        const judge = vi.fn().mockResolvedValue({ claims: [
            { text: '15 days', sentence: 'You get 15 days [1].', label: 'entailment', score: 0.95, clauseIds: [1] },
            { text: 'roll over', sentence: 'Days roll over [1].', label: 'contradiction', score: 0.8, clauseIds: [1] },
        ] });
        const v = await verifyAnswer('You get 15 days [1]. Days roll over [1].', [{ text: 'Employees receive 15 days. Unused days are forfeited.' }], judge);
        expect(judge).toHaveBeenCalledOnce();
        expect(judge.mock.calls[0][1]).toContain('[1]');
        expect(v.contradiction).toBe(true);
        expect(v.confidence).toBe(0.3);
        expect(v.supportedRatio).toBe(0.5);
        expect(v.answer).toBe('You get 15 days [1].');
    });
    it('judge failure -> confidence 0 with error', async () => {
        const v = await verifyAnswer('x', [], vi.fn().mockRejectedValue(new Error('boom')));
        expect(v).toMatchObject({ confidence: 0, error: 'boom', answer: 'x' });
    });
});
