import { isHrAdmin, UserError, type ActionContext, type ActionHandler } from '../types';
import { getSql } from '../../common/db';
import { createTicket } from '../../common/escalation';

const STATUSES = ['open', 'in_progress', 'resolved', 'dismissed'];

/** HR/Admin privilege comes from Cognito groups only (Admins or HRAdmins); DB profile roles never grant privilege. */
export async function isPrivileged(ctx: ActionContext): Promise<boolean> {
    return isHrAdmin(ctx);
}

const requirePrivileged = async (ctx: ActionContext) => {
    if (!(await isPrivileged(ctx))) throw new UserError('Forbidden: HR/Admin only');
};

export const actions: Record<string, ActionHandler> = {
    /** HR/Admin: all tickets; others: own tickets. */
    'escalations.list': async (payload, ctx) => {
        const sql = getSql();
        const status = payload?.status && STATUSES.includes(payload.status) ? payload.status : null;
        const priv = await isPrivileged(ctx);
        return sql`
            SELECT t.*, q.answer AS qa_answer, q.confidence AS qa_confidence
            FROM escalation_ticket t LEFT JOIN qa_audit_log q ON q.id = t.qa_id
            WHERE (${status}::ticket_status IS NULL OR t.status = ${status}::ticket_status)
              AND (${priv} OR t.user_id = ${ctx.userId})
            ORDER BY t.created_at DESC LIMIT 500`;
    },

    'escalations.get': async (payload, ctx) => {
        if (!payload?.id) throw new Error('id is required');
        const sql = getSql();
        const rows = await sql`
            SELECT t.*, row_to_json(q) AS qa
            FROM escalation_ticket t LEFT JOIN qa_audit_log q ON q.id = t.qa_id
            WHERE t.id = ${payload.id}`;
        const t = rows[0];
        if (!t) throw new Error('Not found');
        if (t.user_id !== ctx.userId) await requirePrivileged(ctx);
        return t;
    },

    'escalations.update': async (payload, ctx) => {
        await requirePrivileged(ctx);
        const { id, status, assignee, resolution } = payload ?? {};
        if (!id) throw new Error('id is required');
        if (status && !STATUSES.includes(status)) throw new Error(`invalid status: ${status}`);
        const sql = getSql();
        const rows = await sql`
            UPDATE escalation_ticket SET
                status      = COALESCE(${status ?? null}::ticket_status, status),
                assignee    = COALESCE(${assignee ?? null}, assignee),
                resolution  = COALESCE(${resolution ?? null}, resolution),
                resolved_at = CASE WHEN ${status ?? null} IN ('resolved','dismissed') THEN now()
                                   WHEN ${status ?? null} IN ('open','in_progress') THEN NULL
                                   ELSE resolved_at END
            WHERE id = ${id} RETURNING *`;
        if (!rows[0]) throw new Error('Not found');
        return rows[0];
    },

    /** User-initiated "talk to HR". */
    'escalations.create': async (payload, ctx) => {
        const question = String(payload?.question ?? '').trim();
        if (!question) throw new UserError('question is required');
        let qaId: string | null = payload?.qaId ?? null;
        if (qaId) {
            // IDOR guard: only link Q&A records the caller owns.
            const [row] = await getSql()`SELECT user_id FROM qa_audit_log WHERE id::text = ${String(qaId)}`;
            if (!row || row.user_id !== ctx.userId) throw new UserError('Forbidden: qaId does not belong to you');
        }
        const id = await createTicket({
            question,
            reason: payload?.reason || 'user_request',
            qaId,
            userId: ctx.userId,
            draftAnswer: payload?.draftAnswer ?? null,
        });
        return { id };
    },

    'escalations.auditLog': async (payload, ctx) => {
        await requirePrivileged(ctx);
        const limit = Math.min(Math.max(Number(payload?.limit) || 100, 1), 1000);
        return getSql()`
            SELECT id, question, answer, citations, model_id, user_id, created_at, as_of,
                   clause_version_ids, verification, confidence, escalated
            FROM qa_audit_log ORDER BY created_at DESC LIMIT ${limit}`;
    },
};
