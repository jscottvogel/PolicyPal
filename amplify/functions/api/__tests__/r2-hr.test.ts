/** R2 HR essentials (pure / mocked DB — never touches Neon). */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls: { text: string; params: unknown[] }[] = [];
let responder: (text: string, params: unknown[]) => any[] = () => [];
const run = (text: string, params: unknown[]) => { calls.push({ text, params }); return Promise.resolve(responder(text, params)); };
const fakeSql: any = (strings: any, ...vals: unknown[]) =>
    Array.isArray(strings) && (strings as any).raw ? run(strings.join('$?'), vals) : run(String(strings), vals);
fakeSql.query = (text: string, params: unknown[] = []) => run(text, params);
vi.mock('../../common/db', () => ({ getSql: () => fakeSql, withTx: async (fn: any) => fn(fakeSql) }));
vi.mock('../../common/llm', () => ({ complete: async () => '', completeJson: async () => ({}), modelId: () => 'test', DEFAULT_MODEL: 'test' }));
vi.mock('../../common/vector-utils', () => ({ generateEmbedding: async () => [] }));

const { classifyKeywords, classifySensitive, empatheticMessage, CATEGORIES } = await import('../../common/hr/sensitive');
const { hrLint } = await import('../../common/hr/hr-lint');
const { pseudonym, matchesAudience, toCsv, assertNoticePeriod, earliestEffective, plainSummary } = await import('../../common/hr/hr');
const { applyHrStages, LEGAL_STAGE } = await import('../../common/lifecycle/review-routing');
const { escalationEmail } = await import('../../common/escalation');
const { pseudonymizeQa, actions: esc } = await import('../actions/escalations');
const { campaignCsv, acknowledge } = await import('../../common/hr/acks');
const { actions: hr } = await import('../actions/hr');

const employee = { userId: 'emp-1', email: 'emp@x.com', groups: ['Users'], isAdmin: false, tenantId: 'acme' };
const hrAdmin = { userId: 'hr-1', email: 'hr@x.com', groups: ['HRAdmins'], isAdmin: false, tenantId: 'acme' };

beforeEach(() => { calls.length = 0; responder = () => []; });

describe('sensitive-topic classifier', () => {
    const cases: [string, string][] = [
        ['My manager keeps making sexual comments and touching me', 'harassment'],
        ['I think I was passed over because of my race', 'discrimination'],
        ['After I reported it they cut my hours as retaliation', 'retaliation'],
        ['A coworker threatened to bring a gun to work', 'safety_violence'],
        ['How do I request FMLA leave for surgery?', 'leave_medical'],
        ['I want to report fraud anonymously to the ethics line', 'whistleblower_ethics'],
        ['My paycheck is missing overtime I worked', 'pay_dispute'],
    ];
    for (const [q, cat] of cases) it(`${cat}: "${q.slice(0, 30)}…"`, () => {
        const c = classifyKeywords(q);
        expect(c.sensitive).toBe(true);
        expect(c.category).toBe(cat);
    });
    it('ordinary questions are not sensitive by keyword', () => {
        expect(classifyKeywords('How many vacation days do I get?').sensitive).toBe(false);
    });
    it('safety is urgent with the shortest SLA', () => {
        const c = classifyKeywords('someone threatened to kill me');
        expect(c.priority).toBe('urgent');
        expect(c.slaHours).toBe(Math.min(...Object.values(CATEGORIES).map((d) => d.slaHours)));
    });
    it('LLM failure fails toward escalation only for borderline text; keyword hit wins', async () => {
        const boom = async () => { throw new Error('bedrock down'); };
        expect((await classifySensitive('My boss yells at me and I feel unsafe', { llm: boom as any })).sensitive).toBe(true);
        expect((await classifySensitive('sexual harassment', { llm: boom as any })).source).toBe('keyword');
    });
    it('LLM can flag what keywords miss', async () => {
        const llm = async () => ({ sensitive: true, category: 'retaliation' });
        const c = await classifySensitive('They moved my desk to the basement after I spoke up at the meeting', { llm: llm as any });
        expect(c.category).toBe('retaliation');
    });
    it('empathetic message includes configured contacts and ticket ref', () => {
        const m = empatheticMessage(classifyKeywords('I am being harassed'), { hrContact: 'hr@acme.com', ethicsHotline: '1-800-ETHICS' }, 'abc12345');
        expect(m).toMatch(/hr@acme\.com/);
        expect(m).toMatch(/1-800-ETHICS/);
        expect(m).toMatch(/abc12345/);
    });
});

