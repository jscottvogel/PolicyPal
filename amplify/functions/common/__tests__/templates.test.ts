import { describe, it, expect } from 'vitest';
import {
    COMPANY_MARKER, renderTemplate, assembleTemplate, fillCompany, listPlaceholders, frameworkFor, standardLabel,
    refsFromStandardFile, refsFromControlsMapping, mergeRefs, mapRefToFramework, templateStats, attributionFooter,
    appendFooter, buildAttribution, planClauseMappings, chunkMarkdown,
} from '../templates/template-utils';
import { looseRefKey } from '../governance/control-text';
import { applyAiDraftStages } from '../lifecycle/review-routing';

describe('template rendering & assembly', () => {
    it('replaces company vars with the marker and other vars with readable placeholders', () => {
        const out = renderTemplate('`{{defaultRevision}}`\n\n{{companyShortName}} uses {{ticketingSystem}} and {{&devWikiURL}}.');
        expect(out).toBe(`${COMPANY_MARKER} uses [ticketing system] and [dev wiki URL].`);
    });
    it('handles mustache sections with default flags', () => {
        const src = '{{#needStandardHIPAA}}HIPAA{{/needStandardHIPAA}} {{#supportBYODandMDM}}BYOD{{/supportBYODandMDM}}{{^supportBYODandMDM}}NoBYOD{{/supportBYODandMDM}}';
        expect(renderTemplate(src)).toBe('HIPAA NoBYOD');
        expect(renderTemplate(src, { flags: { needStandardHIPAA: false, supportBYODandMDM: true } })).toBe('BYOD');
    });
    it('converts admonitions and strips relative .md links', () => {
        const out = renderTemplate('See [Access](access.md#x) and [web](https://x.org).\n\n!!! note\n    Be careful.\n');
        expect(out).toContain('See Access and [web](https://x.org).');
        expect(out).toContain('> **Note**');
        expect(out).toContain('> Be careful.');
    });
    it('assembles policy + procedures with shifted headings and provider substitution', () => {
        const { markdown, sections } = assembleTemplate({
            title: 'Access',
            policyMarkdown: '# Access\n\nIntro for {{companyShortName}}.\n\n## Policy Statements\n\nRules.',
            procedures: [
                { id: 'cp-a', name: 'Password Standards', markdown: '# Passwords\n\nUse {{provider}}.\n\n## Details\n\nLong.', provider: 'Okta' },
                { id: 'cp-b', name: 'Manual Step', markdown: 'Use {{provider}}.', provider: 'manual' },
                { id: 'cp-c', name: 'Empty', markdown: '  ' },
            ],
        });
        expect(markdown).not.toMatch(/^# /m);
        expect(markdown).toContain('## Policy Statements');
        expect(markdown).toContain('## Controls and Procedures');
        expect(markdown).toContain('### Password Standards\n\nUse Okta.');
        expect(markdown).toContain('#### Details');
        expect(markdown).toContain('Use [provider].');
        expect(sections.map((s) => s.procedureId)).toEqual(['cp-a', 'cp-b']);
        expect(fillCompany(markdown, 'Acme')).toContain('Intro for Acme.');
        expect(listPlaceholders(markdown)).toContain('provider');
    });
});

describe('framework ref parsing & mapping', () => {
    it('maps standard names', () => {
        expect(frameworkFor('SOC 2 Security')).toBe('soc2-tsc');
        expect(frameworkFor('HIPAA')).toBe('hipaa');
        expect(frameworkFor('NIST 800-53r5')).toBe('nist-800-53r5');
        expect(frameworkFor('PCI DSS 3.2.1')).toBeNull();
        expect(frameworkFor('NIST CSF 1.1')).toBeNull();
        expect(standardLabel('NIST CSF v2.0')).toBe('NIST CSF 2.0');
    });
    it('parses both standard-file shapes and controls-mapping.json', () => {
        const a = refsFromStandardFile({ standard: 'SOC 2 Security', domains: [{ controls: [{ ref: 'CC1.1', mappedControls: ['cp-x', 'other'] }] }] });
        const b = refsFromStandardFile({ standard: 'SOC 2 Availability', domains: [{ title: '【A1.1】 Capacity', controls: [{ ref: 'cp-y' }] }] });
        const c = refsFromControlsMapping({ procedures: [{ id: 'cp-z', implements: [{ standard: 'PCI DSS', requirements: ['1.1.1'] }, { standard: 'SOC 2', requirements: ['CC1.1'] }] }] });
        expect(a).toEqual([{ standard: 'SOC 2', ref: 'CC1.1', procedures: ['cp-x'] }]);
        expect(b[0]).toMatchObject({ standard: 'SOC 2', ref: 'A1.1', procedures: ['cp-y'] });
        const merged = mergeRefs([...a, ...b, ...c]);
        expect(merged.find((r) => r.ref === 'CC1.1')!.procedures.sort()).toEqual(['cp-x', 'cp-z']);
        expect(merged.find((r) => r.ref === '1.1.1')!.standard).toBe('PCI DSS 3.2.1');
    });
    it('maps refs to controls, HIPAA falling back to the parent paragraph', () => {
        const soc = new Map([[looseRefKey('CC6.1'), 'soc-1']]);
        expect(mapRefToFramework('soc2-tsc', 'cc6.1', soc)).toBe('soc-1');
        expect(mapRefToFramework('soc2-tsc', 'CC9.9', soc)).toBeNull();
        const hipaa = new Map([[looseRefKey('§ 164.308(a)(1)'), 'h-1']]);
        expect(mapRefToFramework('hipaa', '164.308(a)(1)(ii)(Z)', hipaa)).toBe('h-1');
    });
});

describe('gapsClosed', () => {
    it('counts distinct SCF controls and those currently uncovered', () => {
        const rows = [
            { controlId: '1', ref: 'CC6.1', framework: 'soc2-tsc', via: 'direct' as const },
            { controlId: '2', ref: 'IAC-01', framework: 'scf', via: 'crosswalk' as const },
            { controlId: '3', ref: 'IAC-02', framework: 'scf', via: 'crosswalk' as const },
            { controlId: '3', ref: 'IAC-02', framework: 'scf', via: 'crosswalk' as const },
        ];
        expect(templateStats(rows, new Set(['IAC-02', 'GOV-01']))).toEqual({ scfCovered: 2, gapsClosed: 1, byFramework: { 'soc2-tsc': 1 } });
        expect(templateStats([], new Set(['X'])).gapsClosed).toBe(0);
    });
});

describe('attribution footer', () => {
    const a = {
        license: 'CC-BY-SA-4.0', sourceRepo: 'JupiterOne/security-policy-templates', sourcePath: 'templates/policies/access.md.tmpl', sourceCommit: '3b433626dbe1',
        attribution: buildAttribution({ title: 'Access', author: 'JupiterOne', repo: 'JupiterOne/security-policy-templates', path: 'templates/policies/access.md.tmpl', commit: '3b433626dbe1c355', license: 'CC-BY-SA-4.0' }),
    };
    it('credits the source, licence and changes', () => {
        const f = attributionFooter(a);
        expect(f.startsWith('## Source & License')).toBe(true);
        expect(f).toContain('CC BY-SA 4.0');
        expect(f).toContain('https://creativecommons.org/licenses/by-sa/4.0/');
        expect(f).toContain('commit 3b43362');
        expect(f).toContain('same licence');
        expect(attributionFooter({ ...a, tailored: true })).toContain('AI assistance');
        expect(attributionFooter({ ...a, license: 'Apache-2.0' })).toContain('Apache License 2.0 notice is retained');
    });
    it('appends idempotently', () => {
        const once = appendFooter('# Body\n\nText', a);
        expect(appendFooter(once, a)).toBe(once);
        expect(once.match(/## Source & License/g)).toHaveLength(1);
    });
});

describe('instantiate helpers', () => {
    it('maps controls to matching section clauses, else the first clause', () => {
        const clauses = [{ clauseId: 'c0', heading: 'Policy Statements' }, { clauseId: 'c1', heading: '**Password Standards**' }];
        expect(planClauseMappings(clauses, [{ controlId: 'x', sections: ['Password Standards'] }, { controlId: 'y', sections: [] }]))
            .toEqual([{ clauseId: 'c1', controlId: 'x' }, { clauseId: 'c0', controlId: 'y' }]);
        expect(planClauseMappings([], [{ controlId: 'x', sections: [] }])).toEqual([]);
    });
    it('chunks markdown at headings within the size limit', () => {
        const md = `## A\n\n${'a'.repeat(50)}\n\n## B\n\n${'b '.repeat(40)}\n\n${'c '.repeat(40)}`;
        const chunks = chunkMarkdown(md, 100);
        expect(chunks[0].startsWith('## A')).toBe(true);
        expect(chunks.every((c) => c.length <= 100)).toBe(true);
    });
    it('template origin keeps the normal review chain (only ai gets extra stages)', () => {
        const chain = [{ name: 'Owner' }, { name: 'Final approval' }] as any;
        expect(applyAiDraftStages(chain, { origin: 'template' })).toBe(chain);
        expect(applyAiDraftStages(chain, { origin: 'ai' }).length).toBeGreaterThan(chain.length);
    });
});
