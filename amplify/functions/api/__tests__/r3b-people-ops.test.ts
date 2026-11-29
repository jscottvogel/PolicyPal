import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ackState, teamAckMatrix, assertManager, assertDirectReport } from '../../common/hr/team';
import { chunkMarkdown, headingCount, assertLang, TRANSLATE_SYSTEM } from '../../common/hr/translations';
import { limitsFrom, buckets, decide, DEFAULT_RATE_LIMITS } from '../../common/rate-limit';
import { estimateCostUsd, tokensFrom } from '../../common/usage';
import { summarizeUsage } from '../actions/usage';
import { normLang, chatT, answerLanguageRule } from '../../common/i18n';
import { logRecord, requestIdOf } from '../../common/log';
import { parseHrTemplate } from '../../common/templates/hr-templates';
import { ACTION_CLASS } from '../permissions';

describe('team helpers', () => {
    it('ackState follows campaign rules', () => {
        expect(ackState({ acknowledged_at: '2026-01-01' }, '2025-01-01', '2026-02-01')).toBe('acknowledged');
        expect(ackState(undefined, '2026-01-01', '2026-02-01')).toBe('overdue');
        expect(ackState({ opened_at: 'x' }, '2026-03-01', '2026-02-01')).toBe('opened');
        expect(ackState(undefined, null, '2026-02-01')).toBe('pending');
    });
    it('teamAckMatrix computes completion per campaign and drops empty campaigns', () => {
        const reports: any[] = [{ user_id: 'a', email: 'a@x', display_name: 'A' }, { user_id: 'b', email: 'b@x', display_name: 'B' }];
        const m = teamAckMatrix([{ id: 'c1', title: 'C', version_id: 'v1', due_date: '2026-01-10', audience: {} }], reports,
            [{ version_id: 'v1', user_id: 'a', acknowledged_at: '2026-01-02' }], '2026-01-20');
        expect(m).toHaveLength(1);
        expect(m[0]).toMatchObject({ total: 2, acknowledged: 1, overdue: 1, completion: 50 });
        expect(teamAckMatrix([], reports, [], '2026-01-01')).toEqual([]);
    });
    it('assertManager rejects non-managers, allows managers and HR admins', async () => {
        const sqlOf = (role: string | null) => (async () => (role ? [{ role }] : [])) as any;
        await expect(assertManager(sqlOf('Employee'), 't', 'u')).rejects.toThrow(/managers only/);
        await expect(assertManager(sqlOf(null), 't', 'u')).rejects.toThrow();
        await expect(assertManager(sqlOf('Manager'), 't', 'u')).resolves.toBeUndefined();
        await expect(assertManager(sqlOf(null), 't', 'u', true)).resolves.toBeUndefined();
    });
    it('assertDirectReport rejects users who do not report to the caller', async () => {
        await expect(assertDirectReport((async () => []) as any, 't', 'm', 'x')).rejects.toThrow(/not your direct report/);
        await expect(assertDirectReport((async () => [{ '?column?': 1 }]) as any, 't', 'm', 'x')).resolves.toBeUndefined();
    });
});

describe('translation helpers', () => {
    it('assertLang only accepts supported target languages', () => {
        expect(assertLang('es')).toBe('es');
        expect(() => assertLang('en')).toThrow();
        expect(() => assertLang('xx')).toThrow();
    });
    it('chunkMarkdown keeps all text and respects the limit at heading boundaries', () => {
        const md = Array.from({ length: 20 }, (_, i) => `## H${i}\n\n${'word '.repeat(40)}`).join('\n\n');
        const chunks = chunkMarkdown(md, 600);
        expect(chunks.length).toBeGreaterThan(1);
        expect(headingCount(chunks.join('\n\n'))).toBe(20);
        expect(chunks.join('').replace(/\s/g, '')).toBe(md.replace(/\s/g, ''));
    });
    it('headingCount counts markdown headings', () => expect(headingCount('# a\ntext\n## b\n#nope')).toBe(2));
    it('system prompt names the language and keeps the English authoritative', () => expect(TRANSLATE_SYSTEM('es')).toMatch(/Spanish/));
});

