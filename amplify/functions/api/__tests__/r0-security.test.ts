/**
 * R0 security regression tests (pure / mocked DB — never touches Neon).
 *  - registry-wide: a non-admin employee can't cause writes through any admin/HR action
 *  - profile self-escalation is rejected
 *  - canViewVersion matrix
 *  - sync rejects non-admins
 *  - client error masking
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- fake Neon: records every statement, returns configurable rows ----
const calls: string[] = [];
let responder: (text: string, params: unknown[]) => any[] = () => [];
const run = (text: string, params: unknown[]) => { calls.push(text); return Promise.resolve(responder(text, params)); };
const fakeSql: any = (strings: any, ...vals: unknown[]) =>
    Array.isArray(strings) && (strings as any).raw ? run(strings.join('$?'), vals) : run(String(strings), vals);
fakeSql.query = (text: string, params: unknown[] = []) => run(text, params);
fakeSql.unsafe = (s: string) => s;

vi.mock('../../common/db', () => ({ getSql: () => fakeSql, logQa: async () => 'qa' }));
vi.mock('../../common/vector-utils', () => ({ generateEmbedding: async () => [] }));
vi.mock('../../common/llm', () => ({ complete: async () => '', modelId: () => 'test', DEFAULT_MODEL: 'test' }));
vi.mock('@aws-sdk/client-s3', () => ({
    S3Client: class { send = async () => { throw new Error('s3 must not be called'); } },
    ListObjectsV2Command: class {}, GetObjectCommand: class {}, PutObjectCommand: class {}, DeleteObjectCommand: class {},
}));

const { registry, handler } = await import('../handler');
const { actions: profile } = await import('../actions/profile');
const { decideView, canViewVersion } = await import('../access');
const { clientMessage, UserError, contextFromIdentity, isHrAdmin } = await import('../types');
const { handler: syncHandler } = await import('../../sync/handler');

const employee = { userId: 'emp-1', email: 'emp@x.com', groups: ['Users'], isAdmin: false };
const hrAdmin = { userId: 'hr-1', email: 'hr@x.com', groups: ['HRAdmins'], isAdmin: false };
const admin = { userId: 'adm-1', email: 'adm@x.com', groups: ['Admins'], isAdmin: true };

const WRITE = /^\s*(INSERT|UPDATE|DELETE|WITH[\s\S]*\b(INSERT|UPDATE|DELETE)\b)/i;
const writes = () => calls.filter((c) => WRITE.test(c) || /\b(INSERT INTO|DELETE FROM|UPDATE\s+\w+\s+SET)\b/i.test(c));

/** Actions an ordinary employee may legitimately call and that may write their OWN data. */
const SELF_SERVICE_WRITES = new Set(['profile.get', 'profile.upsert', 'escalations.create',
    // R2: the caller's own notice acceptance / read receipts / acknowledgement rows.
    'privacy.accept', 'notifications.markRead', 'acks.open', 'acks.readToEnd', 'acks.acknowledge']);

beforeEach(() => { calls.length = 0; responder = () => []; });

describe('registry-wide: non-admin cannot mutate via admin actions', () => {
    const names = Object.keys(registry).filter((n) => !SELF_SERVICE_WRITES.has(n));
    it('has actions to check', () => expect(names.length).toBeGreaterThan(40));
    for (const name of names) {
        it(`${name}: no writes for an employee`, async () => {
            const payload = { id: '00000000-0000-0000-0000-000000000001', versionId: '00000000-0000-0000-0000-000000000002',
                documentId: '00000000-0000-0000-0000-000000000003', userId: 'someone-else', key: 'qa_retention_days', value: 5,
                title: 't', markdown: '# t', name: 'n', status: 'resolved', archived: true };
            await registry[name](payload, employee).catch(() => undefined);
            expect(writes(), `${name} wrote: ${writes().join(' | ')}`).toEqual([]);
        });
    }
});

