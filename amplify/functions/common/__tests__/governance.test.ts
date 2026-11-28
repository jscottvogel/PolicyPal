import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import { parseCatalog, oscalIdToRef, refToOscalId, buildComponentDefinition } from '../governance/oscal';
import { parseScfWorkbook, normalizeExtRef } from '../governance/scf';
import { summarizeCoverage } from '../governance/coverage';

const fixture = {
    catalog: {
        uuid: '00000000-0000-4000-8000-000000000000',
        metadata: { title: 'Tiny Catalog', version: '1.0', 'oscal-version': '1.1.2', 'last-modified': '2024-01-01T00:00:00Z' },
        groups: [{
            id: 'ac', class: 'family', title: 'Access Control',
            controls: [{
                id: 'ac-2', class: 'SP800-53', title: 'Account Management',
                params: [{ id: 'ac-02_odp.01', label: 'account types' }],
                props: [{ name: 'label', value: 'AC-2' }],
                parts: [
                    { id: 'ac-2_smt', name: 'statement', parts: [
                        { id: 'ac-2_smt.a', name: 'item', props: [{ name: 'label', value: 'a.' }],
                          prose: 'Define {{ insert: param, ac-02_odp.01 }} allowed in the system;' },
                    ] },
                    { id: 'ac-2_gdn', name: 'guidance', prose: 'ignored' },
                ],
                controls: [{ id: 'ac-2.1', class: 'SP800-53-enhancement', title: 'Automated System Account Management',
                    parts: [{ id: 'ac-2.1_smt', name: 'statement', prose: 'Support the management of accounts using automated mechanisms.' }] }],
            }],
        }, {
            id: 'at', title: 'Awareness and Training',
            controls: [{ id: 'at-1', title: 'Policy and Procedures', props: [{ name: 'status', value: 'withdrawn' }] }],
        }],
    },
};

describe('OSCAL catalog parser', () => {
    it('flattens groups, controls and enhancements', () => {
        const p = parseCatalog(fixture);
        expect(p.title).toBe('Tiny Catalog');
        expect(p.controls.map((c) => c.ref)).toEqual(['AC-2', 'AC-2(1)', 'AT-1']);
        const ac2 = p.controls[0];
        expect(ac2.family).toBe('Access Control');
        expect(ac2.title).toBe('Account Management');
        expect(ac2.description).toContain('a. Define [Assignment: organization-defined account types] allowed');
        expect(ac2.description).not.toContain('ignored');
        expect(p.controls[1].metadata).toMatchObject({ parent: 'AC-2', enhancement: true });
        expect(p.controls[2].metadata.status).toBe('withdrawn');
    });
    it('converts ids', () => {
        expect(oscalIdToRef('ac-2.12')).toBe('AC-2(12)');
        expect(refToOscalId('AC-2(1)')).toBe('ac-2.1');
        expect(refToOscalId('IAC-01')).toBe('iac-01');
        expect(normalizeExtRef('nist-800-53r5', 'AC-02(01)')).toBe('AC-2(1)');
    });
    it('rejects non-catalogs', () => expect(() => parseCatalog({ foo: 1 })).toThrow());
});

describe('SCF XLSX importer', () => {
    it('detects SCF # and crosswalk columns', async () => {
        const wb = new ExcelJS.Workbook();
        wb.addWorksheet('Read Me').addRow(['Secure Controls Framework']);
        const ws = wb.addWorksheet('SCF 2025.1');
        ws.addRow(['SCF Domain', 'SCF Control', 'SCF #', 'Secure Controls Framework (SCF) Control Description',
            'NIST 800-53 R5', 'ISO 27001 v2022', 'AICPA TSC 2017 (SOC 2)', 'HIPAA Security Rule', 'PCI DSS v4.0', 'EMEA EU GDPR', 'Notes']);
        ws.addRow(['Human Resources Security', 'Personnel Screening', 'HRS-04', 'Screen individuals.', 'PS-03\nPS-3(1)', '6.1', 'CC1.4', '164.308(a)(3)', '12.7', '', 'x']);
        ws.addRow(['Security Awareness & Training', 'Awareness Training', 'SAT-02', 'Train staff.', 'AT-2;AT-3', '6.3', '', '', '12.6', 'Art 39', '']);
        ws.addRow(['', '', 'not-a-control', '', '', '', '', '', '', '', '']);
        const buf = await wb.xlsx.writeBuffer();
        const { controls, extColumns } = await parseScfWorkbook(buf as ArrayBuffer);
        expect(Object.keys(extColumns).sort()).toEqual(['gdpr', 'hipaa', 'iso27001-2022', 'nist-800-53r5', 'pci-dss-4', 'soc2-tsc']);
        expect(controls).toHaveLength(2);
        expect(controls[0]).toMatchObject({ ref: 'HRS-04', title: 'Personnel Screening', family: 'Human Resources Security' });
        expect(controls[0].crosswalk['nist-800-53r5']).toEqual(['PS-3', 'PS-3(1)']);
        expect(controls[1].crosswalk['nist-800-53r5']).toEqual(['AT-2', 'AT-3']);
        expect(controls[1].crosswalk.gdpr).toEqual(['Art 39']);
        expect(controls[1].crosswalk['soc2-tsc']).toBeUndefined();
    });
});

