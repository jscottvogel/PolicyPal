import { describe, it, expect } from 'vitest';
import { buildChain, evaluateStage, returnTarget, suggestAreas, deriveSensitivity, canDecide, validateStages, type AreaDef } from '../lifecycle/review-routing';
import { splitImpact } from '../../api/actions/reviews';

const AREAS: AreaDef[] = [
    { key: 'security', name: 'Security', scf_domains: ['IAC', 'CRY'], frameworks: [], high_risk: false },
    { key: 'privacy', name: 'Privacy', scf_domains: ['PRI'], frameworks: ['gdpr'], high_risk: true },
    { key: 'hipaa', name: 'Healthcare/HIPAA', scf_domains: [], frameworks: ['hipaa'], high_risk: true },
    { key: 'hr', name: 'HR', scf_domains: ['HRS'], frameworks: [], high_risk: false },
    { key: 'itops', name: 'IT Ops', scf_domains: ['OPS'], frameworks: [], high_risk: false, enabled: false },
];

describe('review routing', () => {
    it('suggests areas from SCF domains and frameworks, skipping disabled', () => {
        expect(suggestAreas([{ domain: 'iac', frameworks: [] }, { domain: 'OPS', frameworks: ['HIPAA'] }], AREAS)).toEqual(['security', 'hipaa']);
    });

    it('derives sensitivity: low / standard / high / critical', () => {
        expect(deriveSensitivity([], AREAS)).toBe('low');
        expect(deriveSensitivity(['security'], AREAS)).toBe('standard');
        expect(deriveSensitivity(['security', 'privacy'], AREAS)).toBe('high');
        expect(deriveSensitivity(['security', 'privacy', 'hr', 'hipaa'], AREAS)).toBe('critical');
    });

    it('builds a chain, skipping empty area stages and excluding the submitter', () => {
        const tpl = validateStages([
            { name: 'Area review', kind: 'areas' },
            { name: 'Legal', kind: 'roles', roles: ['legal'], quorum: 'any' },
            { name: 'Owner', kind: 'owner' },
        ]);
        const chain = buildChain(tpl, { areas: ['security'], reviewers: { 'area:security': ['a@x.com', 'me'], 'role:legal': ['l@x.com'] }, ownerId: 'own', submitterId: 'ME' });
        expect(chain.map((s) => s.name)).toEqual(['Area review', 'Legal', 'Owner']);
        expect(chain[0].slots[0].assignees).toEqual(['a@x.com']);
        expect(buildChain(tpl.slice(0, 1), { areas: [], reviewers: {} })[0].kind).toBe('owner');
    });

    it('evaluates quorum and returns one stage on rejection', () => {
        expect(evaluateStage(['approved', 'open'], 'all')).toBe('pending');
        expect(evaluateStage(['approved', 'open'], 'any')).toBe('approved');
        expect(evaluateStage(['approved', 'changes'], 'any')).toBe('returned');
        expect(evaluateStage(['approved', 'superseded'], 'all')).toBe('approved');
        expect(returnTarget(0)).toBe(-1);
        expect(returnTarget(2)).toBe(1);
    });

    it('checks decide permissions by id or email', () => {
        expect(canDecide(['A@x.com'], { userId: 'u1', email: 'a@X.com', isAdmin: false })).toBe('assignee');
        expect(canDecide([], { userId: 'u1', isAdmin: true })).toBe('admin');
        expect(canDecide(['b'], { userId: 'u1', isAdmin: false })).toBeNull();
    });

    it('rejects invalid chain templates', () => {
        expect(() => validateStages([])).toThrow();
        expect(() => validateStages([{ kind: 'roles', roles: [] }])).toThrow();
    });

    it('splits impact edges into buckets', () => {
        const out = splitImpact([
            { type: 'REFERENCES', outbound: true, documentId: 'other' },
            { type: 'REFERENCES', outbound: false, documentId: 'other' },
            { type: 'REFERENCES', outbound: false, documentId: 'me' },
            { type: 'EXCEPTION_TO', outbound: true, documentId: 'me' },
            { type: 'SUPERSEDES', outbound: false, documentId: 'me' },
        ], 'me');
        expect([out.references.length, out.citedBy.length, out.exceptions.length, out.supersedes.length]).toEqual([2, 1, 1, 1]);
    });
});
