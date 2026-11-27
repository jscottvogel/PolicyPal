import { describe, it, expect, vi } from 'vitest';
import {
    canSendText, promptControls, buildDraftPrompt, buildRewritePrompt, parseControlTags, draftCoverage,
    matchBlocksToClauses, generateDraft, isCopyrightedFramework, type DraftControl,
} from '../authoring/drafter';
import {
    readability, readabilityScore, countSyllables, modalityProfile, jargonTerms, clauseScore, scoreTone,
    assessTone, buildTonePrompt, reevaluationReasons, shouldOpenRefresh, reevaluate, type ToneProfile, type ToneResult,
} from '../authoring/tone';
import { applyAiDraftStages, hasAiDraftStages, buildChain, TONE_STAGE, LEGAL_STAGE, type StageTemplate } from '../lifecycle/review-routing';

const ISO_TEXT = 'The organization shall define and apply an information security risk assessment process (ISO verbatim).';
const ctl = (o: Partial<DraftControl>): DraftControl => ({ id: 'id', ref: 'X-1', title: 'Title', framework: 'scf', description: 'desc', metadata: {}, ...o });
const profile: ToneProfile = { id: 'p1', version: 1, name: 'Professional plain-language', dos: ['Use "you"'], donts: ['Avoid legalese'], reading_level: 9, voice: 'we/you', strictness: 'must for requirements' };

describe('drafter licensing rule', () => {
    it('recognises copyrighted frameworks', () => {
        for (const k of ['iso27001-2022', 'pci-dss-4', 'soc2-tsc', 'iso-27002', 'PCI_DSS']) expect(isCopyrightedFramework(k)).toBe(true);
        for (const k of ['scf', 'nist-800-53', 'hipaa', 'gdpr']) expect(isCopyrightedFramework(k)).toBe(false);
    });

    it('sends text for open frameworks, titles only for ISO/PCI/SOC2 unless licensed', () => {
        expect(canSendText(ctl({ framework: 'scf' }))).toBe(true);
        expect(canSendText(ctl({ framework: 'iso27001-2022', description: ISO_TEXT }))).toBe(false);
        expect(canSendText(ctl({ framework: 'pci-dss-4' }))).toBe(false);
        expect(canSendText(ctl({ framework: 'soc2-tsc' }))).toBe(false);
        expect(canSendText(ctl({ framework: 'iso27001-2022', metadata: { licensed: true } }))).toBe(true);
        expect(canSendText(ctl({ framework: 'soc2-tsc', metadata: { source: 'licensed-upload' } }))).toBe(true);
        expect(canSendText(ctl({ framework: 'scf', metadata: { stub: true } }))).toBe(false);
        expect(canSendText(ctl({ framework: 'scf', description: '  ' }))).toBe(false);
    });

    it('never puts unlicensed ISO statement text in the prompt', () => {
        const pcs = promptControls([
            ctl({ id: 'a', framework: 'iso27001-2022', ref: '6.1.2', title: 'Information security risk assessment', description: ISO_TEXT }),
            ctl({ id: 'b', framework: 'scf', ref: 'RSK-04', title: 'Risk assessment', description: 'SCF open statement text' }),
            ctl({ id: 'c', framework: 'pci-dss-4', ref: '8.3.1', title: 'MFA', description: 'PCI text', metadata: { licensed: true } }),
        ]);
        expect(pcs.map((c) => c.tag)).toEqual(['C1', 'C2', 'C3']);
        expect(pcs[0].text).toBeUndefined();
        const { system, user } = buildDraftPrompt(pcs, { title: 'Risk Policy' }, profile, [{ body: 'We keep it simple.' }]);
        expect(user).not.toContain('ISO verbatim');
        expect(user).toContain('C1 | iso27001-2022 6.1.2 | Information security risk assessment | (title only)');
        expect(user).toContain('SCF open statement text');
        expect(user).toContain('PCI text'); // licensed import
        expect(system).toContain('TONE PROFILE v1');
        expect(system).toContain('We keep it simple.');
        expect(system).toMatch(/\[\[C2, C5\]\]/);
    });

    it('rewrite prompt respects the licensing rule too', () => {
        const pcs = promptControls([ctl({ framework: 'soc2-tsc', ref: 'CC6.1', title: 'Logical access', description: 'AICPA verbatim' })]);
        const { user } = buildRewritePrompt('Users must use MFA. [[C1]]', { controls: pcs }, null, []);
        expect(user).not.toContain('AICPA verbatim');
        expect(user).toContain('CC6.1');
    });

    it('caps controls at 40', () => {
        expect(promptControls(Array.from({ length: 50 }, (_, i) => ctl({ id: String(i) }))).length).toBe(40);
    });

    it('generateDraft calls the injected LLM and reports coverage', async () => {
        const llm = vi.fn().mockResolvedValue('```markdown\n## Policy\n\nYou must use MFA. [[C1]]\n```');
        const out = await generateDraft([ctl({ id: 'a' }), ctl({ id: 'b', ref: 'X-2' })], { title: 'T' }, null, [], llm);
        expect(llm).toHaveBeenCalledOnce();
        expect(out.markdown.startsWith('## Policy')).toBe(true);
        expect(out.coverage.percent).toBe(50);
        expect(out.coverage.missing.map((c) => c.tag)).toEqual(['C2']);
    });
});

