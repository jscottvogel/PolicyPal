/** Read-only: computeScorecard against real Neon. Skipped without DATABASE_URL. */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { neon } from '@neondatabase/serverless';
import { computeScorecard, scorecardHistory } from '../governance/scorecard';

if (!process.env.DATABASE_URL && existsSync('.env.local')) {
    for (const line of readFileSync('.env.local', 'utf8').split('\n')) {
        const m = line.match(/^\s*([A-Z_]+)\s*=\s*"?([^"]*)"?\s*$/);
        if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
    }
}
const url = process.env.DATABASE_URL;

describe.skipIf(!url)('scorecard (Neon, read-only)', () => {
    const sql = neon(url!) as any;

    it('returns sane org shapes', async () => {
        const sc = await computeScorecard(sql);
        expect(sc.scope).toBe('org');
        expect(sc.overallScore).toBeGreaterThanOrEqual(0);
        expect(sc.overallScore).toBeLessThanOrEqual(100);
        expect(sc.frameworks.length).toBeGreaterThan(0);
        for (const f of sc.frameworks) {
            expect(f.covered).toBeLessThanOrEqual(f.total);
            if (f.catalogComplete === false) { expect(f.percent).toBeNull(); expect(f.note).toBe('partial catalog'); }
            else expect(f.percent).toBeGreaterThanOrEqual(0);
        }
        expect(Array.isArray(sc.warnings)).toBe(true);
        const nist = sc.frameworks.find((f) => f.key === 'nist-800-53r5');
        if (nist) expect(nist.total).toBeLessThan(600); // base controls only
        expect(sc.topGaps.length).toBeLessThanOrEqual(10);
        for (let i = 1; i < sc.topGaps.length; i++) expect(sc.topGaps[i - 1].leverage).toBeGreaterThanOrEqual(sc.topGaps[i].leverage);
        expect(sc.mappings.clausesMapped).toBeLessThanOrEqual(sc.mappings.totalClauses);
        expect(sc.escalations).not.toBeNull();
    }, 30000);

    it('department scope and hidden escalations', async () => {
        const sc = await computeScorecard(sql, { department: '__no_such_dept__', includeEscalations: false });
        expect(sc.scope).toBe('dept:__no_such_dept__');
        expect(sc.policies.documents).toBe(0);
        expect(sc.escalations).toBeNull();
        expect(sc.mappings.totalClauses).toBe(0);
    }, 30000);

    it('history is an array', async () => {
        expect(Array.isArray(await scorecardHistory(sql, 'org', 5))).toBe(true);
    }, 30000);
});
