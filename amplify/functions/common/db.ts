import { neon, neonConfig, Pool, type NeonQueryFunction } from '@neondatabase/serverless';
import ws from 'ws';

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

// ---------------- interactive transactions ----------------
// The HTTP driver runs each query in its own implicit transaction, and sql.transaction([...])
// is non-interactive. Multi-statement transitions (read -> decide -> write) therefore use a
// short-lived WebSocket Pool client from the same package: BEGIN ... COMMIT / ROLLBACK.
let pool: Pool | undefined;
const getPool = () => {
    if (!pool) {
        if (!neonConfig.webSocketConstructor) neonConfig.webSocketConstructor = (globalThis as any).WebSocket ?? ws;
        pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    }
    return pool;
};

/** Convert a tagged template (with nested fragments from this same tag) into ($n) text + params. */
export function compileTemplate(strings: TemplateStringsArray | readonly string[], values: unknown[], params: unknown[] = []): string {
    let text = strings[0];
    values.forEach((v, i) => {
        if (v && typeof v === 'object' && (v as any).__fragment) {
            const f = (v as any).__fragment as { strings: readonly string[]; values: unknown[] };
            text += compileTemplate(f.strings, f.values, params);
        } else {
            params.push(v);
            text += `$${params.length}`;
        }
        text += strings[i + 1];
    });
    return text;
}

export type TxSql = ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<any[]>) & {
    query: (text: string, params?: unknown[]) => Promise<any[]>;
    inTransaction: true;
};

/** Tagged-template sql bound to one pg client (same call shape as the neon HTTP tag). */
export function clientSql(c: { query: (t: string, p?: unknown[]) => Promise<{ rows: any[] }> }): TxSql {
    const tag: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
        const params: unknown[] = [];
        const text = compileTemplate(strings, values, params);
        // Lazy thenable: runs only when awaited, so it can also be nested as a fragment.
        let run: Promise<any[]> | undefined;
        const exec = () => (run ??= c.query(text, params).then((r) => r.rows));
        return {
            __fragment: { strings, values },
            then: (ok: any, ko: any) => exec().then(ok, ko),
            catch: (ko: any) => exec().catch(ko),
            finally: (f: any) => exec().finally(f),
        };
    };
    tag.query = async (text: string, params: unknown[] = []) => (await c.query(text, params)).rows;
    tag.inTransaction = true;
    return tag as TxSql;
}

/**
 * Run `fn` in one database transaction. With the real Neon client this opens a WebSocket
 * Pool connection; with any other sql (unit-test fakes, or an existing TxSql) it simply calls fn(sql).
 */
export async function withTx<T>(sql: any, fn: (tx: any) => Promise<T>): Promise<T> {
    if (!sql || sql.inTransaction || sql !== client || !process.env.DATABASE_URL) return fn(sql);
    const c = await getPool().connect();
    try {
        await c.query('BEGIN');
        const out = await fn(clientSql(c));
        await c.query('COMMIT');
        return out;
    } catch (e) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw e;
    } finally {
        c.release();
    }
}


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