describe('clause-control tag parsing', () => {
    const md = `## Purpose

This policy explains access rules.

## Policy

- You must use MFA for all admin access. [[C1, C3]]
- Access is reviewed quarterly. [[ c2 ]]
Managers approve new
access within two days. [[C2]]

## Bogus [[C1]]

Unknown tag here. [[C9]]`;

    it('strips tags and maps blocks to controls', () => {
        const r = parseControlTags(md, new Set(['C1', 'C2', 'C3']));
        expect(r.markdown).not.toMatch(/\[\[/);
        expect(r.blocks).toEqual([
            { text: '- You must use MFA for all admin access.', tags: ['C1', 'C3'] },
            { text: '- Access is reviewed quarterly.', tags: ['C2'] },
            { text: 'Managers approve new access within two days.', tags: ['C2'] },
        ]);
        expect(r.unknown).toEqual(['C9']);
    });

    it('computes coverage from tags', () => {
        const pcs = promptControls([ctl({ id: 'a' }), ctl({ id: 'b' }), ctl({ id: 'c' }), ctl({ id: 'd' })]);
        const { blocks } = parseControlTags(md, new Set(pcs.map((c) => c.tag)));
        const cov = draftCoverage(blocks, pcs);
        expect(cov.covered.map((c) => [c.tag, c.clauses])).toEqual([['C1', 1], ['C2', 2], ['C3', 1]]);
        expect(cov.missing.map((c) => c.tag)).toEqual(['C4']);
        expect(cov.percent).toBe(75);
    });

    it('matches tagged blocks to saved clauses', () => {
        const { blocks } = parseControlTags(md, new Set(['C1', 'C2', 'C3']));
        const clauses = [
            { clause_id: 'k1', text: 'You must use MFA for all admin access.' },
            { clause_id: 'k2', text: 'Access is reviewed quarterly.' },
            { clause_id: 'k3', text: 'Managers approve new access within two days.' },
        ];
        const pairs = matchBlocksToClauses(blocks, clauses, new Map([['C1', 'ctl-1'], ['C2', 'ctl-2'], ['C3', 'ctl-3']]));
        expect(pairs).toEqual(expect.arrayContaining([
            { clauseId: 'k1', controlId: 'ctl-1' }, { clauseId: 'k1', controlId: 'ctl-3' },
            { clauseId: 'k2', controlId: 'ctl-2' }, { clauseId: 'k3', controlId: 'ctl-2' },
        ]));
        expect(pairs).toHaveLength(4);
    });
});

describe('tone scoring & readability', () => {
    it('counts syllables and readability', () => {
        expect(countSyllables('cat')).toBe(1);
        expect(countSyllables('policy')).toBe(3);
        const simple = readability('You must lock your screen. We check this each day.');
        const dense = readability('Notwithstanding the aforementioned considerations, organizational representatives shall systematically institutionalize comprehensive authentication methodologies.');
        expect(simple.grade).toBeLessThan(6);
        expect(dense.grade).toBeGreaterThan(15);
        expect(readability('').words).toBe(0);
    });

    it('readability score penalises grades above target', () => {
        expect(readabilityScore(8, 9)).toBe(100);
        expect(readabilityScore(11, 9)).toBe(76);
        expect(readabilityScore(30, 9)).toBe(0);
    });

    it('modality and jargon heuristics', () => {
        const m = modalityProfile('You must not share. You must lock. Staff should report. Users shall comply.');
        expect(m['must not']).toBe(1);
        expect(m['must']).toBe(1);
        expect(m['should']).toBe(1);
        expect(m['shall']).toBe(1);
        expect(jargonTerms('We hereby utilize controls pursuant to law.')).toEqual(expect.arrayContaining(['hereby', 'utilize', 'pursuant to']));
        expect(jargonTerms('Plain words only.')).toEqual([]);
    });

    it('combines AI tone match with readability, weighted by words', () => {
        expect(clauseScore(100, 5, 9)).toBe(100);
        expect(clauseScore(50, 5, 9)).toBe(65);
        const clauses = [
            { eid: 'a', text: 'You must lock your screen when you leave your desk.' },
            { eid: 'b', text: 'Notwithstanding the aforementioned, personnel shall hereby institutionalize comprehensive authentication methodologies forthwith.' },
        ];
        const r = scoreTone(clauses, [{ eid: 'a', toneMatch: 95 }, { eid: 'b', toneMatch: 20, issues: ['legalese'], suggestion: 'Use MFA.' }], profile, 70, 'ok');
        expect(r.clauses[0].flagged).toBe(false);
        expect(r.clauses[1].flagged).toBe(true);
        expect(r.flagged.map((c) => c.eid)).toEqual(['b']);
        expect(r.score).toBeGreaterThan(0);
        expect(r.score).toBeLessThan(80);
        expect(r.jargon).toEqual(expect.arrayContaining(['notwithstanding', 'hereby']));
        expect(r.profileVersion).toBe(1);
    });

    it('missing LLM judgement defaults to neutral 75', () => {
        const r = scoreTone([{ eid: 'x', text: 'Lock it.' }], [], profile, 70);
        expect(r.clauses[0].toneMatch).toBe(75);
    });

    it('assessTone uses a mocked LLM and the profile prompt', async () => {
        const llm = vi.fn().mockResolvedValue({ summary: 'Mostly on tone', clauses: [{ eid: 'a', toneMatch: 90, issues: [] }] });
        const r = await assessTone({ profile, samples: [{ body: 'Sample.' }], clauses: [{ eid: 'a', text: 'You must lock your screen.' }, { eid: 'e', text: '  ' }], threshold: 70 }, llm as any);
        expect(llm).toHaveBeenCalledOnce();
        const [system, user] = llm.mock.calls[0];
        expect(system).toContain('Professional plain-language');
        expect(user).not.toContain('"eid":"e"');
        expect(r.summary).toBe('Mostly on tone');
        expect(r.clauses).toHaveLength(1);
        expect(buildTonePrompt(profile, [], [{ eid: 'q', text: 't' }]).user).toContain('"eid":"q"');
    });
});

describe('routing: AI drafts get Tone & Style + Legal stages', () => {
    const template: StageTemplate[] = [
        { name: 'Area review', kind: 'areas', quorum: 'all' },
        { name: 'Owner sign-off', kind: 'owner', quorum: 'any' },
    ];

    it('inserts both stages before the final stage for AI drafts', () => {
        const t = applyAiDraftStages(template, { origin: 'ai', required: true });
        expect(t.map((s) => s.name)).toEqual(['Area review', 'Tone & Style', 'Legal', 'Owner sign-off']);
        expect(hasAiDraftStages(t)).toBe(true);
    });

    it('leaves human drafts alone, and only removes for disabled setting or admin waiver', () => {
        expect(applyAiDraftStages(template, { origin: 'human', required: true })).toEqual(template);
        expect(applyAiDraftStages(template, { origin: 'ai', required: false })).toEqual(template);
        expect(applyAiDraftStages(template, { origin: 'ai', required: true, waived: true })).toEqual(template);
    });

    it('does not duplicate stages already present', () => {
        const t = applyAiDraftStages([LEGAL_STAGE, ...template], { origin: 'ai', required: true });
        expect(t.filter((s) => s.name === 'Legal')).toHaveLength(1);
        expect(t.filter((s) => s.name === 'Tone & Style')).toHaveLength(1);
    });

    it('fixed tone area stage builds even when the policy touches no areas', () => {
        const chain = buildChain(applyAiDraftStages(template, { origin: 'ai', required: true }), {
            areas: [], areaNames: { tone: 'Tone & Style' }, reviewers: { 'area:tone': ['editor@x.com'], 'role:legal': ['lawyer@x.com'] }, ownerId: 'owner@x.com',
        });
        expect(chain.map((s) => s.name)).toEqual(['Tone & Style', 'Legal', 'Owner sign-off']);
        expect(chain[0].slots[0]).toMatchObject({ slot: 'area:tone', label: 'Tone & Style', assignees: ['editor@x.com'] });
        expect(chain[1].slots[0].assignees).toEqual(['lawyer@x.com']);
        expect(TONE_STAGE.areas).toEqual(['tone']);
    });
});

describe('refresh trigger logic', () => {
    const now = new Date('2026-11-27T00:00:00Z');
    const daysAgo = (n: number) => new Date(now.getTime() - n * 86400_000);
    const base = { activeProfileId: 'p2', checkedProfileId: 'p2', lastReviewAt: daysAgo(10), lastAssessedAt: null, overdueDays: 365, now };

    it('flags overdue and profile changes', () => {
        expect(reevaluationReasons(base)).toEqual([]);
        expect(reevaluationReasons({ ...base, lastReviewAt: daysAgo(400) })).toEqual(['overdue']);
        expect(reevaluationReasons({ ...base, lastReviewAt: null })).toEqual(['overdue']);
        expect(reevaluationReasons({ ...base, checkedProfileId: 'p1' })).toEqual(['profile_changed']);
        expect(reevaluationReasons({ ...base, checkedProfileId: null, lastReviewAt: daysAgo(500) })).toEqual(['overdue', 'profile_changed']);
        expect(reevaluationReasons({ ...base, lastReviewAt: daysAgo(40), overdueDays: 30 })).toEqual(['overdue']);
    });

    it('skips when recently assessed against the active profile or no profile is active', () => {
        expect(reevaluationReasons({ ...base, checkedProfileId: 'p1', lastReviewAt: daysAgo(900), lastAssessedAt: daysAgo(5) })).toEqual([]);
        expect(reevaluationReasons({ ...base, activeProfileId: null, lastReviewAt: daysAgo(900) })).toEqual([]);
    });

    it('opens a refresh only below threshold and when none is open', () => {
        expect(shouldOpenRefresh(69.9, 70, false)).toBe(true);
        expect(shouldOpenRefresh(70, 70, false)).toBe(false);
        expect(shouldOpenRefresh(40, 70, true)).toBe(false);
    });

    const result = (score: number): ToneResult => ({
        profileId: 'p2', profileVersion: 2, score, threshold: 70, readability: { grade: 8, ease: 60, target: 9, score: 100 },
        modality: {}, jargon: [], summary: '', clauses: [], flagged: [],
    });

    it('reevaluate stores the assessment and opens a refresh review below threshold (mock LLM)', async () => {
        const llm = vi.fn().mockResolvedValue({ summary: 'off tone', clauses: [{ eid: 'a', toneMatch: 10 }] });
        const store = vi.fn().mockResolvedValue('as-1');
        const openRefresh = vi.fn().mockResolvedValue('rr-1');
        const out = await reevaluate({
            assess: () => assessTone({ profile, samples: [], clauses: [{ eid: 'a', text: 'Notwithstanding the aforementioned, personnel shall hereby institutionalize comprehensive authentication methodologies.' }], threshold: 70 }, llm as any),
            store, hasOpenRefresh: async () => false, openRefresh,
        });
        expect(store).toHaveBeenCalledOnce();
        expect(openRefresh).toHaveBeenCalledWith(expect.objectContaining({ score: out.score }), 'as-1');
        expect(out).toMatchObject({ assessmentId: 'as-1', refreshRequestId: 'rr-1' });
        expect(out.score).toBeLessThan(70);
    });

    it('reevaluate does not open a refresh when on tone or one is already open', async () => {
        const openRefresh = vi.fn();
        const ok = await reevaluate({ assess: async () => result(85), store: async () => 'a', hasOpenRefresh: async () => false, openRefresh });
        const dup = await reevaluate({ assess: async () => result(20), store: async () => 'b', hasOpenRefresh: async () => true, openRefresh });
        expect(openRefresh).not.toHaveBeenCalled();
        expect(ok.refreshRequestId).toBeNull();
        expect(dup.refreshRequestId).toBeNull();
    });
});
