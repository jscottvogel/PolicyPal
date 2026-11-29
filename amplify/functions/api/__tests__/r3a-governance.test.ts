import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls: string[] = [];
const run = (text: string) => { calls.push(text); return Promise.resolve([]); };
const fakeSql: any = (strings: any, ..._v: unknown[]) => run(Array.isArray(strings) ? strings.join('$?') : String(strings));
fakeSql.query = (text: string) => run(text);
fakeSql.unsafe = (s: string) => s;
vi.mock('../../common/db', () => ({ getSql: () => fakeSql, logQa: async () => 'qa', withTx: async (_s: any, f: any) => f(fakeSql) }));
vi.mock('../../common/vector-utils', () => ({ generateEmbedding: async () => [] }));
vi.mock('../../common/llm', () => ({ complete: async () => '', modelId: () => 'test', DEFAULT_MODEL: 'test' }));

const { registry, handler } = await import('../handler');
const { ACTION_CLASS, precheck } = await import('../permissions');
const impl = await import('../../common/governance/implementation');
const ex = await import('../../common/governance/exceptions');
const rc = await import('../../common/governance/review-cadence');
const { presignS3 } = await import('../../common/s3-presign');

const employee = { userId: 'emp-1', email: 'emp@x.com', groups: ['Users'], isAdmin: false } as any;
const hr = { userId: 'hr-1', email: 'hr@x.com', groups: ['HRAdmins'], isAdmin: false, isHrAdmin: true } as any;
const admin = { userId: 'a', email: 'a@x.com', groups: ['Admins'], isAdmin: true, isHrAdmin: true } as any;

describe('registry-wide authz classification', () => {
    it('every registry action is classified, and no stale entries', () => {
        const reg = Object.keys(registry).sort();
        expect(reg.filter((a) => !ACTION_CLASS[a])).toEqual([]);
        expect(Object.keys(ACTION_CLASS).filter((a) => !(a in registry))).toEqual([]);
    });
    it('precheck rejects unknown actions', () => {
        expect(() => precheck('nope.x', admin)).toThrow(/Forbidden/);
        expect(() => precheck('toString', admin)).toThrow(/Forbidden/);
    });
    beforeEach(() => { calls.length = 0; });
    const privileged = Object.entries(ACTION_CLASS).filter(([, c]) => c === 'admin' || c === 'hr-admin').map(([a]) => a);
    it.each(privileged)('employee is rejected for %s before any DB call', async (action) => {
        calls.length = 0;
        const r = JSON.parse(await (handler as any)({ arguments: { action, payload: {} }, identity: { sub: 'emp-1', claims: {} } }, {}, () => undefined));
        expect(JSON.stringify(r)).toMatch(/Forbidden/);
        expect(calls).toEqual([]);
    });
    it('HR admin passes hr-admin precheck but not admin', () => {
        for (const [a, c] of Object.entries(ACTION_CLASS)) {
            if (c === 'hr-admin') expect(precheck(a, hr)).toBe('hr-admin');
            if (c === 'admin') expect(() => precheck(a, hr)).toThrow(/Forbidden/);
            if (c !== 'admin' && c !== 'hr-admin') expect(precheck(a, employee)).toBe(c);
        }
    });
});

describe('implementation rules', () => {
    it('validates status updates', () => {
        expect(() => impl.validateImplementationUpdate({ status: 'tested' }, 'implemented')).toThrow();
        expect(() => impl.validateImplementationUpdate({ status: 'not_applicable', justification: 'short' }, null)).toThrow();
        expect(impl.validateImplementationUpdate({ status: 'not_applicable', justification: 'no cardholder data here' }, null).status).toBe('not_applicable');
        expect(() => impl.validateImplementationUpdate({ status: 'bogus' }, null)).toThrow();
    });
    it('SoD and test transitions', () => {
        expect(() => impl.assertTesterSoD('u1', { userId: 'u1' })).toThrow(/separation/);
        expect(() => impl.assertTesterSoD('u1', { userId: 'u2' })).not.toThrow();
        expect(impl.statusAfterTest('implemented', 'pass')).toBe('tested');
        expect(impl.statusAfterTest('tested', 'fail')).toBe('implemented');
        expect(() => impl.statusAfterTest('designed', 'pass')).toThrow();
    });
    it('operating effectiveness requires tested + pass + not overdue', () => {
        expect(impl.operatingEffectively('tested', { result: 'pass', next_due: '2027-01-01' }, '2026-12-01')).toBe(true);
        expect(impl.operatingEffectively('tested', { result: 'pass', next_due: '2026-11-01' }, '2026-12-01')).toBe(false);
        expect(impl.operatingEffectively('implemented', { result: 'pass', next_due: '2027-01-01' }, '2026-12-01')).toBe(false);
    });
    it('evidence keys, links and uploads', () => {
        const k = impl.evidenceKey('t1', 'c1', 'e1', '../../evil name.pdf');
        expect(k.startsWith('tenants/t1/evidence/')).toBe(true);
        expect(k).not.toContain('..');
        expect(() => impl.validateLink('javascript:alert(1)')).toThrow();
        expect(impl.validateLink('https://x.com/a')).toBe('https://x.com/a');
        expect(() => impl.validateUpload({ fileName: 'a.exe', contentType: 'application/x-msdownload', size: 10 })).toThrow();
        expect(() => impl.validateUpload({ fileName: 'a.pdf', contentType: 'application/pdf', size: 26 * 1024 * 1024 })).toThrow();
        expect(() => impl.validateUpload({ fileName: 'a.pdf', contentType: 'application/pdf', size: 1000 })).not.toThrow();
    });
    it('rollup excludes not_applicable', () => {
        const r: any = impl.implementationRollup([{ status: 'tested', effective: true }, { status: 'implemented' }, { status: 'not_started' }, { status: 'not_applicable' }]);
        expect(r.notApplicable).toBe(1);
        expect(r.tracked).toBe(3);
    });
});

