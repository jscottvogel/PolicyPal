import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import Ajv from 'ajv';
import { buildComponentDefinition, refToOscalId, uuidv5, OSCAL_TOKEN_RE, SCF_ATTRIBUTION, TEMPLATE_ATTRIBUTION, type MappingRow } from '../governance/oscal';
import { summarizeCoverage, countingMapping, staleMapping, mappingStatusExpr, COVERAGE_SQL, INDICATIVE_LABEL } from '../governance/coverage';
import { computeScore, FRAMEWORKS_SQL, computeScorecard } from '../governance/scorecard';
import { assertNotProposer } from '../../api/actions/governance';

const schema = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'oscal_component_schema_subset.json'), 'utf8'));
const validate = new Ajv({ allErrors: true }).compile(schema);

const row = (o: Partial<MappingRow>): MappingRow => ({
    frameworkKey: 'nist-800-53r5', frameworkName: 'NIST SP 800-53', controlRef: 'AC-2', clauseId: 'c1',
    clauseText: 'Accounts are reviewed quarterly.', eid: 'sec_1', documentTitle: 'Access Policy', ...o,
});
const NOW = '2026-01-02T03:04:05.000Z';

describe('OSCAL export (R1)', () => {
    const rows = [
        row({}),
        row({ controlRef: 'AC-2(1)', clauseId: 'c2', eid: 'sec_2', rationale: '  approved by CISO  ' }),
        row({ frameworkKey: 'scf', frameworkName: 'SCF', controlRef: 'IAC-01', clauseId: 'c3' }),
        row({ frameworkKey: 'hipaa', frameworkName: 'HIPAA', controlRef: '164.308(a)(1)(ii)(A)', clauseId: 'c4' }),
        row({ frameworkKey: 'gdpr', frameworkName: 'GDPR', controlRef: 'Art 32', clauseId: 'c5', templateAttribution: 'Adapted from JupiterOne access.md (CC BY-SA 4.0)' }),
        row({ frameworkKey: 'soc2-tsc', frameworkName: 'SOC 2', controlRef: 'CC6.1', clauseId: 'c6', clauseText: '' }),
    ];

    it('validates against the OSCAL 1.1.2 component-definition schema (subset)', () => {
        const out = buildComponentDefinition(rows, { now: NOW });
        const ok = validate(out);
        expect(validate.errors ?? []).toEqual([]);
        expect(ok).toBe(true);
    });

    it('emits only valid tokens as control-id', () => {
        for (const ref of ['AC-2', 'AC-2(1)', 'IAC-01', '164.308(a)(1)(ii)(A)', 'Art 32', '§ 164.312', 'CC6.1', '1.2.3', 'A.5.1', '', 'Ä-1']) {
            expect(refToOscalId(ref)).toMatch(OSCAL_TOKEN_RE);
        }
        expect(refToOscalId('164.308(a)(1)(ii)(A)')).toBe('c-164.308.a.1.ii.a');
        expect(refToOscalId('Art 32')).toBe('art-32');
        expect(refToOscalId('AC-2(1)')).toBe('ac-2.1');
    });

    it('produces stable UUIDs across exports (v5)', () => {
        const a = buildComponentDefinition(rows, { now: NOW });
        const b = buildComponentDefinition([...rows].reverse(), { now: '2027-01-01T00:00:00Z' });
        const uuids = (x: any) => JSON.stringify(x).match(/"uuid":"[^"]+"/g)!.sort();
        expect(uuids(a)).toEqual(uuids(b));
        expect(a['component-definition'].uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5/);
        expect(uuidv5('x')).toBe(uuidv5('x'));
        expect(uuidv5('x')).not.toBe(uuidv5('y'));
    });

    it('labels content as policy documentation and carries SCF + template attribution', () => {
        const cd = buildComponentDefinition(rows, { now: NOW })['component-definition'];
        expect(cd.metadata.remarks).toContain(SCF_ATTRIBUTION);
        expect(cd.metadata.remarks).toContain(TEMPLATE_ATTRIBUTION);
        expect(cd.metadata.remarks).toContain('JupiterOne access.md');
        expect(cd.metadata.remarks).toMatch(/not evidence/i);
        const ir = cd.components[0]['control-implementations']![0]['implemented-requirements'][0];
        expect(ir.props.find((p: any) => p.name === 'implementation-status')?.value).toBe('planned');
        expect(ir.props.find((p: any) => p.name === 'evidence-type')?.value).toBe('policy-documented');
    });
});

