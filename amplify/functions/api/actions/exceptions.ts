/** R3a policy exceptions workflow + register. */
import { getSql, withTx } from '../../common/db';
import { appendAudit } from '../../common/audit';
import { notify } from '../../common/hr/hr';
import {
    validateExceptionRequest, approverFacts, rolesFor, resolveStatus, effectiveStatus, notifyApprovers, type ApprovalRole,
} from '../../common/governance/exceptions';
import { isActor } from '../../common/governance/implementation';
import { requireAdmin, tenantOf, isHrAdmin, UserError, type ActionContext, type ActionHandler } from '../types';

const sql = () => getSql() as any;
const who = (ctx: ActionContext) => ({ userId: ctx.userId, email: ctx.email ?? null });
const today = () => new Date().toISOString().slice(0, 10);

const COLS = `e.id, e.document_id AS "documentId", d.title AS "documentTitle", e.clause_id AS "clauseId", cl.eid AS "clauseEid",
    e.requester_id AS "requesterId", e.requester_email AS "requesterEmail", e.scope, e.team, e.justification,
    e.compensating_controls AS "compensatingControls", e.risk_rating AS "riskRating", e.expires_at AS "expiresAt", e.status,
    e.required_roles AS "requiredRoles", e.decided_at AS "decidedAt", e.decided_by AS "decidedBy", e.decision_note AS "decisionNote",
    e.created_at AS "createdAt",
    coalesce((SELECT json_agg(json_build_object('role', a.role, 'approverId', a.approver_id, 'approverEmail', a.approver_email,
              'decision', a.decision, 'comment', a.comment, 'decidedAt', a.decided_at) ORDER BY a.decided_at)
              FROM policy_exception_approval a WHERE a.exception_id = e.id), '[]') AS approvals`;
const FROM = `FROM policy_exception e JOIN policy_document d ON d.id = e.document_id LEFT JOIN clause cl ON cl.id = e.clause_id`;
const withEffective = (r: any) => ({ ...r, status: effectiveStatus(r.status, r.expiresAt) });

async function loadException(db: any, ctx: ActionContext, id: unknown) {
    if (!id) throw new UserError('id is required');
    const [r] = await db.query(`SELECT ${COLS} ${FROM} WHERE e.id = $1 AND e.tenant_id = $2`, [id, tenantOf(ctx)]);
    if (!r) throw new UserError('Exception not found');
    return r;
}