describe('exception rules', () => {
    it('high risk needs owner + area', () => {
        expect(ex.requiredRolesFor('high')).toEqual(['owner', 'area']);
        expect(ex.requiredRolesFor('low')).toEqual(['owner']);
    });
    it('resolveStatus', () => {
        expect(ex.resolveStatus(['owner', 'area'], [{ role: 'owner', decision: 'approve' }])).toBe('requested');
        expect(ex.resolveStatus(['owner', 'area'], [{ role: 'owner', decision: 'approve' }, { role: 'area', decision: 'approve' }])).toBe('approved');
        expect(ex.resolveStatus(['owner'], [{ role: 'owner', decision: 'reject' }])).toBe('rejected');
    });
    it('expiry is effective before the sweep', () => {
        expect(ex.effectiveStatus('approved', '2026-01-01', '2026-02-01')).toBe('expired');
        expect(ex.effectiveStatus('approved', '2027-01-01', '2026-02-01')).toBe('approved');
    });
    it('validates requests', () => {
        const base = { documentId: 'd', scope: 'individual', justification: 'Legacy system cannot support MFA yet', riskRating: 'low', expiresAt: '2026-12-31' };
        expect(() => ex.validateExceptionRequest(base, '2026-11-28')).not.toThrow();
        expect(() => ex.validateExceptionRequest({ ...base, expiresAt: '2028-12-31' }, '2026-11-28')).toThrow();
        expect(() => ex.validateExceptionRequest({ ...base, riskRating: 'high' }, '2026-11-28')).toThrow();
    });
    it('note', () => {
        expect(ex.exceptionNote([])).toBeNull();
        expect(ex.exceptionNote([{ title: 'MFA', scope: 'individual', expires_at: '2026-12-31' }])).toMatch(/exception/i);
    });
});

describe('review cadence', () => {
    it('states and buckets', () => {
        expect(rc.reviewState('2026-11-01', '2026-11-28')).toBe('overdue');
        expect(rc.reviewState('2026-12-10', '2026-11-28')).toBe('due_soon');
        expect(rc.reviewState('2027-06-10', '2026-11-28')).toBe('ok');
        expect(rc.reminderBucket('2026-12-28', '2026-11-28')).toBe('d30');
        expect(rc.reminderBucket('2026-12-05', '2026-11-28')).toBe('d7');
        expect(rc.reminderBucket('2026-11-28', '2026-11-28')).toBe('d0');
        expect(rc.reminderBucket('2026-11-01', '2026-11-28')).toBe('overdue');
        expect(rc.reminderBucket('2027-06-01', '2026-11-28')).toBeNull();
    });
    it('validateCadence', () => {
        expect(rc.validateCadence(null)).toBeNull();
        expect(rc.validateCadence(365)).toBe(365);
        expect(() => rc.validateCadence(5)).toThrow();
        expect(() => rc.validateCadence(5000)).toThrow();
    });
});

describe('presigner', () => {
    it('is deterministic and signed', () => {
        const a = { method: 'PUT' as const, bucket: 'b', key: 'tenants/t/evidence/x.pdf', region: 'us-east-1', expiresSeconds: 900, now: new Date('2026-01-01T00:00:00Z'), creds: { accessKeyId: 'AK', secretAccessKey: 'SK' } };
        const u = presignS3(a);
        expect(u).toBe(presignS3(a));
        expect(u).toContain('X-Amz-Signature=');
        expect(u).toContain('X-Amz-Expires=900');
        expect(u).toContain('tenants/t/evidence/x.pdf');
    });
});
