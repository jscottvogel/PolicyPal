/**
 * Append-only, hash-chained audit trail (audit_event).
 *
 * Each row stores `body` = canonical JSON of the event and
 *   hash = sha256(prev_hash || '\n' || body)
 * where prev_hash is the hash of the tenant's previous row ('GENESIS' for the first).
 * The hash is computed inside the INSERT (pgcrypto) so the chain link is atomic with
 * the read of the previous row; UNIQUE (tenant_id, prev_hash) rejects forks from
 * concurrent writers, and we retry. UPDATE/DELETE are blocked by a trigger (migration 012).
 */
import { createHash } from 'crypto';

type Sql = any;

export const GENESIS = 'GENESIS';
export const DEFAULT_TENANT = 'default';

export interface AuditInput {
    tenantId?: string | null;
    actor: string | null;
    action: string;                 // e.g. version.approved, review.approve, override.approved, mapping.approved, setting.changed
    entityType: string;             // version | review_task | override_request | mapping | setting | profile | ...
    entityId?: string | null;
    data?: unknown;
}

/** Deterministic JSON: object keys sorted recursively, undefined dropped. */
export function canonicalJson(v: unknown): string {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
    if (typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
    if (v instanceof Date) return JSON.stringify(v.toISOString());
    if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',')}]`;
    if (typeof v === 'object') {
        const o = v as Record<string, unknown>;
        return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
    }
    return JSON.stringify(String(v));
}

export const chainHash = (prev: string, body: string) => createHash('sha256').update(`${prev}\n${body}`, 'utf8').digest('hex');

export function auditBody(e: AuditInput, at: string): string {
    return canonicalJson({
        tenantId: e.tenantId || DEFAULT_TENANT, at, actor: e.actor ?? null, action: e.action,
        entityType: e.entityType, entityId: e.entityId ?? null, data: e.data ?? null,
    });
}

/** Append one event. Returns the new hash. */
export async function appendAudit(sql: Sql, e: AuditInput, attempts = 5): Promise<string> {
    const tenant = e.tenantId || DEFAULT_TENANT;
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
        const at = new Date().toISOString();
        const body = auditBody({ ...e, tenantId: tenant }, at);
        const lockKey = `audit_event:${tenant}`;
        const insert = () => sql`
                WITH prev AS (
                    SELECT coalesce((SELECT hash FROM audit_event WHERE tenant_id = ${tenant} ORDER BY seq DESC LIMIT 1), ${GENESIS}) AS h)
                INSERT INTO audit_event (tenant_id, created_at, actor, action, entity_type, entity_id, body, prev_hash, hash)
                SELECT ${tenant}, ${at}::timestamptz, ${e.actor ?? null}, ${e.action}, ${e.entityType}, ${e.entityId ?? null}, ${body},
                       prev.h, encode(digest(prev.h || E'\\n' || ${body}, 'sha256'), 'hex')
                FROM prev
                RETURNING hash`;
        try {
            let rows: any;
            if (sql.inTransaction) {
                // Serialize writers of this tenant's chain for the rest of the transaction.
                await sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
                rows = await insert();
            } else if (typeof sql.transaction === 'function') {
                // Neon HTTP: lock + insert in one non-interactive transaction (READ COMMITTED: the
                // INSERT takes a fresh snapshot after the lock is granted, so it sees the latest head).
                const res = await sql.transaction([sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`, insert()]);
                rows = res[1];
            } else {
                rows = await insert();
            }
            return rows?.[0]?.hash ?? '';
        } catch (err: any) {
            lastErr = err;
            // unique (tenant_id, prev_hash) violation => a concurrent writer won; retry on the new head
            if (sql.inTransaction || !/audit_event_chain_uniq|duplicate key/i.test(String(err?.message ?? err))) throw err;
        }
    }
    throw lastErr;
}

export interface ChainRow { seq: number | string; body: string; prev_hash: string; hash: string }

/** Pure verification of an ordered chain. brokenIndex = first bad row (0-based) or null. */
export function verifyRows(rows: ChainRow[]): { ok: boolean; count: number; brokenIndex: number | null; brokenSeq: number | null; reason?: string } {
    let prev = GENESIS;
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (r.prev_hash !== prev) return { ok: false, count: rows.length, brokenIndex: i, brokenSeq: Number(r.seq), reason: 'prev_hash mismatch' };
        if (chainHash(prev, r.body) !== r.hash) return { ok: false, count: rows.length, brokenIndex: i, brokenSeq: Number(r.seq), reason: 'hash mismatch' };
        prev = r.hash;
    }
    return { ok: true, count: rows.length, brokenIndex: null, brokenSeq: null };
}

export async function verifyChain(sql: Sql, tenantId = DEFAULT_TENANT) {
    const rows = await sql`SELECT seq, body, prev_hash, hash FROM audit_event WHERE tenant_id = ${tenantId} ORDER BY seq`;
    return verifyRows(rows as ChainRow[]);
}

/** version_event row (AKN lifecycle, shown in the UI) + the same event in the audit hash chain. */
export async function recordVersionEvent(
    sql: Sql, e: { versionId: string; event: string; actor: string | null; comment?: string | null; tenantId?: string | null; data?: Record<string, unknown> },
) {
    await sql`INSERT INTO version_event (policy_version_id, event, actor, comment) VALUES (${e.versionId}, ${e.event}, ${e.actor}, ${e.comment ?? null})`;
    await appendAudit(sql, { tenantId: e.tenantId, actor: e.actor, action: `version.${e.event}`, entityType: 'policy_version', entityId: e.versionId,
        data: { comment: e.comment ?? null, ...(e.data ?? {}) } });
}

export async function listAudit(sql: Sql, tenantId: string, p: { entityType?: string; entityId?: string; limit?: number } = {}) {
    const limit = Math.min(Math.max(Number(p.limit) || 200, 1), 1000);
    return sql`SELECT seq, created_at AS "createdAt", actor, action, entity_type AS "entityType", entity_id AS "entityId",
                      body::jsonb -> 'data' AS data, hash
               FROM audit_event WHERE tenant_id = ${tenantId}
                 AND (${p.entityType ?? null}::text IS NULL OR entity_type = ${p.entityType ?? null})
                 AND (${p.entityId ?? null}::text IS NULL OR entity_id = ${p.entityId ?? null})
               ORDER BY seq DESC LIMIT ${limit}`;
}
