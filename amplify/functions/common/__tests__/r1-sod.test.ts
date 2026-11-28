import { describe, it, expect } from 'vitest';
import {
    assertSeparationOfDuties, assertEffectiveDate, assertTransition, canSubmit, transition,
} from '../lifecycle/workflow';
import { canDecideOverride, consumeOverride, decideOverride } from '../lifecycle/overrides';

/** Minimal fake neon tag: routes by SQL text; records every statement. */
function fakeSql(route: (q: string, vals: unknown[]) => any[] | undefined) {
    const log: string[] = [];
    const sql: any = (strings: TemplateStringsArray, ...vals: unknown[]) => {
        const q = strings.join('?').replace(/\s+/g, ' ');
        log.push(q);
        return Promise.resolve(route(q, vals) ?? []);
    };
    sql.log = log;
    return sql;
}

const author = { userId: 'u-author', email: 'author@x.com', isAdmin: true };
const other = { userId: 'u-other', email: 'other@x.com', isAdmin: true };
const version = { id: 'v1', document_id: 'd1', status: 'review', created_by: 'author@x.com', submitted_by: 'u-sub', owner_id: 'u-owner', approval_hash: null };

describe('separation of duties (pure)', () => {
    it('blocks the author and the submitter, case-insensitively by id or email', () => {
        expect(() => assertSeparationOfDuties(version, author)).toThrow(/author/);
        expect(() => assertSeparationOfDuties(version, { userId: 'U-SUB', isAdmin: true })).toThrow(/submitter/);
        expect(assertSeparationOfDuties(version, other)).toEqual({ selfApproval: false });
    });
    it('allow_self_approval lets it through but flags it', () => {
        expect(assertSeparationOfDuties(version, author, true)).toEqual({ selfApproval: true });
        expect(assertSeparationOfDuties(version, other, true)).toEqual({ selfApproval: false });
    });
    it('submit is limited to admin, owner or draft author', () => {
        expect(canSubmit(version, { userId: 'u-owner', isAdmin: false })).toBe(true);
        expect(canSubmit(version, { userId: 'x', email: 'AUTHOR@x.com', isAdmin: false })).toBe(true);
        expect(canSubmit(version, { userId: 'stranger', isAdmin: false })).toBe(false);
        expect(canSubmit(version, { userId: 'stranger', isAdmin: true })).toBe(true);
    });
    it('approve/publish/retire are admin-only; submit/reject are role-gated later', () => {
        expect(() => assertTransition('approve', 'review', { isAdmin: false })).toThrow(/requires admin/);
        expect(() => assertTransition('publish', 'approved', { isAdmin: false })).toThrow(/requires admin/);
        expect(assertTransition('reject', 'review', { isAdmin: false })).toBe('draft');
        expect(assertTransition('submit', 'draft', { isAdmin: false })).toBe('review');
        expect(() => assertTransition('publish', 'review', { isAdmin: true })).toThrow(/Invalid transition/);
    });
    it('effective dates may not be backdated without an override', () => {
        expect(() => assertEffectiveDate('2026-01-01', '2026-02-01')).toThrow(/backdat/);
        expect(() => assertEffectiveDate('2026-01-01', '2026-02-01', true)).not.toThrow();
        expect(() => assertEffectiveDate('2026-03-01', '2026-02-01')).not.toThrow();
        expect(() => assertEffectiveDate('01/03/2026', '2026-02-01')).toThrow(/YYYY-MM-DD/);
    });
});

