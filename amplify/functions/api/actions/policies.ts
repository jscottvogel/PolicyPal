/** R3a: per-policy review cadence/owners + archive history (historical published versions). */
import { getSql } from '../../common/db';
import { appendAudit } from '../../common/audit';
import { REVIEW_DUE_SQL, reviewState, validateCadence } from '../../common/governance/review-cadence';
import { isActor } from '../../common/governance/implementation';
import { requireAdmin, tenantOf, UserError, type ActionContext, type ActionHandler } from '../types';

const sql = () => getSql() as any;
const who = (ctx: ActionContext) => ({ userId: ctx.userId, email: ctx.email ?? null });
const d10 = (v: any) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);
const need = (v: unknown, name: string) => {
    const s = String(v ?? '').trim();
    if (!s) throw new UserError(`${name} is required`);
    return s;
};

/** A version counts as historical/published if it is published, or was retired after having been published. */
const HISTORY_SQL = `
    SELECT pv.id, pv.version_label AS "versionLabel", pv.status, pv.effective_from AS "effectiveFrom", pv.effective_to AS "effectiveTo",
           pv.change_summary AS "changeSummary", pv.approved_by AS "approvedBy", pv.approved_at AS "approvedAt",
           (SELECT min(e.created_at) FROM version_event e WHERE e.policy_version_id = pv.id AND e.event = 'published') AS "publishedAt",
           (SELECT count(*)::int FROM clause_version cv WHERE cv.policy_version_id = pv.id) AS "clauseCount"
    FROM policy_version pv
    WHERE pv.document_id = $1 AND pv.effective_from IS NOT NULL
      AND (pv.status = 'published' OR (pv.status = 'retired'
           AND EXISTS (SELECT 1 FROM version_event e WHERE e.policy_version_id = pv.id AND e.event = 'published')))
    ORDER BY pv.effective_from DESC, pv.created_at DESC`;

async function loadDoc(db: any, ctx: ActionContext, documentId: string) {
    const [doc] = await db`SELECT id, title, owner_id, backup_owner_id, archived_at, tenant_id FROM policy_document
                           WHERE id = ${documentId} AND tenant_id = ${tenantOf(ctx)}`;
    if (!doc || (doc.archived_at && !ctx.isAdmin)) throw new UserError('Document not found');
    return doc;
}

