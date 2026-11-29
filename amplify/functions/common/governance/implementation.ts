/**
 * R3a: control implementation, evidence and control testing.
 *
 * Integrity rules (enforced here and, where possible, by DB constraints in 016):
 *  - `tested` is never set by hand: a passing control_test sets it; a failing/partial one demotes it to `implemented`.
 *  - `not_applicable` needs a written justification (>= 10 chars).
 *  - Separation of duties: the tester can't be the implementation owner.
 *  - Evidence files live under `tenants/<tenant>/evidence/...` (DB CHECK) and are uploaded via short-lived presigned PUTs
 *    issued only to admins / the implementation owner.
 */
import { UserError } from '../../api/types';

export const IMPL_STATUSES = ['not_started', 'designed', 'implemented', 'tested', 'not_applicable'] as const;
export type ImplStatus = (typeof IMPL_STATUSES)[number];
export const TEST_RESULTS = ['pass', 'fail', 'partial'] as const;
export type TestResult = (typeof TEST_RESULTS)[number];

export const MAX_EVIDENCE_BYTES = 25 * 1024 * 1024;
export const DEFAULT_TEST_INTERVAL_DAYS = 365;
export const UPLOAD_URL_TTL = 900;
export const DOWNLOAD_URL_TTL = 300;
export const ALLOWED_CONTENT_TYPES = [
    'application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'text/plain', 'text/csv', 'application/json',
    'application/zip', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
];

export interface Who { userId: string; email?: string | null }
const norm = (s?: string | null) => String(s ?? '').trim().toLowerCase();
/** Does `id` (user id or email) identify this actor? */
export const isActor = (id: string | null | undefined, who: Who) =>
    !!norm(id) && (norm(id) === norm(who.userId) || (!!norm(who.email) && norm(id) === norm(who.email)));

/** Validate a manual status/owner update. Returns the normalized patch. */
export function validateImplementationUpdate(p: { status?: unknown; justification?: unknown; ownerId?: unknown; notes?: unknown }, current: ImplStatus | null) {
    const status = (p.status ?? current ?? 'not_started') as ImplStatus;
    if (!IMPL_STATUSES.includes(status)) throw new UserError(`status must be one of ${IMPL_STATUSES.join(', ')}`);
    if (status === 'tested' && current !== 'tested') throw new UserError('Status "tested" is set by recording a passing control test, not by hand');
    const justification = String(p.justification ?? '').trim() || null;
    if (status === 'not_applicable' && (justification?.length ?? 0) < 10)
        throw new UserError('A justification (at least 10 characters) is required to mark a control not applicable');
    const ownerId = p.ownerId === undefined ? undefined : (String(p.ownerId ?? '').trim().slice(0, 200) || null);
    const notes = p.notes === undefined ? undefined : (String(p.notes ?? '').trim().slice(0, 4000) || null);
    return { status, justification, ownerId, notes };
}

/** SoD: the tester must not be the implementation owner. */
export function assertTesterSoD(ownerId: string | null | undefined, tester: Who) {
    if (isActor(ownerId, tester)) throw new UserError('Forbidden: separation of duties - the control owner cannot test their own control');
}

/** Status after recording a test. Tests can only be recorded against implemented (or tested) controls. */
export function statusAfterTest(current: ImplStatus, result: TestResult): ImplStatus {
    if (current !== 'implemented' && current !== 'tested')
        throw new UserError('Only implemented controls can be tested (set the status to "implemented" first)');
    return result === 'pass' ? 'tested' : 'implemented';
}

export const addDays = (d: Date | string, days: number) => {
    const t = new Date(typeof d === 'string' ? `${d.slice(0, 10)}T00:00:00Z` : d.getTime());
    t.setUTCDate(t.getUTCDate() + days);
    return t.toISOString().slice(0, 10);
};

/** next_due: explicit (must be after the test date) or tested_at + 365 days. */
export function nextDueFor(testedAt: Date, explicit?: unknown): string {
    const today = testedAt.toISOString().slice(0, 10);
    if (explicit) {
        const s = String(explicit).slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw new UserError('nextDue must be YYYY-MM-DD');
        if (s <= today) throw new UserError('nextDue must be in the future');
        return s;
    }
    return addDays(testedAt, DEFAULT_TEST_INTERVAL_DAYS);
}

/** "Operating effectively" = status tested, latest test passed, and the retest isn't overdue. */
export function operatingEffectively(status: string | null | undefined, lastTest: { result?: string | null; next_due?: any } | null | undefined, today = new Date().toISOString().slice(0, 10)) {
    if (status !== 'tested' || lastTest?.result !== 'pass') return false;
    const due = lastTest.next_due ? (lastTest.next_due instanceof Date ? lastTest.next_due.toISOString() : String(lastTest.next_due)).slice(0, 10) : null;
    return !due || due >= today;
}

export const safeFileName = (name: unknown) => {
    const base = String(name ?? '').split(/[\\/]/).pop() ?? '';
    const cleaned = base.normalize('NFKD').replace(/[^\w.\- ]+/g, '').replace(/\s+/g, '_').replace(/^\.+/, '').slice(-120);
    return cleaned || 'evidence';
};

/** Tenant-prefixed key; the DB CHECK (evidence_target_chk) rejects anything outside `tenants/<tenant>/`. */
export function evidenceKey(tenantId: string, controlId: string, evidenceId: string, fileName: unknown) {
    if (!/^[A-Za-z0-9_-]+$/.test(tenantId)) throw new UserError('invalid tenant');
    return `tenants/${tenantId}/evidence/${controlId}/${evidenceId}/${safeFileName(fileName)}`;
}

export function validateLink(uri: unknown): string {
    const s = String(uri ?? '').trim();
    let u: URL;
    try { u = new URL(s); } catch { throw new UserError('A valid http(s) URL is required'); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new UserError('Only http(s) links are allowed');
    return u.toString().slice(0, 2000);
}

export function validateUpload(p: { fileName?: unknown; contentType?: unknown; size?: unknown }) {
    const size = Number(p.size);
    if (!Number.isFinite(size) || size <= 0) throw new UserError('size is required');
    if (size > MAX_EVIDENCE_BYTES) throw new UserError(`Evidence files are limited to ${MAX_EVIDENCE_BYTES / 1024 / 1024} MB`);
    const contentType = String(p.contentType ?? '').toLowerCase().split(';')[0].trim();
    if (!ALLOWED_CONTENT_TYPES.includes(contentType)) throw new UserError(`Unsupported file type ${contentType || '(none)'}`);
    return { size, contentType, fileName: safeFileName(p.fileName) };
}

export const optDate = (v: unknown, name: string): string | null => {
    if (v == null || v === '') return null;
    const s = String(v).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw new UserError(`${name} must be YYYY-MM-DD`);
    return s;
};

/** Implementation rollup used by the scorecard (kept separate from the policy-coverage score). */
export function implementationRollup(rows: { status: string; effective?: boolean }[]) {
    const tracked = rows.filter((r) => r.status !== 'not_applicable');
    const implemented = tracked.filter((r) => r.status === 'implemented' || r.status === 'tested').length;
    const effective = tracked.filter((r) => r.effective).length;
    const pct = (n: number) => (tracked.length ? Math.round((n / tracked.length) * 1000) / 10 : null);
    return {
        tracked: tracked.length, notApplicable: rows.length - tracked.length, implemented, operatingEffectively: effective,
        implementedPercent: pct(implemented), effectivePercent: pct(effective),
    };
}