describe('workflow.transition enforcement (fake DB)', () => {
    const route = (activeRequest: boolean) => (q: string) => {
        if (q.includes('FROM policy_version pv JOIN policy_document d')) return [{ ...version }];
        if (q.includes('FROM review_setting')) return [];
        if (q.includes('FROM review_request WHERE version_id')) return activeRequest ? [{ id: 'rr1', current_stage: 0, chain: [{ name: 'Legal' }] }] : [];
        return [];
    };
    it('the author cannot approve their own version and nothing is written', async () => {
        const sql = fakeSql(route(false));
        await expect(transition(sql, 'approve', { versionId: 'v1' }, author)).rejects.toThrow(/separation of duties/);
        expect(sql.log.some((q: string) => q.startsWith('UPDATE'))).toBe(false);
    });
    it('a single admin cannot approve over an open review (needs second-admin override)', async () => {
        const sql = fakeSql(route(true));
        await expect(transition(sql, 'approve', { versionId: 'v1' }, other)).rejects.toThrow(/second admin/);
        await expect(transition(sql, 'approve', { versionId: 'v1', override: 'urgent' }, other)).rejects.toThrow(/second admin/);
        expect(sql.log.some((q: string) => q.startsWith('UPDATE'))).toBe(false);
    });
    it('non-reviewers cannot reject', async () => {
        const sql = fakeSql((q) => {
            if (q.includes('FROM review_task')) return [{ assignees: ['legal@x.com'] }];
            return route(true)(q);
        });
        await expect(transition(sql, 'reject', { versionId: 'v1' }, { userId: 'nobody', isAdmin: false })).rejects.toThrow(/Forbidden/);
    });
    it('non-owner non-author cannot submit', async () => {
        const sql = fakeSql((q) => (q.includes('FROM policy_version pv JOIN policy_document d') ? [{ ...version, status: 'draft' }] : []));
        await expect(transition(sql, 'submit', { versionId: 'v1' }, { userId: 'stranger', isAdmin: false })).rejects.toThrow(/Forbidden/);
    });
});

describe('second-admin overrides', () => {
    it('the requester can never decide their own override', () => {
        expect(canDecideOverride('u-a', { userId: 'u-a', isAdmin: true }).ok).toBe(false);
        expect(canDecideOverride('u-a', { userId: 'u-b', isAdmin: false }).ok).toBe(false);
        expect(canDecideOverride('u-a', { userId: 'u-b', isAdmin: true }).ok).toBe(true);
    });
    it('decideOverride rejects self-decision', async () => {
        const sql = fakeSql((q) => (q.includes('FROM override_request') ? [{ id: 'o1', kind: 'backdate', status: 'pending', requested_by: 'u-a' }] : []));
        await expect(decideOverride(sql, { id: 'o1', decision: 'approve' }, { userId: 'u-a', isAdmin: true })).rejects.toThrow(/second, different admin/);
    });
    it('consumeOverride requires an approved, unconsumed override for the same target', async () => {
        const id = '00000000-0000-4000-8000-000000000001';
        const none = fakeSql(() => []);
        await expect(consumeOverride(none, { kind: 'backdate', versionId: 'v1' }, other)).rejects.toThrow(/second admin/);
        await expect(consumeOverride(none, { ids: [id], kind: 'backdate', versionId: 'v1' }, other)).rejects.toThrow(/no matching/);
        const pending = fakeSql((q) => (q.includes('FROM override_request') ? [{ id, kind: 'backdate', status: 'pending', version_id: 'v1' }] : []));
        await expect(consumeOverride(pending, { ids: [id], kind: 'backdate', versionId: 'v1' }, other)).rejects.toThrow(/pending/);
        const wrong = fakeSql((q) => (q.includes('FROM override_request') ? [{ id, kind: 'backdate', status: 'approved', version_id: 'v2' }] : []));
        await expect(consumeOverride(wrong, { ids: [id], kind: 'backdate', versionId: 'v1' }, other)).rejects.toThrow(/different version/);
    });
    it('consumeOverride marks the matched approved row consumed (via ids[])', async () => {
        const id = '00000000-0000-4000-8000-000000000002';
        const sql = fakeSql((q, vals) => {
            if (q.startsWith('SELECT * FROM override_request')) return [{ id, kind: 'backdate', status: 'approved', version_id: 'v1', reason: 'r', requested_by: 'u-a', decided_by: 'u-b', params: null }];
            if (q.startsWith('UPDATE override_request')) return vals[0] === id ? [{ id }] : [];
            return [];
        });
        const o = await consumeOverride(sql, { ids: [id], kind: 'backdate', versionId: 'v1' }, other);
        expect(o.id).toBe(id);
        expect(o.params).toEqual({});
    });
});
