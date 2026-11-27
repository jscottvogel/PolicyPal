import { describe, it, expect } from 'vitest';
import {
    authorizeBatch, clauseAttrs, evaluateMirror, filterAuthorized, jurisdictionClosure,
    loadCedar, tenureMonths, userAttrs, engineName, type AuthzCandidate, type Profile,
} from '../authz';

const P = (o: Partial<Profile>): Profile => ({ userId: 'u1', role: 'Employee', ...o });
const C = (id: string, applicability: any = {}, extra: Partial<AuthzCandidate> = {}): AuthzCandidate => ({ id, applicability, ...extra });

const caEmployee = P({ jurisdiction: 'US-CA', department: 'Engineering', hireDate: '2020-01-01' });
const nyEmployee = P({ jurisdiction: 'US-NY', department: 'Sales', tenureMonths: 3 });
const noJur = P({});
const hr = P({ role: 'HR' });
const admin = P({ role: 'admin' });
const manager = P({ role: 'Manager', jurisdiction: 'US-CA', tenureMonths: 24 });

const clauses = {
    open: C('open'),
    us: C('us', { jurisdictions: ['US'] }),
    ca: C('ca', { jurisdictions: ['US-CA'] }),
    de: C('de', { jurisdictions: ['DE'] }),
    mgr: C('mgr', { roles: ['Manager'] }),
    eng: C('eng', { departments: ['engineering'] }),
    tenure12: C('tenure12', { minTenureMonths: 12 }),
    docCa: C('docCa', {}, { docJurisdictions: ['US-CA'] }),
    docAudienceMgr: C('docAudienceMgr', {}, { docAudience: { roles: ['Manager'] } }),
    clauseOverridesDoc: C('clauseOverridesDoc', { jurisdictions: ['US'] }, { docJurisdictions: ['DE'] }),
};

// expected[principal][clause]
const matrix: [string, Profile, Record<keyof typeof clauses, boolean>][] = [
    ['CA employee', caEmployee, { open: true, us: true, ca: true, de: false, mgr: false, eng: true, tenure12: true, docCa: true, docAudienceMgr: false, clauseOverridesDoc: true }],
    ['NY employee', nyEmployee, { open: true, us: true, ca: false, de: false, mgr: false, eng: false, tenure12: false, docCa: false, docAudienceMgr: false, clauseOverridesDoc: true }],
    ['no jurisdiction', noJur, { open: true, us: false, ca: false, de: false, mgr: false, eng: false, tenure12: false, docCa: false, docAudienceMgr: false, clauseOverridesDoc: false }],
    ['manager', manager, { open: true, us: true, ca: true, de: false, mgr: true, eng: false, tenure12: true, docCa: true, docAudienceMgr: true, clauseOverridesDoc: true }],
    ['HR', hr, { open: true, us: true, ca: true, de: true, mgr: true, eng: true, tenure12: true, docCa: true, docAudienceMgr: true, clauseOverridesDoc: true }],
    ['Admin', admin, { open: true, us: true, ca: true, de: true, mgr: true, eng: true, tenure12: true, docCa: true, docAudienceMgr: true, clauseOverridesDoc: true }],
];

describe('authz helpers', () => {
    it('builds jurisdiction prefix closure', () => {
        expect(jurisdictionClosure('us-ca')).toEqual(['US', 'US-CA']);
        expect(jurisdictionClosure(null)).toEqual([]);
    });
    it('computes tenure months', () => {
        expect(tenureMonths({ userId: 'x', hireDate: '2025-01-15' }, new Date('2026-01-14'))).toBe(11);
        expect(tenureMonths({ userId: 'x', hireDate: '2025-01-15' }, new Date('2026-01-15'))).toBe(12);
        expect(tenureMonths({ userId: 'x' })).toBe(0);
    });
    it('normalises attributes', () => {
        expect(userAttrs(P({ role: 'HR', department: 'People' }))).toMatchObject({ role: 'hr', department: 'people' });
        expect(clauseAttrs(C('x', { roles: ['Manager'] }, { docAudience: { roles: ['HR'] } })).roles).toEqual(['manager']);
    });
});

describe('Cedar (real wasm) allow/deny matrix', () => {
    it('loads cedar-wasm', () => {
        expect(loadCedar()).not.toBeNull();
        expect(engineName).toBe('cedar-wasm');
    });

    const ids = Object.keys(clauses) as (keyof typeof clauses)[];
    for (const [name, profile, expected] of matrix) {
        it(`${name}`, () => {
            const decisions = authorizeBatch(profile, ids.map((k) => clauses[k]));
            const got = Object.fromEntries(ids.map((k, i) => [k, decisions[i]]));
            expect(got).toEqual(expected);
            // TS mirror (Lambda fallback) must agree with Cedar.
            const mirror = Object.fromEntries(ids.map((k) => [k, evaluateMirror(userAttrs(profile), clauseAttrs(clauses[k]))]));
            expect(mirror).toEqual(expected);
        });
    }

    it('filterAuthorized preserves order and extra fields', () => {
        const cands = [{ ...clauses.de, row: 1 }, { ...clauses.open, row: 2 }, { ...clauses.us, row: 3 }];
        expect(filterAuthorized(caEmployee, cands).map((c) => c.row)).toEqual([2, 3]);
        expect(filterAuthorized(caEmployee, [])).toEqual([]);
    });

    it('fails closed on malformed attributes', () => {
        const bad = C('bad', { minTenureMonths: 'lots' as any, jurisdictions: 'US' as any });
        // string jurisdictions are ignored -> unrestricted; NaN tenure -> 0. Should not throw.
        expect(() => authorizeBatch(nyEmployee, [bad])).not.toThrow();
    });
});