describe('escalation email privacy', () => {
    it('contains only link + category, never the question', () => {
        const m = escalationEmail('t-1', { category: 'harassment', reason: 'sensitive_topic', priority: 'high' }, 'https://app.example');
        expect(m.body).toMatch(/https:\/\/app\.example\/#escalations\?ticket=t-1/);
        expect(m.body).toMatch(/harassment/);
        expect(`${m.subject}${m.body}`).not.toMatch(/Question|Draft|User:/);
    });
});

describe('Q&A log pseudonymization', () => {
    it('hides user_id unless linked to a ticket; pseudonym is stable per tenant', () => {
        const out: any[] = pseudonymizeQa([{ user_id: 'alice', ticket_id: null }, { user_id: 'bob', ticket_id: 't1' }], 'acme');
        expect(out[0].user_id).toBe(pseudonym('alice', 'acme'));
        expect(out[0].user_id).not.toContain('alice');
        expect(out[1].user_id).toBe('bob');
        expect(pseudonym('alice', 'acme')).not.toBe(pseudonym('alice', 'other'));
    });
    it('every auditLog read is recorded in audit_event and filtered by tenant', async () => {
        responder = (t) => (/FROM qa_audit_log/.test(t) ? [{ id: 'q', user_id: 'alice', ticket_id: null }] : /INSERT INTO audit_event/.test(t) ? [{ id: 'a' }] : []);
        const r: any = await esc['escalations.auditLog']({ limit: 5 }, hrAdmin as any);
        expect(r[0].user_id).toMatch(/^u_/);
        expect(calls.find((c) => /FROM qa_audit_log/.test(c.text))!.params).toContain('acme');
        expect(calls.some((c) => /INSERT INTO audit_event/.test(c.text) && c.params.includes('qa_log.read'))).toBe(true);
    });
    it('employees cannot read the log', async () => {
        await expect(esc['escalations.auditLog']({}, employee as any)).rejects.toThrow(/Forbidden/);
    });
});

describe('HR/legal lint', () => {
    it('flags NLRA overbreadth, promissory language and missing disclaimers', () => {
        const f = hrLint([{ text: 'Employees must not discuss wages with coworkers. You will never be terminated without cause.' }], { atWillJurisdiction: true });
        const codes = f.map((x) => x.code);
        expect(codes).toEqual(expect.arrayContaining(['nlra_overbreadth', 'promissory', 'missing_at_will', 'missing_eeo', 'missing_anti_retaliation']));
    });
    it('clean handbook text passes', () => {
        const f = hrLint([
            { text: 'Employment with the Company is at-will. This handbook is not a contract of employment.' },
            { text: 'The Company is an equal employment opportunity employer.' },
            { text: 'Retaliation against anyone who reports a concern in good faith is prohibited.' },
        ], { atWillJurisdiction: true });
        expect(f).toEqual([]);
    });
});

describe('HR routing', () => {
    const base = [{ name: 'Owner', kind: 'owner' as const, quorum: 'all' as const }, { name: 'Sign-off', kind: 'roles' as const, roles: ['approver'], quorum: 'all' as const }];
    it('HR at standard+ gets Legal before sign-off', () => {
        const s = applyHrStages(base, { areas: ['hr'], tier: 'standard' });
        expect(s.map((x) => x.name)).toEqual(['Owner', LEGAL_STAGE.name, 'Sign-off']);
    });
    it('HR at low tier: no Legal unless AI drafted', () => {
        expect(applyHrStages(base, { areas: ['hr'], tier: 'low' })).toEqual(base);
        expect(applyHrStages(base, { areas: ['hr'], tier: 'low', origin: 'ai' }).some((s) => s.name === LEGAL_STAGE.name)).toBe(true);
    });
    it('optional extra roles (payroll / labor relations)', () => {
        const s = applyHrStages(base, { areas: ['hr'], tier: 'high', extraRoles: ['Payroll', 'labor_relations'] });
        expect(s.find((x) => x.name === 'HR specialists')!.roles).toEqual(['payroll', 'labor_relations']);
    });
    it('non-HR policies untouched', () => expect(applyHrStages(base, { areas: ['security'], tier: 'critical' })).toEqual(base));
});

describe('change notices', () => {
    it('notice period enforced unless waived', () => {
        expect(earliestEffective('2026-01-01', 30)).toBe('2026-01-31');
        expect(() => assertNoticePeriod('2026-01-10', '2026-01-01', 30)).toThrow(/notice/i);
        expect(() => assertNoticePeriod('2026-01-10', '2026-01-01', 30, true)).not.toThrow();
        expect(() => assertNoticePeriod('2026-02-01', '2026-01-01', 30)).not.toThrow();
    });
    it('system-generated summaries are not plain-language summaries', () => {
        expect(plainSummary('Draft from 1.0')).toBe('');
        expect(plainSummary('AI draft from 3 control(s)')).toBe('');
        expect(plainSummary('We now allow 3 remote days a week.')).toBe('We now allow 3 remote days a week.');
    });
});

describe('acknowledgements', () => {
    it('audience matching: empty = everyone, jurisdiction prefix', () => {
        expect(matchesAudience({ department: 'Sales' }, {})).toBe(true);
        expect(matchesAudience({ jurisdiction: 'US-CA' }, { jurisdictions: ['US'] })).toBe(true);
        expect(matchesAudience({ jurisdiction: 'UK' }, { jurisdictions: ['us'] })).toBe(false);
        expect(matchesAudience({ department: 'sales' }, { departments: ['Engineering'] })).toBe(false);
    });
    it('CSV escapes and guards against formula injection', () => {
        const csv = toCsv(['a', 'b'], [['x,y', '=cmd()']]);
        expect(csv).toContain('"x,y"');
        expect(csv).not.toMatch(/,=cmd/);
        expect(campaignCsv([]).split('\r\n')[0]).toMatch(/^user_id,email/);
    });
    it('cannot acknowledge without reading to the end', async () => {
        const campaign = { id: 'c1', status: 'active', version_id: 'v1', document_id: 'd1', audience: {} };
        let ack: any = { id: 'a1', opened_at: new Date(), read_to_end_at: null, acknowledged_at: null };
        responder = (t) => /FROM ack_campaign/.test(t) ? [campaign] : /FROM employee_profile/.test(t) ? [{ user_id: 'emp-1' }]
            : /SELECT \* FROM policy_acknowledgement/.test(t) ? [ack] : /UPDATE policy_acknowledgement/.test(t) ? [{ acknowledged_at: 'now' }] : [];
        await expect(acknowledge(fakeSql, 'acme', 'c1', 'emp-1', async () => 'h')).rejects.toThrow(/Scroll to the end/);
        ack = { ...ack, read_to_end_at: new Date() };
        const r: any = await acknowledge(fakeSql, 'acme', 'c1', 'emp-1', async () => 'hash123');
        expect(r.contentHash).toBe('hash123');
    });
    it('admin campaign actions require HR admin', async () => {
        for (const a of ['acks.createCampaign', 'acks.campaignStatus', 'acks.exportCsv', 'acks.listCampaigns', 'hr.saveSettings', 'acks.sendReminders']) {
            await expect(hr[a]({ id: 'x', versionId: 'v' }, employee as any)).rejects.toThrow(/Forbidden/);
        }
    });
});

describe('privacy notice', () => {
    it('status reports retention days from qa_retention_days', async () => {
        responder = (t) => (/FROM review_setting/.test(t) ? [{ key: 'qa_retention_days', value: 45 }] : []);
        const s: any = await hr['privacy.status']({}, employee as any);
        expect(s.retentionDays).toBe(45);
        expect(s.accepted).toBe(false);
    });
    it('accept records acceptance + audit event', async () => {
        responder = (t) => (/INSERT INTO audit_event/.test(t) ? [{ id: 'a' }] : []);
        await hr['privacy.accept']({}, employee as any);
        expect(calls.some((c) => /INSERT INTO chat_notice_acceptance/.test(c.text))).toBe(true);
        expect(calls.some((c) => /INSERT INTO audit_event/.test(c.text) && c.params.includes('privacy.accepted'))).toBe(true);
    });
    it('employees only see contacts from hr.getSettings', async () => {
        const s: any = await hr['hr.getSettings']({}, employee as any);
        expect(Object.keys(s).sort()).toEqual(['ethicsHotline', 'hrContact', 'qaRetentionDays']);
    });
});