describe('OSCAL component-definition export', () => {
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    it('emits required OSCAL 1.1.2 fields', () => {
        const out = buildComponentDefinition([
            { frameworkKey: 'nist-800-53r5', frameworkName: 'NIST SP 800-53 Rev 5', controlRef: 'AC-2(1)', clauseId: 'c1', clauseText: 'Accounts are reviewed.', eid: 'sec_1', documentTitle: 'AUP' },
            { frameworkKey: 'nist-800-53r5', frameworkName: 'NIST SP 800-53 Rev 5', controlRef: 'AC-2(1)', clauseId: 'c2', clauseText: 'Second.', eid: 'sec_2', documentTitle: 'AUP' },
            { frameworkKey: 'scf', frameworkName: 'SCF', controlRef: 'HRS-05.1', clauseId: 'c3', clauseText: 'Rules.', eid: 'sec_3', documentTitle: 'AUP', rationale: 'r' },
        ]);
        const cd = out['component-definition'];
        expect(cd.uuid).toMatch(uuidRe);
        expect(cd.metadata).toMatchObject({ 'oscal-version': '1.1.2' });
        expect(cd.metadata.title).toBeTruthy();
        expect(cd.metadata['last-modified']).toMatch(/Z$/);
        expect(cd.metadata.version).toBeTruthy();
        const comp = cd.components[0];
        expect(comp.uuid).toMatch(uuidRe);
        expect(comp.type).toBe('policy');
        expect(comp.title && comp.description).toBeTruthy();
        const ci = comp['control-implementations']!;
        expect(ci).toHaveLength(2);
        for (const impl of ci) {
            expect(impl.uuid).toMatch(uuidRe);
            expect(impl.source).toBeTruthy();
            expect(impl.description).toBeTruthy();
            for (const ir of impl['implemented-requirements']) {
                expect(ir.uuid).toMatch(uuidRe);
                expect(ir['control-id']).toMatch(/^[a-z0-9.\-]+$/);
                expect(ir.description).toBeTruthy();
            }
        }
        const nist = ci[0]['implemented-requirements'];
        expect(nist).toHaveLength(1);
        expect(nist[0]['control-id']).toBe('ac-2.1');
        expect(nist[0].props.filter((p) => p.name === 'clause-eid').map((p) => p.value)).toEqual(['sec_1', 'sec_2']);
        expect(ci[1]['implemented-requirements'][0]['control-id']).toBe('hrs-05.1');
    });
});

describe('coverage summary', () => {
    it('excludes enhancements by default and lists gaps', () => {
        const r = summarizeCoverage('x', [
            { ref: 'AC-10', title: 't', family: 'AC', enhancement: false, covered: false },
            { ref: 'AC-2', title: 't', family: 'AC', enhancement: false, covered: true },
            { ref: 'AC-2(1)', title: 't', family: 'AC', enhancement: true, covered: false },
            { ref: 'AC-3', title: 't', family: 'AC', enhancement: false, covered: false },
        ]);
        expect(r).toMatchObject({ total: 3, covered: 1, families: [{ family: 'AC', total: 3, covered: 1 }] });
        expect(r.gaps.map((g) => g.ref)).toEqual(['AC-3', 'AC-10']);
    });
});