describe('profile self-escalation', () => {
    const current = { user_id: 'emp-1', role: 'Employee', department: 'Sales', jurisdiction: 'US-CA', hire_date: '2024-01-01', attributes: {} };
    beforeEach(() => { responder = (t) => (/employee_profile/.test(t) ? [current] : []); });

    for (const field of ['role', 'department', 'jurisdiction', 'hireDate', 'attributes'] as const) {
        it(`employee cannot change ${field}`, async () => {
            const val = { role: 'Admin', department: 'Executive', jurisdiction: 'US-NY', hireDate: '2010-01-01', attributes: { clearance: 'top' } }[field];
            await expect(profile['profile.upsert']({ [field]: val }, employee)).rejects.toThrow(/Forbidden/);
            expect(writes()).toEqual([]);
        });
    }
    it('employee cannot update another user', async () => {
        await expect(profile['profile.upsert']({ userId: 'x', displayName: 'y' }, employee)).rejects.toThrow(/Forbidden/);
        await expect(profile['profile.adminUpdate']({ userId: 'x', department: 'HR' }, employee)).rejects.toThrow(/Forbidden/);
        await expect(profile['profile.get']({ userId: 'x' }, employee)).rejects.toThrow(/Forbidden/);
    });
    it('employee may change display prefs and round-trip unchanged ABAC values', async () => {
        await profile['profile.upsert']({ displayName: 'Em', department: 'Sales', jurisdiction: 'us-ca' }, employee);
        const w = writes();
        expect(w.length).toBe(1);
        expect(w[0]).toMatch(/display_name/);
    });
    it('HR admin may update ABAC fields via adminUpdate; Admins group too', async () => {
        await profile['profile.adminUpdate']({ userId: 'emp-1', department: 'Finance', role: 'manager' }, hrAdmin);
        await profile['profile.adminUpdate']({ userId: 'emp-1', jurisdiction: 'US-NY' }, admin);
        expect(writes().length).toBe(2);
    });
    it('adminUpdate validates role', async () => {
        await expect(profile['profile.adminUpdate']({ userId: 'emp-1', role: 'superuser' }, hrAdmin)).rejects.toThrow(/invalid role/);
    });
    it('DB profile role never grants privilege; only groups do', () => {
        expect(isHrAdmin({ ...employee })).toBe(false);
        expect(isHrAdmin(hrAdmin)).toBe(true);
        expect(contextFromIdentity({ sub: 'a', groups: ['Admin'] }).isAdmin).toBe(false); // legacy singular group no longer admin
        expect(contextFromIdentity({ sub: 'a', claims: { 'cognito:groups': ['Admins'] } }).isAdmin).toBe(true);
    });
});

describe('canViewVersion matrix', () => {
    const statuses = ['draft', 'review', 'approved', 'published', 'retired'];
    const cases: [string, any, object, boolean[]][] = [
        // who, ctx, relation, expected per status
        ['employee (unrelated)', employee, {}, [false, false, false, true, false]],
        ['author', employee, { mine: true }, [true, true, true, true, true]],
        ['submitter', employee, { submitted: true }, [true, true, true, true, true]],
        ['reviewer w/ task', employee, { reviewer: true }, [true, true, true, true, true]],
        ['HR admin (unrelated)', hrAdmin, {}, [false, false, false, true, false]],
        ['admin', admin, {}, [true, true, true, true, true]],
    ];
    for (const [who, ctx, rel, exp] of cases) {
        statuses.forEach((status, i) => {
            it(`${who} / ${status} → ${exp[i]}`, () => expect(decideView(ctx, { status, ...rel })).toBe(exp[i]));
        });
    }
    it('missing version → false; DB-backed path uses the row', async () => {
        expect(await canViewVersion(fakeSql, employee, 'v')).toBe(false);
        responder = () => [{ status: 'draft', mine: false, submitted: false, reviewer: false }];
        expect(await canViewVersion(fakeSql, employee, 'v')).toBe(false);
        responder = () => [{ status: 'published' }];
        expect(await canViewVersion(fakeSql, employee, 'v')).toBe(true);
    });
    it('library.getVersionTree hides drafts from unrelated employees', async () => {
        responder = (t) => (/FROM policy_version pv WHERE pv.id/.test(t) ? [{ status: 'draft' }] : []);
        await expect(registry['library.getVersionTree']({ versionId: 'v' }, employee)).rejects.toThrow(/not found/i);
    });
});

describe('sync authorization', () => {
    it('rejects non-admin callers before touching DB/S3', async () => {
        for (const identity of [undefined, { sub: 'u', groups: ['Users'] }, { sub: 'u', claims: { 'cognito:groups': ['HRAdmins'] } }]) {
            for (const args of [{}, { clear: true }]) {
                const r: any = await (syncHandler as any)({ arguments: args, identity }, {} as any, () => undefined);
                expect(r).toEqual({ success: false, message: 'Forbidden: admin only' });
            }
        }
        expect(calls).toEqual([]);
    });
    it('admin clear soft-archives (UPDATE), never DELETE', async () => {
        const r: any = await (syncHandler as any)({ arguments: { clear: true }, identity: { sub: 'a', claims: { 'cognito:groups': ['Admins'] } } }, {} as any, () => undefined);
        expect(r.success).toBe(true);
        expect(calls.some((c) => /UPDATE policy_document SET archived_at/.test(c))).toBe(true);
        expect(calls.some((c) => /DELETE/i.test(c))).toBe(false);
    });
});

describe('client error masking', () => {
    it('passes UserError and validation messages, masks internals', () => {
        expect(clientMessage(new UserError('Forbidden: admin only'))).toBe('Forbidden: admin only');
        expect(clientMessage(new Error('versionId required'))).toBe('versionId required');
        expect(clientMessage(new Error('column "foo" does not exist'))).toMatch(/^Internal error/);
        expect(clientMessage(new Error('connect ECONNREFUSED 10.0.0.1:5432'))).toMatch(/^Internal error/);
    });
    it('handler masks unknown actions and errors', async () => {
        const r1 = JSON.parse(await (handler as any)({ arguments: { action: 'nope.x' }, identity: { sub: 'u' } }, {}, () => undefined));
        expect(r1).toEqual({ ok: false, error: 'Unknown action' });
        const r2 = JSON.parse(await (handler as any)({ arguments: { action: 'library.listDocuments' }, identity: {} }, {}, () => undefined));
        expect(r2.ok).toBe(false);
        expect(r2.error).toMatch(/sign-in required/);
    });
});
