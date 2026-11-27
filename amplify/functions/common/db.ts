import { neon, type NeonQueryFunction } from '@neondatabase/serverless';

/**
 * Neon Postgres client for Lambda.
 *
 * Uses the @neondatabase/serverless HTTP driver: one-shot queries over HTTPS,
 * no TCP pool to manage across Lambda freezes, no VPC/NAT required.
 * DATABASE_URL is the pooled (-pooler) connection string from `neon env pull`.
 */
let client: NeonQueryFunction<false, false> | undefined;

export const getSql = (): NeonQueryFunction<false, false> => {
    if (!client) {
        const url = process.env.DATABASE_URL;
        if (!url) throw new Error('DATABASE_URL is not set');
        client = neon(url);
    }
    return client;
};

export interface QaAuditEntry {
    question: string;
    answer: string;
    citations: unknown[];
    modelId: string;
    userId?: string | null;
}

/** Records a question/answer pair for auditability. Returns the new row id. */
export const logQa = async (entry: QaAuditEntry): Promise<string> => {
    const sql = getSql();
    const rows = await sql`
        INSERT INTO qa_audit_log (question, answer, citations, model_id, user_id)
        VALUES (${entry.question}, ${entry.answer}, ${JSON.stringify(entry.citations)}::jsonb,
                ${entry.modelId}, ${entry.userId ?? null})
        RETURNING id`;
    return rows[0].id as string;
};