export const actions: Record<string, ActionHandler> = {
    /** Any employee may request an exception for themselves (team scope: their own department, unless HR/admin). */
    'exceptions.request': async (p, ctx) => {
        const db = sql();
        const t = tenantOf(ctx);
        const v = validateExceptionRequest(p, today());
        const [doc] = await db`SELECT id, title, archived_at FROM policy_document WHERE id = ${v.documentId} AND tenant_id = ${t}`;
        if (!doc || doc.archived_at) throw new UserError('Policy not found');
        if (v.clauseId) {
            const [c] = await db`SELECT 1 FROM clause WHERE id = ${v.clauseId} AND document_id = ${v.documentId}`;
            if (!c) throw new UserError('Clause does not belong to this policy');
        }
        let team = v.team;
        if (v.scope === 'team') {
            const [prof] = await db`SELECT department FROM employee_profile WHERE user_id = ${ctx.userId} AND tenant_id = ${t}`;
            if (!team) team = prof?.department ?? null;
            if (!team) throw new UserError('team is required for a team exception');
            if (!isHrAdmin(ctx) && String(prof?.department ?? '').toLowerCase() !== team.toLowerCase())
                throw new UserError('Forbidden: you can only request team exceptions for your own department');
        }
        const [row] = await db`
            INSERT INTO policy_exception (tenant_id, document_id, clause_id, requester_id, requester_email, scope, team, justification,
                                          compensating_controls, risk_rating, expires_at, required_roles)
            VALUES (${t}, ${v.documentId}, ${v.clauseId}, ${ctx.userId}, ${ctx.email ?? null}, ${v.scope}, ${team}, ${v.justification},
                    ${v.compensating}, ${v.risk}, ${v.expiresAt}::date, ${v.requiredRoles}::text[])
            RETURNING id`;
        await appendAudit(db, { tenantId: t, actor: ctx.userId, action: 'exception.requested', entityType: 'policy_exception', entityId: row.id,
            data: { documentId: v.documentId, clauseId: v.clauseId, scope: v.scope, team, risk: v.risk, expiresAt: v.expiresAt } });
        const facts = await approverFacts(db, t, v.documentId, false);
        await notifyApprovers(db, t, { id: row.id, title: doc.title }, facts);
        return { id: row.id, status: 'requested', requiredRoles: v.requiredRoles };
    },

    'exceptions.mine': async (_p, ctx) => {
        const rows = await sql().query(`SELECT ${COLS} ${FROM} WHERE e.tenant_id = $1 AND e.requester_id = $2 ORDER BY e.created_at DESC LIMIT 200`,
            [tenantOf(ctx), ctx.userId]);
        return rows.map(withEffective);
    },

    /** Requester, an eligible approver, or an admin. */
    'exceptions.get': async (p, ctx) => {
        const db = sql();
        const r = await loadException(db, ctx, p?.id);
        const facts = await approverFacts(db, tenantOf(ctx), r.documentId, ctx.isAdmin);
        const roles = rolesFor(who(ctx), r.requesterId, facts);
        if (!ctx.isAdmin && r.requesterId !== ctx.userId && !roles.length) throw new UserError('Forbidden: not a participant in this exception');
        const done = new Set((r.approvals ?? []).map((a: any) => a.role));
        const decidedByMe = (r.approvals ?? []).some((a: any) => isActor(a.approverId, who(ctx)));
        return { ...withEffective(r), myRoles: r.status === 'requested' && !decidedByMe ? roles.filter((x) => r.requiredRoles.includes(x) && !done.has(x)) : [] };
    },

    /** Open requests I can decide. */
    'exceptions.queue': async (_p, ctx) => {
        const db = sql();
        const t = tenantOf(ctx);
        const rows = await db.query(`SELECT ${COLS}, d.owner_id, d.backup_owner_id, d.areas ${FROM}
            WHERE e.tenant_id = $1 AND e.status = 'requested' ORDER BY e.created_at LIMIT 500`, [t]);
        const reviewers = await db`SELECT area_key, user_id, email FROM area_reviewer WHERE tenant_id = ${t} AND scope = 'area'`;
        const out = [];
        for (const r of rows) {
            const areas: string[] = r.areas ?? [];
            const facts = { ownerIds: [r.owner_id, r.backup_owner_id], areaReviewers: reviewers.filter((x: any) => areas.includes(x.area_key)), isAdmin: ctx.isAdmin };
            const done = new Set((r.approvals ?? []).map((a: any) => a.role));
            if ((r.approvals ?? []).some((a: any) => isActor(a.approverId, who(ctx)))) continue;
            const myRoles = rolesFor(who(ctx), r.requesterId, facts).filter((x) => r.requiredRoles.includes(x) && !done.has(x));
            const { owner_id, backup_owner_id, areas: _a, ...rest } = r;
            if (myRoles.length) out.push({ ...rest, myRoles });
        }
        return out;
    },

    /** Approve / reject in one of my eligible roles. Requester and already-decided approvers are excluded (SoD). */
    'exceptions.decide': async (p, ctx) => {
        const db = sql();
        const t = tenantOf(ctx);
        const decision = p?.decision === 'approve' ? 'approve' : p?.decision === 'reject' ? 'reject' : null;
        if (!decision) throw new UserError('decision must be approve or reject');
        const comment = String(p?.comment ?? '').trim().slice(0, 4000) || null;
        if (decision === 'reject' && !comment) throw new UserError('A comment is required to reject');
        const r = await loadException(db, ctx, p?.id);
        if (r.status !== 'requested') throw new UserError(`Exception is ${r.status}`);
        const facts = await approverFacts(db, t, r.documentId, ctx.isAdmin);
        const done = new Set((r.approvals ?? []).map((a: any) => a.role));
        if ((r.approvals ?? []).some((a: any) => isActor(a.approverId, who(ctx))))
            throw new UserError('Forbidden: separation of duties - you already decided this exception in another role');
        const eligible = rolesFor(who(ctx), r.requesterId, facts).filter((x) => r.requiredRoles.includes(x) && !done.has(x));
        const role = (p?.role && eligible.includes(p.role) ? p.role : eligible[0]) as ApprovalRole | undefined;
        if (!role) throw new UserError(isActor(r.requesterId, who(ctx))
            ? 'Forbidden: separation of duties - you cannot decide your own exception'
            : 'Forbidden: you are not an approver for this exception');
        const status = await withTx(db, async (tx: any) => {
            await tx`INSERT INTO policy_exception_approval (tenant_id, exception_id, role, approver_id, approver_email, decision, comment)
                     VALUES (${t}, ${r.id}, ${role}, ${ctx.userId}, ${ctx.email ?? null}, ${decision}, ${comment})`;
            const approvals = await tx`SELECT role, decision FROM policy_exception_approval WHERE exception_id = ${r.id}`;
            const next = resolveStatus(r.requiredRoles, approvals);
            if (next !== 'requested') {
                await tx`UPDATE policy_exception SET status = ${next}, decided_at = now(), decided_by = ${ctx.email ?? ctx.userId},
                         decision_note = ${comment}, updated_at = now() WHERE id = ${r.id} AND status = 'requested'`;
            }
            return next;
        });
        await appendAudit(db, { tenantId: t, actor: ctx.userId, action: `exception.${decision}`, entityType: 'policy_exception', entityId: r.id,
            data: { role, status, comment } });
        if (status !== 'requested') {
            await notify(db, { tenantId: t, userId: r.requesterId, kind: 'exception_decided', title: `Your exception for ${r.documentTitle} was ${status}`,
                link: `#exceptions?id=${r.id}`, dedupeKey: `exdec:${r.id}` });
        }
        return { id: r.id, role, status };
    },

    /** Requester withdraws an open request. */
    'exceptions.cancel': async (p, ctx) => {
        const db = sql();
        const r = await loadException(db, ctx, p?.id);
        if (r.requesterId !== ctx.userId) throw new UserError('Forbidden: only the requester can cancel');
        if (r.status !== 'requested') throw new UserError(`Exception is ${r.status}`);
        await db`UPDATE policy_exception SET status = 'cancelled', updated_at = now() WHERE id = ${r.id} AND tenant_id = ${tenantOf(ctx)}`;
        await appendAudit(db, { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'exception.cancelled', entityType: 'policy_exception', entityId: r.id });
        return { id: r.id, status: 'cancelled' };
    },

    /** Admin or a policy owner revokes an approved exception early (reason required). */
    'exceptions.revoke': async (p, ctx) => {
        const db = sql();
        const t = tenantOf(ctx);
        const r = await loadException(db, ctx, p?.id);
        const facts = await approverFacts(db, t, r.documentId, false);
        if (!ctx.isAdmin && !facts.ownerIds.some((o) => isActor(o, who(ctx)))) throw new UserError('Forbidden: admins or the policy owner only');
        if (r.status !== 'approved') throw new UserError(`Exception is ${r.status}`);
        const reason = String(p?.reason ?? '').trim();
        if (!reason) throw new UserError('reason is required');
        await db`UPDATE policy_exception SET status = 'revoked', decided_at = now(), decided_by = ${ctx.email ?? ctx.userId}, decision_note = ${reason},
                 updated_at = now() WHERE id = ${r.id} AND tenant_id = ${t}`;
        await appendAudit(db, { tenantId: t, actor: ctx.userId, action: 'exception.revoked', entityType: 'policy_exception', entityId: r.id, data: { reason } });
        await notify(db, { tenantId: t, userId: r.requesterId, kind: 'exception_revoked', title: `Your exception for ${r.documentTitle} was revoked`,
            body: reason, link: `#exceptions?id=${r.id}`, dedupeKey: `exrev:${r.id}` });
        return { id: r.id, status: 'revoked' };
    },

    /** Admin register: all exceptions, filterable; `expiringDays` narrows to approved ones expiring soon. */
    'exceptions.register': async (p, ctx) => {
        requireAdmin(ctx);
        const status = String(p?.status ?? '').trim() || null;
        const expiringDays = p?.expiringDays ? Math.min(Math.max(Number(p.expiringDays) || 0, 1), 365) : null;
        const rows = await sql().query(`SELECT ${COLS} ${FROM}
            WHERE e.tenant_id = $1 AND ($2::text IS NULL OR e.status = $2 OR ($2 = 'expired' AND e.status = 'approved' AND e.expires_at < current_date))
              AND ($3::text IS NULL OR e.document_id = $3::uuid)
              AND ($4::int IS NULL OR (e.status = 'approved' AND e.expires_at BETWEEN current_date AND current_date + $4::int))
            ORDER BY e.expires_at, e.created_at DESC LIMIT 1000`, [tenantOf(ctx), status, p?.documentId || null, expiringDays]);
        return rows.map(withEffective);
    },
};
