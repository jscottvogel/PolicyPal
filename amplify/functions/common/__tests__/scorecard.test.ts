import { describe, it, expect } from 'vitest';
import { computeScore, scorecardToCsv, scopeOf, type Scorecard } from '../governance/scorecard';

const base = {
    frameworks: [{ key: 'scf', percent: 50, total: 10 }, { key: 'iso', percent: 30, total: 10 }, { key: 'nist', percent: 10, total: 10 }],
    policies: { published: 4, overdueReview: 1 },
    answerQuality: { questions30d: 10, avgConfidence: 0.8, escalationRate: 0.1, supportedRatioAvg: 0.9 },
    conflicts: { open: 3, contradictions: 1 },
    escalations: { open: 2 },
};

describe('computeScore', () => {
    it('blends weighted components', () => {
        const s = computeScore(base);
        expect(s.components.coverage).toBe(35);       // 0.5*50 + 0.5*mean(30,10)
        expect(s.components.freshness).toBe(75);      // 3/4
        expect(s.components.quality).toBe(85);        // 100*(0.4+0.27+0.18)
        expect(s.components.risk).toBe(72);           // 100-10-8-10
        expect(s.overall).toBe(Math.round((0.4 * 35 + 0.2 * 75 + 0.2 * 85 + 0.2 * 72) * 10) / 10);
    });

    it('drops undefined components and renormalises weights', () => {
        const s = computeScore({ ...base, policies: { published: 0, overdueReview: 0 }, answerQuality: { questions30d: 0, avgConfidence: null, escalationRate: null, supportedRatioAvg: null } });
        expect(s.components.freshness).toBeNull();
        expect(s.components.quality).toBeNull();
        expect(s.overall).toBe(Math.round(((0.4 * 35 + 0.2 * 72) / 0.6) * 10) / 10);
    });

    it('clamps risk at 0 and stays within 0..100', () => {
        const s = computeScore({ ...base, conflicts: { open: 50, contradictions: 20 } });
        expect(s.components.risk).toBe(0);
        const perfect = computeScore({ frameworks: [{ key: 'scf', percent: 100, total: 1 }], policies: { published: 1, overdueReview: 0 },
            answerQuality: { questions30d: 1, avgConfidence: 1, escalationRate: 0, supportedRatioAvg: 1 }, conflicts: { open: 0, contradictions: 0 }, escalations: null });
        expect(perfect.overall).toBe(100);
    });

    it('scope naming', () => {
        expect(scopeOf()).toBe('org');
        expect(scopeOf('HR')).toBe('dept:HR');
    });
});

describe('scorecardToCsv', () => {
    const sc: Scorecard = {
        scope: 'dept:HR', department: 'HR', generatedAt: '2026-01-01T00:00:00Z', overallScore: 61.2,
        scoreBreakdown: computeScore(base), previous: null,
        frameworks: [{ key: 'scf', name: 'Secure Controls Framework', total: 10, covered: 5, percent: 50, trend: 2.5, indicative: 2, needsRevalidation: 1, note: null },
            { key: 'iso', name: 'ISO, "27001"', total: 10, covered: 3, percent: null, trend: null, indicative: 0, needsRevalidation: 0, note: 'partial catalog' }],
        policies: { documents: 4, published: 4, drafts: 1, inReview: 0, overdueReview: 1, lastPublished: null },
        conflicts: { open: 3, contradictions: 1 }, escalations: null,
        answerQuality: { questions30d: 10, avgConfidence: 0.8, escalationRate: 0.1, supportedRatioAvg: 0.9 },
        topGaps: [{ ref: 'GOV-04', title: 'Publishing docs', family: 'Gov', leverage: 92, frameworks: ['iso', 'nist'] }],
        mappings: { clausesMapped: 2, totalClauses: 20 },
        warnings: [{ code: 'self_approval_enabled', message: 'Self-approval is allowed: separation of duties is weakened' }],
    };
    const csv = scorecardToCsv(sc);
    const lines = csv.trim().split('\n');

    it('has one row per framework with escaping', () => {
        expect(lines).toContain('scf,Secure Controls Framework,10,5,50,2.5,2,1,');
        expect(lines).toContain('iso,"ISO, ""27001""",10,3,,,0,0,partial catalog');
        expect(lines).toContain('Warning,self_approval_enabled,Self-approval is allowed: separation of duties is weakened');
    });
    it('includes summary sections and gaps, omits hidden escalations', () => {
        expect(lines).toContain('Scope,Department: HR');
        expect(lines).toContain('policies,overdueReview,1');
        expect(lines).toContain('mappings,clausesMapped,2');
        expect(lines).toContain('1,GOV-04,Publishing docs,Gov,92,iso; nist');
        expect(csv).not.toMatch(/^escalations,/m);
    });
});
