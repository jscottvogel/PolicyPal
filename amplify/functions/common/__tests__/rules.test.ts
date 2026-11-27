import { describe, it, expect } from 'vitest';
import { evaluateRules, validateCondition } from '../lifecycle/rules-engine';
import { applicabilityOverlaps, oppositeModality } from '../lifecycle/conflicts';

const rules = [
    { name: 'ca-daily-ot', condition: { and: [{ '==': [{ var: 'jurisdiction' }, 'US-CA'] }, { '>': [{ var: 'hoursWorked' }, 8] }] },
      outcome: { decision: 'overtime_eligible', message: 'CA daily OT' }, clauseId: 'c1', eid: 'sec_2' },
    { name: 'pto-tier-3', condition: { '>=': [{ var: 'tenureYears' }, 5] }, outcome: { decision: 'pto_20_days' } },
    { name: 'disabled', enabled: false, condition: { '==': [1, 1] }, outcome: { decision: 'never' } },
];

describe('rules evaluation', () => {
    it('fires CA overtime only for CA > 8h', () => {
        expect(evaluateRules(rules, { jurisdiction: 'US-CA', hoursWorked: 9 }).map((r) => r.decision)).toEqual(['overtime_eligible']);
        expect(evaluateRules(rules, { jurisdiction: 'US-TX', hoursWorked: 9 })).toEqual([]);
        expect(evaluateRules(rules, { jurisdiction: 'US-CA', hoursWorked: 8 })).toEqual([]);
    });
    it('returns linked clause and skips disabled', () => {
        const f = evaluateRules(rules, { jurisdiction: 'US-CA', hoursWorked: 10, tenureYears: 6 });
        expect(f).toHaveLength(2);
        expect(f[0]).toMatchObject({ rule: 'ca-daily-ot', clauseId: 'c1', eid: 'sec_2', message: 'CA daily OT' });
    });
    it('validates conditions', () => {
        expect(() => validateCondition('x')).toThrow();
        expect(() => validateCondition({ '==': [1, 1] })).not.toThrow();
    });
});

describe('conflict helpers', () => {
    it('applicability overlap', () => {
        expect(applicabilityOverlaps({ jurisdictions: ['US-CA'] }, { jurisdictions: ['US-NY'] })).toBe(false);
        expect(applicabilityOverlaps({ jurisdictions: ['US-CA'] }, {})).toBe(true);
        expect(applicabilityOverlaps({ roles: ['Manager', 'HR'] }, { roles: ['HR'] })).toBe(true);
    });
    it('opposite modality', () => {
        expect(oppositeModality('obligation', 'prohibition')).toBe(true);
        expect(oppositeModality('obligation', 'obligation')).toBe(false);
        expect(oppositeModality(null, 'permission')).toBe(false);
    });
});
