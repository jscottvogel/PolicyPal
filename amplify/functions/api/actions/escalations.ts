import { isHrAdmin, tenantOf, UserError, type ActionContext, type ActionHandler } from '../types';
import { getSql } from '../../common/db';
import { createTicket } from '../../common/escalation';
import { appendAudit } from '../../common/audit';
import { pseudonym } from '../../common/hr/hr';

const STATUSES = ['open', 'in_progress', 'resolved', 'dismissed'];
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];

/** HR/Admin privilege comes from Cognito groups only (Admins or HRAdmins); DB profile roles never grant privilege. */
export async function isPrivileged(ctx: ActionContext): Promise<boolean> {
    return isHrAdmin(ctx);
}

const requirePrivileged = async (ctx: ActionContext) => {
    if (!(await isPrivileged(ctx))) throw new UserError('Forbidden: HR/Admin only');
};

/**
 * Privacy (R2): Q&A rows show a pseudonym instead of user_id unless the row is linked to an escalation
 * ticket (the employee asked for / was routed to human help, so HR needs to know who to contact).
 */
export function pseudonymizeQa<T extends { user_id?: string | null; ticket_id?: string | null }>(rows: T[], tenantId: string) {
    return rows.map((r) => {
        const { ticket_id, ...rest } = r as any;
        return ticket_id ? { ...rest, ticket_id, identified: true } : { ...rest, user_id: pseudonym(r.user_id, tenantId), identified: false };
    });
}

export const actions: Record<string, ActionHandler> = {
    /** HR/Admin: all tickets; others: own tickets. */
    'escalations.list': async (payload, ctx) => {
        const sql = getSql();
        const status = payload?.status && STATUSES.includes(payload.status) ? payload.status : null;
        const priv = await isPrivileged(ctx);
        return sql`
            SELECT t.*, CASE WHEN ${priv} THEN q.answer END AS qa_answer, CASE WHEN ${priv} THEN q.confidence END AS qa_confidence
            FROM escalation_ticket t LEFT JOIN qa_audit_log q ON q.id = t.qa_id
            WHERE t.tenant_id = ${tenantOf(ctx)}
              AND (${status}::ticket_status IS NULL OR t.status = ${status}::ticket_status)
              AND (${priv} OR t.user_id = ${ctx.userId})
            ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
                     t.sla_due_at NULLS LAST, t.created_at DESC
            LIMIT 500`;
    },

    /** Employee: my tickets with status + SLA (no internal fields). */
    'escalations.mine': async (_p, ctx) => getSql()`
        SELECT id, question, reason, category, priority, status, sla_due_at, created_at, resolved_at, resolution
        FROM escalation_ticket WHERE tenant_id = ${tenantOf(ctx)} AND user_id = ${ctx.userId}
        ORDER BY created_at DESC LIMIT 200`,

    'escalations.get': async (payload, ctx) => {
        if (!payload?.id) throw new UserError('id is required');
        const sql = getSql();
        const rows = await sql`
            SELECT t.*, row_to_json(q) AS qa
            FROM escalation_ticket t LEFT JOIN qa_audit_log q ON q.id = t.qa_id
            WHERE t.id = ${payload.id} AND t.tenant_id = ${tenantOf(ctx)}`;
        const t = rows[0];
        if (!t) throw new UserError('Not found');
        if (t.user_id !== ctx.userId) {
            await requirePrivileged(ctx);
            await appendAudit(sql, { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'ticket.read', entityType: 'escalation_ticket', entityId: t.id,
                data: { category: t.category, sensitive: t.sensitive } });
        } else if (!(await isPrivileged(ctx))) {
            // Employees see their own ticket, not internal confidence / verifier data.
            delete t.qa; delete t.confidence; delete t.draft_answer; delete t.assignee;
        }
        return t;
    },

    'escalations.update': async (payload, ctx) => {
        await requirePrivileged(ctx);
        const { id, status, assignee, resolution, priority } = payload ?? {};
        if (!id) throw new UserError('id is required');
        if (status && !STATUSES.includes(status)) throw new UserError(`invalid status: ${status}`);
        if (priority && !PRIORITIES.includes(priority)) throw new UserError(`invalid priority: ${priority}`);
        const sql = getSql();
        const rows = await sql`
            UPDATE escalation_ticket SET
                status      = COALESCE(${status ?? null}::ticket_status, status),
                assignee    = COALESCE(${assignee ?? null}, assignee),
                resolution  = COALESCE(${resolution ?? null}, resolution),
                priority    = COALESCE(${priority ?? null}, priority),
                resolved_at = CASE WHEN ${status ?? null} IN ('resolved','dismissed') THEN now()
                                   WHEN ${status ?? null} IN ('open','in_progress') THEN NULL
                                   ELSE resolved_at END
            WHERE id = ${id} AND tenant_id = ${tenantOf(ctx)} RETURNING *`;
        if (!rows[0]) throw new UserError('Not found');
        await appendAudit(sql, { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'ticket.updated', entityType: 'escalation_ticket', entityId: id,
            data: { status: status ?? null, priority: priority ?? null, assignee: assignee ?? null } });
        if (status && status !== 'open' && rows[0].user_id) {
            await sql`INSERT INTO notification (tenant_id, user_id, kind, title, link)
                      VALUES (${tenantOf(ctx)}, ${rows[0].user_id}, 'ticket', ${`Your HR ticket is now ${String(status).replace('_', ' ')}`}, ${`#tickets?id=${id}`})`;
        }
        return rows[0];
    },

    /** User-initiated "talk to HR". */
    'escalations.create': async (payload, ctx) => {
        const question = String(payload?.question ?? '').trim();
        if (!question) throw new UserError('question is required');
        let qaId: string | null = payload?.qaId ?? null;
        if (qaId) {
            // IDOR guard: only link Q&A records the caller owns.
            const [row] = await getSql()`SELECT user_id FROM qa_audit_log WHERE id::text = ${String(qaId)} AND tenant_id = ${tenantOf(ctx)}`;
            if (!row || row.user_id !== ctx.userId) throw new UserError('Forbidden: qaId does not belong to you');
        }
        const id = await createTicket({
            question,
            reason: payload?.reason || 'user_request',
            qaId,
            userId: ctx.userId,
            draftAnswer: payload?.draftAnswer ?? null,
            tenantId: tenantOf(ctx),
        });
        return { id };
    },

    /**
     * HR Q&A log. user_id is pseudonymized unless the row is linked to a ticket. Every read is
     * recorded in the hash-chained audit_event log.
     */
    'escalations.auditLog': async (payload, ctx) => {
        await requirePrivileged(ctx);
        const limit = Math.min(Math.max(Number(payload?.limit) || 100, 1), 1000);
        const sql = getSql();
        const tenant = tenantOf(ctx);
        const rows = await sql`
            SELECT q.id, q.question, q.answer, q.citations, q.model_id, q.user_id, q.created_at, q.as_of,
                   q.clause_version_ids, q.verification, q.confidence, q.escalated,
                   (SELECT t.id FROM escalation_ticket t WHERE t.qa_id = q.id AND t.tenant_id = ${tenant} LIMIT 1) AS ticket_id
            FROM qa_audit_log q WHERE q.tenant_id = ${tenant} ORDER BY q.created_at DESC LIMIT ${limit}`;
        const out = pseudonymizeQa(rows as any[], tenant);
        await appendAudit(sql, { tenantId: tenant, actor: ctx.userId, action: 'qa_log.read', entityType: 'qa_audit_log', entityId: null,
            data: { limit, rows: out.length, identified: out.filter((r: any) => r.identified).length } });
        return out;
    },
};