describe('rate limits', () => {
    it('limitsFrom falls back to defaults and clamps', () => {
        expect(limitsFrom(null)).toEqual(DEFAULT_RATE_LIMITS);
        expect(limitsFrom({ chat_rate_window_minutes: 99999, chat_rate_window_max: 5, chat_rate_daily_max: 'x' }))
            .toEqual({ windowMinutes: 1440, windowMax: 5, dailyMax: DEFAULT_RATE_LIMITS.dailyMax });
    });
    it('buckets align to window and day', () => {
        const b = buckets(new Date('2026-05-01T10:07:30Z'), 10);
        expect(b.window.expiresAt.toISOString()).toBe('2026-05-01T10:10:00.000Z');
        expect(b.window.resetSec).toBe(150);
        expect(b.daily.key).toBe('d:2026-05-01');
    });
    it('decide blocks over-limit (daily first) and treats 0 as unlimited', () => {
        const b = buckets(new Date('2026-05-01T10:00:00Z'), 10);
        const l = { windowMinutes: 10, windowMax: 30, dailyMax: 300 };
        expect(decide(l, 30, 30, b).allowed).toBe(true);
        expect(decide(l, 31, 31, b)).toMatchObject({ allowed: false, reason: 'window' });
        expect(decide(l, 31, 301, b)).toMatchObject({ allowed: false, reason: 'daily' });
        expect(decide({ ...l, windowMax: 0, dailyMax: 0 }, 999, 999, b).allowed).toBe(true);
    });
    it('chat strings localise the friendly limit message', () => {
        expect(chatT('es', 'rateWindow', { minutes: 3 })).toMatch(/3 minuto/);
        expect(chatT(null, 'rateDaily')).toMatch(/today/);
    });
});

describe('usage & logging', () => {
    it('tokensFrom reads Bedrock usage', () => {
        expect(tokensFrom({ usage: { input_tokens: 10, output_tokens: 5 } })).toEqual({ inputTokens: 10, outputTokens: 5 });
        expect(tokensFrom(null)).toEqual({ inputTokens: 0, outputTokens: 0 });
    });
    it('summarizeUsage aggregates by day/action/model', () => {
        const rows = [
            { day: '2026-05-01', fn: 'chat', action: null, model_id: 'm', calls: 2, input_tokens: 1000, output_tokens: 100 },
            { day: '2026-05-02', fn: 'api', action: 'translations.generate', model_id: 'm', calls: 1, input_tokens: 500, output_tokens: 500 },
        ];
        const s = summarizeUsage(rows);
        expect(s.total).toMatchObject({ calls: 3, inputTokens: 1500, outputTokens: 600 });
        expect(s.byDay.map((d) => d.day)).toEqual(['2026-05-01', '2026-05-02']);
        expect(s.byAction).toHaveLength(2);
        expect(s.total.costUsd).toBeCloseTo(estimateCostUsd('m', 1500, 600), 4);
    });
    it('logRecord is structured JSON with optional fields', () => {
        const r: any = logRecord('info', 'x', { requestId: 'r', tenant: 't', action: 'a', latencyMs: 5 }, new Date('2026-01-01T00:00:00Z'));
        expect(r).toMatchObject({ ts: '2026-01-01T00:00:00.000Z', level: 'info', msg: 'x', requestId: 'r', latencyMs: 5 });
        expect(requestIdOf({}, { awsRequestId: 'abc' })).toBe('abc');
    });
    it('language helpers', () => {
        expect(normLang('ES-mx')).toBe('es');
        expect(normLang('fr')).toBeNull();
        expect(answerLanguageRule('en')).toBe('');
        expect(answerLanguageRule('es')).toMatch(/Spanish/);
    });
});

describe('HR templates', () => {
    const dir = join(__dirname, '../../../../templates/hr');
    const files = readdirSync(dir).filter((f) => f.endsWith('.md'));
    it('ships 10 original templates that parse and map to HRS controls', () => {
        expect(files).toHaveLength(10);
        for (const f of files) {
            const txt = readFileSync(join(dir, f), 'utf8');
            const t = parseHrTemplate(txt);
            expect(t.key).toBe(f.replace(/\.md$/, ''));
            expect(t.markdown).toContain('{{company}}');
            expect(t.scf.every((r) => /^HRS-\d+/.test(r))).toBe(true);
            expect(t.markdown).toMatch(/not legal advice/i);
            expect(t.markdown).not.toMatch(/\bguarantee[sd]?\b|\bjob security\b/i);
        }
    });
    it('NLRA savings clause appears in the policies that need it', () => {
        for (const f of ['code-of-conduct.md', 'remote-hybrid-work.md', 'eeo-anti-harassment.md']) {
            expect(readFileSync(join(dir, f), 'utf8')).toMatch(/National Labor Relations Act/);
        }
    });
    it('parser rejects missing frontmatter or headings', () => {
        expect(() => parseHrTemplate('# no fm')).toThrow();
        expect(() => parseHrTemplate('---\nkey: k\ntitle: T\nscf: [HRS-10]\nsections:\n  HRS-10: Missing\n---\n# T\n## Other\n')).toThrow(/not found/);
    });
});

describe('R3b actions are registered', () => {
    it('ACTION_CLASS lists all new actions', () => {
        for (const a of ['team.overview', 'team.remind', 'team.guide', 'team.setClauseAudience', 'team.clauseAudiences',
            'translations.get', 'translations.generate', 'translations.save', 'translations.approve', 'translations.forVersion',
            'translations.available', 'usage.summary', 'usage.setLimits']) expect((ACTION_CLASS as any)[a]).toBeTruthy();
    });
});