describe('coverage honesty (R1)', () => {
    const base = { title: 't', family: 'AC', enhancement: false, catalog_complete: true };
    it('headline counts direct only; crosswalk is indicative', () => {
        const r = summarizeCoverage('nist', [
            { ...base, ref: 'AC-1', direct: true, indicative: false },
            { ...base, ref: 'AC-2', direct: false, indicative: true },
            { ...base, ref: 'AC-3', direct: false, indicative: false, stale: true },
            { ...base, ref: 'AC-4', direct: false, indicative: false, proposed: true },
        ]);
        expect(r).toMatchObject({ total: 4, covered: 1, percent: 25, indicative: 1, indicativePercent: 25, needsRevalidation: 1, proposed: 1, indicativeLabel: INDICATIVE_LABEL });
        expect(r.gaps.map((g) => [g.ref, g.indicative])).toEqual([['AC-2', true], ['AC-3', false], ['AC-4', false]]);
    });

    it('partial catalogs report no percentage', () => {
        const r = summarizeCoverage('pci-dss-4', [{ ...base, catalog_complete: false, ref: '1.1', direct: true }]);
        expect(r.percent).toBeNull();
        expect(r.indicativePercent).toBeNull();
        expect(r.note).toBe('partial catalog');
        expect(r.covered).toBe(1);
    });

    it('SQL predicates require approved + in force + unchanged hash', () => {
        const p = countingMapping('m');
        expect(p).toContain(`m.status = 'approved'`);
        expect(p).toContain('clauses_as_of(current_date)');
        expect(p).toContain('m.content_hash_at_approval');
        expect(staleMapping('x')).toContain('IS DISTINCT FROM x.content_hash_at_approval');
        expect(mappingStatusExpr('m')).toContain('needs_revalidation');
        expect(COVERAGE_SQL).toContain(countingMapping('m'));
        expect(FRAMEWORKS_SQL).toContain(countingMapping('ccm'));
        expect(FRAMEWORKS_SQL).toContain('catalog_complete');
    });

    it('score ignores partial-catalog frameworks', () => {
        const common = { policies: { published: 0, overdueReview: 0 }, answerQuality: { questions30d: 0, avgConfidence: null, escalationRate: null, supportedRatioAvg: null }, conflicts: { open: 0, contradictions: 0 }, escalations: { open: 0 } };
        const a = computeScore({ ...common, frameworks: [{ key: 'scf', percent: 40, total: 10 }] });
        const b = computeScore({ ...common, frameworks: [{ key: 'scf', percent: 40, total: 10 }, { key: 'pci-dss-4', percent: null, total: 5 }] });
        expect(b).toEqual(a);
    });

    it('scorecard rows: percent null + note for partial catalogs, indicative separate', async () => {
        const fw = [
            { key: 'scf', name: 'SCF', catalogComplete: true, total: 10, covered: 2, indicative: 3, needsRevalidation: 1 },
            { key: 'pci-dss-4', name: 'PCI', catalogComplete: false, total: 5, covered: 1, indicative: 2, needsRevalidation: 0 },
        ];
        const sql = { query: async (t: string) => (t === FRAMEWORKS_SQL ? fw : []) };
        const sc = await computeScorecard(sql as any);
        expect(sc.frameworks[0]).toMatchObject({ percent: 20, indicative: 3, needsRevalidation: 1 });
        expect(sc.frameworks[1]).toMatchObject({ percent: null, note: 'partial catalog', covered: 1 });
    });
});

describe('mapping separation of duties', () => {
    const ctx = (userId: string, email?: string) => ({ userId, email, isAdmin: true, groups: ['Admins'] }) as any;
    it('blocks the proposer (by id or email) from approving', () => {
        expect(() => assertNotProposer({ proposed_by: 'u1' }, ctx('u1'))).toThrow(/Forbidden/);
        expect(() => assertNotProposer({ proposed_by: 'a@x.com' }, ctx('u1', 'a@x.com'))).toThrow(/Forbidden/);
        expect(() => assertNotProposer({ proposed_by: null, mapped_by: 'u1' }, ctx('u1'))).toThrow(/Forbidden/);
    });
    it('allows a different user and system proposals', () => {
        expect(() => assertNotProposer({ proposed_by: 'u1' }, ctx('u2'))).not.toThrow();
        expect(() => assertNotProposer({ proposed_by: 'system:template' }, ctx('u2'))).not.toThrow();
    });
});
