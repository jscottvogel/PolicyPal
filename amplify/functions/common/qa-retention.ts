/**
 * Q&A retention: deletes qa_audit_log rows older than the `qa_retention_days` setting (HR-admin editable,
 * default 90), except rows on legal hold or linked to an unresolved escalation ticket.
 */
export const DEFAULT_QA_RETENTION_DAYS = 90;

export const retentionDays = (v: unknown) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 1 && n <= 3650 ? n : DEFAULT_QA_RETENTION_DAYS;
};

export async function purgeQaLog(sql: any): Promise<{ days: number; deleted: number }> {
    const [s] = await sql`SELECT value FROM review_setting WHERE key = 'qa_retention_days'`;
    const days = retentionDays(s?.value);
    const rows = await sql`
        DELETE FROM qa_audit_log q
        WHERE q.created_at < now() - make_interval(days => ${days}::int)
          AND NOT q.legal_hold
          AND NOT EXISTS (SELECT 1 FROM escalation_ticket t WHERE t.qa_id = q.id AND t.status IN ('open', 'in_progress'))
        RETURNING q.id`;
    return { days, deleted: rows.length };
}
