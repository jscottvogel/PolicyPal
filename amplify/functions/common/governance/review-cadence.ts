/**
 * R3a per-policy review cadence. Source of truth is the policy_review_due view (016):
 * last review = in-force publish date or a 'published'/'reviewed' event on a version that went live.
 */
import { notify } from '../hr/hr';

type Sql = any;
export const DUE_SOON_DAYS = 30;

export type ReviewState = 'ok' | 'due_soon' | 'overdue';
export function reviewState(nextDue: any, today = new Date().toISOString().slice(0, 10), soonDays = DUE_SOON_DAYS): ReviewState {
    if (!nextDue) return 'overdue';
    const due = (nextDue instanceof Date ? nextDue.toISOString() : String(nextDue)).slice(0, 10);
    if (due < today) return 'overdue';
    const soon = new Date(`${today}T00:00:00Z`); soon.setUTCDate(soon.getUTCDate() + soonDays);
    return due <= soon.toISOString().slice(0, 10) ? 'due_soon' : 'ok';
}

export function validateCadence(v: unknown): number | null {
    if (v === null || v === undefined || v === '') return null;
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < 30 || n > 1825) throw new Error('reviewCadenceDays must be between 30 and 1825 (or empty for the default)');
    return n;
}

export const REVIEW_DUE_SQL = `
    SELECT r.document_id AS "documentId", r.title, r.department, r.owner_id AS "ownerId", r.backup_owner_id AS "backupOwnerId",
           r.cadence_days AS "cadenceDays", r.cadence_overridden AS "cadenceOverridden", r.published_version_id AS "publishedVersionId",
           r.version_label AS "versionLabel", r.last_review_at AS "lastReviewAt", r.next_review_due AS "nextReviewDue"
    FROM policy_review_due r WHERE r.tenant_id = $1`;

/** Reminder bucket for a due date: 'd30' (≤30 days), 'd7' (≤7), 'd0' (due today), 'overdue', or null (not yet). */
export function reminderBucket(nextDue: any, today = new Date().toISOString().slice(0, 10)): 'd30' | 'd7' | 'd0' | 'overdue' | null {
    if (!nextDue) return 'overdue';
    const due = (nextDue instanceof Date ? nextDue.toISOString() : String(nextDue)).slice(0, 10);
    const days = Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
    if (days < 0) return 'overdue';
    if (days === 0) return 'd0';
    if (days <= 7) return 'd7';
    if (days <= DUE_SOON_DAYS) return 'd30';
    return null;
}

/** Nightly: notify owner + backup at 30 / 7 / 0 days before due and when overdue (one notification per doc/bucket/due date). */
export async function sweepReviewDue(sql: Sql, today = new Date().toISOString().slice(0, 10)) {
    const rows = await sql`
        SELECT document_id, tenant_id, title, owner_id, backup_owner_id, next_review_due FROM policy_review_due
        WHERE next_review_due IS NULL OR next_review_due <= ${today}::date + ${DUE_SOON_DAYS}`;
    let sent = 0, unowned = 0;
    for (const r of rows) {
        const bucket = reminderBucket(r.next_review_due, today);
        if (!bucket) continue;
        const due = r.next_review_due ? (r.next_review_due instanceof Date ? r.next_review_due.toISOString() : String(r.next_review_due)).slice(0, 10) : 'unknown';
        const targets = [r.owner_id, r.backup_owner_id].filter(Boolean) as string[];
        if (!targets.length) { unowned++; continue; }
        for (const u of new Set(targets)) {
            const id = await notify(sql, { tenantId: r.tenant_id, userId: u, kind: bucket === 'overdue' ? 'review_overdue' : 'review_due',
                title: bucket === 'overdue' ? `Policy review overdue: ${r.title}` : `Policy review due ${due}: ${r.title}`,
                link: `#policies?doc=${r.document_id}`, dedupeKey: `revdue:${r.document_id}:${bucket}:${due}` });
            if (id) sent++;
        }
    }
    return { candidates: rows.length, sent, unowned };
}

export const EVIDENCE_EXPIRY_WARN_DAYS = 30;

/** Nightly: warn collector + control owner about active evidence expiring within 30 days (or already expired). */
export async function sweepEvidenceExpiry(sql: Sql, today = new Date().toISOString().slice(0, 10)) {
    const rows = await sql`
        SELECT e.id, e.tenant_id, e.control_id, e.expires_at, e.collected_by, e.description, ci.owner_id, c.ref
        FROM evidence e
        LEFT JOIN control_implementation ci ON ci.control_id = e.control_id AND ci.tenant_id = e.tenant_id
        LEFT JOIN control c ON c.id = e.control_id
        WHERE e.status = 'active' AND e.expires_at IS NOT NULL AND e.expires_at <= ${today}::date + ${EVIDENCE_EXPIRY_WARN_DAYS}`;
    let sent = 0;
    for (const r of rows) {
        const exp = (r.expires_at instanceof Date ? r.expires_at.toISOString() : String(r.expires_at)).slice(0, 10);
        const expired = exp < today;
        for (const u of new Set([r.collected_by, r.owner_id].filter(Boolean) as string[])) {
            const id = await notify(sql, { tenantId: r.tenant_id, userId: u, kind: 'evidence_expiring',
                title: expired ? `Evidence expired for ${r.ref ?? 'control'}` : `Evidence for ${r.ref ?? 'control'} expires ${exp}`,
                body: r.description ?? null, link: `#compliance?control=${r.control_id}`,
                dedupeKey: `evexp:${r.id}:${expired ? 'expired' : 'soon'}` });
            if (id) sent++;
        }
    }
    return { candidates: rows.length, sent };
}