export const actions: Record<string, ActionHandler> = {
    /** Review schedule. Admins: every published policy; others: policies they own or back up. */
    'policies.reviewStatus': async (p, ctx) => {
        const rows = await sql().query(REVIEW_DUE_SQL + ' ORDER BY r.next_review_due NULLS FIRST, r.title', [tenantOf(ctx)]);
        const today = new Date().toISOString().slice(0, 10);
        return rows
            .filter((r: any) => ctx.isAdmin || isActor(r.ownerId, who(ctx)) || isActor(r.backupOwnerId, who(ctx)))
            .filter((r: any) => !p?.documentId || r.documentId === p.documentId)
            .map((r: any) => ({ ...r, nextReviewDue: d10(r.nextReviewDue), state: reviewState(r.nextReviewDue, today) }));
    },

    'policies.setReviewCadence': async (p, ctx) => {
        requireAdmin(ctx);
        const db = sql();
        const documentId = need(p?.documentId, 'documentId');
        let cadence: number | null;
        try { cadence = validateCadence(p?.reviewCadenceDays); } catch (e: any) { throw new UserError(e.message); }
        const cur = await loadDoc(db, ctx, documentId);
        const ownerId = p?.ownerId === undefined ? cur.owner_id : String(p.ownerId ?? '').trim() || null;
        const backup = p?.backupOwnerId === undefined ? cur.backup_owner_id : String(p.backupOwnerId ?? '').trim() || null;
        if (backup && ownerId && backup.toLowerCase() === ownerId.toLowerCase()) throw new UserError('The backup owner must differ from the owner');
        await db`UPDATE policy_document SET review_cadence_days = ${cadence}, owner_id = ${ownerId}, backup_owner_id = ${backup}
                 WHERE id = ${documentId} AND tenant_id = ${tenantOf(ctx)}`;
        await appendAudit(db, { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'policy.review_cadence_set', entityType: 'policy_document', entityId: documentId,
            data: { reviewCadenceDays: cadence, ownerId, backupOwnerId: backup, previous: { ownerId: cur.owner_id, backupOwnerId: cur.backup_owner_id } } });
        return { documentId, reviewCadenceDays: cadence, ownerId, backupOwnerId: backup };
    },

    /**
     * "Reviewed, no changes needed": owner / backup / admin confirms the in-force published text.
     * Recorded as a 'reviewed' event on the published version (the only kind that resets the clock besides publishing).
     */
    'policies.attestReview': async (p, ctx) => {
        const db = sql();
        const doc = await loadDoc(db, ctx, need(p?.documentId, 'documentId'));
        if (!ctx.isAdmin && !isActor(doc.owner_id, who(ctx)) && !isActor(doc.backup_owner_id, who(ctx)))
            throw new UserError('Forbidden: only the policy owner, backup owner or an admin can attest a review');
        const comment = need(p?.comment, 'comment').slice(0, 2000);
        const [pub] = await db`SELECT id FROM policy_version WHERE document_id = ${doc.id} AND status = 'published'
                               ORDER BY effective_from DESC NULLS LAST, created_at DESC LIMIT 1`;
        if (!pub) throw new UserError('The policy has no published version to review');
        await db`INSERT INTO version_event (policy_version_id, event, actor, comment) VALUES (${pub.id}, 'reviewed', ${ctx.email ?? ctx.userId}, ${comment})`;
        await appendAudit(db, { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'policy.review_attested', entityType: 'version', entityId: pub.id,
            data: { documentId: doc.id, comment } });
        return { documentId: doc.id, versionId: pub.id };
    },

    /**
     * Owner departure: bulk-reassign every policy owned (or backed up) by `fromUser` to `toUser`.
     * Matches owner/backup by id or email (case-insensitive). Backup collapses to null if it would equal the new owner.
     */
    'policies.reassignOwners': async (p, ctx) => {
        requireAdmin(ctx);
        const db = sql();
        const from = need(p?.fromUser, 'fromUser');
        const to = need(p?.toUser, 'toUser');
        if (from.toLowerCase() === to.toLowerCase()) throw new UserError('fromUser and toUser must differ');
        const t = tenantOf(ctx);
        const owners = await db`UPDATE policy_document SET owner_id = ${to},
                                   backup_owner_id = CASE WHEN lower(backup_owner_id) = lower(${to}) THEN NULL ELSE backup_owner_id END
                                WHERE tenant_id = ${t} AND lower(owner_id) = lower(${from}) RETURNING id`;
        const backups = await db`UPDATE policy_document SET backup_owner_id = CASE WHEN lower(owner_id) = lower(${to}) THEN NULL ELSE ${to} END
                                 WHERE tenant_id = ${t} AND lower(backup_owner_id) = lower(${from}) RETURNING id`;
        await appendAudit(db, { tenantId: t, actor: ctx.userId, action: 'policy.owners_reassigned', entityType: 'policy_document', entityId: null as any,
            data: { fromUser: from, toUser: to, ownerDocs: owners.map((r: any) => r.id), backupDocs: backups.map((r: any) => r.id) } });
        return { owners: owners.length, backups: backups.length };
    },

    /** Archive view: every version that was ever in force, with effective windows. Published content => any signed-in user. */
    'library.history': async (p, ctx) => {
        const db = sql();
        const doc = await loadDoc(db, ctx, need(p?.documentId, 'documentId'));
        const rows = await db.query(HISTORY_SQL, [doc.id]);
        return {
            document: { id: doc.id, title: doc.title, archivedAt: doc.archived_at ?? null },
            // Superseded versions stay 'published' (with effective_to) and are readable by all; retired text is admin-only (access.ts).
            versions: rows.map((r: any) => ({ ...r, effectiveFrom: d10(r.effectiveFrom), effectiveTo: d10(r.effectiveTo),
                viewable: r.status === 'published' || ctx.isAdmin })),
        };
    },

    /** The version in force on a date ("what did the policy say on 2025-03-01?"), plus the current one for a redline. */
    'library.versionAsOf': async (p, ctx) => {
        const db = sql();
        const doc = await loadDoc(db, ctx, need(p?.documentId, 'documentId'));
        const date = String(p?.date ?? '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new UserError('date must be YYYY-MM-DD');
        const rows = await db.query(HISTORY_SQL, [doc.id]);
        const inForce = rows.find((r: any) => d10(r.effectiveFrom)! <= date && (!r.effectiveTo || d10(r.effectiveTo)! > date)) ?? null;
        const today = new Date().toISOString().slice(0, 10);
        const current = rows.find((r: any) => r.status === 'published' && d10(r.effectiveFrom)! <= today && (!r.effectiveTo || d10(r.effectiveTo)! > today))
            ?? rows.find((r: any) => r.status === 'published') ?? null;
        const pick = (r: any) => r && { id: r.id, versionLabel: r.versionLabel, status: r.status, effectiveFrom: d10(r.effectiveFrom), effectiveTo: d10(r.effectiveTo) };
        return { date, version: pick(inForce), current: pick(current) };
    },
};
