/**
 * Second-admin override requests (four-eyes principle).
 *
 * Exceptional actions (approve over an open review chain, replace the chain, waive the
 * mandatory AI-draft stages, downgrade sensitivity, backdate an effective date) are never
 * executed on one admin's word. Admin A files an override_request (pending, with reason);
 * a DIFFERENT admin B approves or rejects it; the guarded action then consumes the
 * approved request exactly once (atomic UPDATE ... WHERE status = 'approved').
 */
import { appendAudit, DEFAULT_TENANT } from '../audit';
import { UserError } from '../../api/types';

type Sql = any;

export const OVERRIDE_KINDS = ['approve_over_chain', 'chain_override', 'waive_ai_stages', 'sensitivity_downgrade', 'backdate', 'notice_waiver'] as const;
export type OverrideKind = typeof OVERRIDE_KINDS[number];

export interface OverrideActor { userId: string; isAdmin: boolean; email?: string | null; tenantId?: string | null }

export class OverrideError extends UserError {}

const tenantOf = (a: OverrideActor) => a.tenantId || DEFAULT_TENANT;

export interface OverrideTarget { versionId?: string | null; documentId?: string | null; requestId?: string | null }

/** Pure: may `decider` decide an override filed by `requestedBy`? */
export function canDecideOverride(requestedBy: string, decider: OverrideActor): { ok: boolean; reason?: string } {
    if (!decider.isAdmin) return { ok: false, reason: 'Forbidden: only an admin can decide override requests' };
    if (requestedBy && requestedBy.toLowerCase() === decider.userId.toLowerCase())
        return { ok: false, reason: 'Forbidden: a second, different admin must decide this override' };
    return { ok: true };
}

export async function requestOverride(
    sql: Sql, p: { kind: string; reason?: string; params?: Record<string, unknown> } & OverrideTarget, actor: OverrideActor,
) {
    if (!actor.isAdmin) throw new OverrideError('Forbidden: only an admin can request an override');
    if (!OVERRIDE_KINDS.includes(p.kind as OverrideKind)) throw new OverrideError(`kind must be one of ${OVERRIDE_KINDS.join(', ')}`);
    const reason = String(p.reason ?? '').trim();
    if (!reason) throw new OverrideError('A reason is required for an override request');
    if (!p.versionId && !p.documentId && !p.requestId) throw new OverrideError('versionId, documentId or requestId required');
    const tenant = tenantOf(actor);
    const [r] = await sql`
        INSERT INTO override_request (tenant_id, kind, version_id, document_id, request_id, params, reason, requested_by)
        VALUES (${tenant}, ${p.kind}, ${p.versionId || null}, ${p.documentId || null}, ${p.requestId || null},
                ${JSON.stringify(p.params ?? {})}::jsonb, ${reason}, ${actor.userId})
        RETURNING id`;
    await appendAudit(sql, { tenantId: tenant, actor: actor.userId, action: 'override.requested', entityType: 'override_request', entityId: r.id,
        data: { kind: p.kind, versionId: p.versionId ?? null, documentId: p.documentId ?? null, requestId: p.requestId ?? null, params: p.params ?? {}, reason } });
    return { id: r.id as string, status: 'pending' };
}

export async function decideOverride(sql: Sql, p: { id: string; decision: 'approve' | 'reject'; note?: string }, actor: OverrideActor) {
    if (!p?.id) throw new OverrideError('id required');
    if (p.decision !== 'approve' && p.decision !== 'reject') throw new OverrideError('decision must be approve or reject');
    const tenant = tenantOf(actor);
    const [o] = await sql`SELECT id, kind, status, requested_by FROM override_request WHERE id = ${p.id} AND tenant_id = ${tenant}`;
    if (!o) throw new OverrideError('Override request not found');
    if (o.status !== 'pending') throw new OverrideError(`Override request is ${o.status}`);
    const chk = canDecideOverride(o.requested_by, actor);
    if (!chk.ok) throw new OverrideError(chk.reason!);
    const status = p.decision === 'approve' ? 'approved' : 'rejected';
    const rows = await sql`UPDATE override_request SET status = ${status}, decided_by = ${actor.userId}, decided_at = now(), decision_note = ${p.note?.trim() || null}
                           WHERE id = ${p.id} AND tenant_id = ${tenant} AND status = 'pending' RETURNING id`;
    if (!rows.length) throw new OverrideError('Override request is no longer pending');
    await appendAudit(sql, { tenantId: tenant, actor: actor.userId, action: `override.${status}`, entityType: 'override_request', entityId: p.id,
        data: { kind: o.kind, requestedBy: o.requested_by, note: p.note?.trim() || null } });
    return { id: p.id, status };
}

export async function cancelOverride(sql: Sql, id: string, actor: OverrideActor) {
    const tenant = tenantOf(actor);
    const rows = await sql`UPDATE override_request SET status = 'cancelled', decided_at = now()
                           WHERE id = ${id} AND tenant_id = ${tenant} AND status IN ('pending', 'approved') AND requested_by = ${actor.userId} RETURNING id`;
    if (!rows.length) throw new OverrideError('Override request not found or not cancellable by you');
    await appendAudit(sql, { tenantId: tenant, actor: actor.userId, action: 'override.cancelled', entityType: 'override_request', entityId: id });
    return { id, status: 'cancelled' };
}

/**
 * Consume an approved override for this kind/target exactly once. Throws a clear
 * message when missing. Returns the override row (params, reason, requested_by, decided_by).
 */
export async function consumeOverride(sql: Sql, p: { id?: string | null; ids?: string[]; kind: OverrideKind } & OverrideTarget, actor: OverrideActor) {
    const label = p.kind.replace(/_/g, ' ');
    const ids = [...(p.ids ?? []), ...(p.id ? [p.id] : [])].filter((x) => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x));
    if (!ids.length) throw new OverrideError(`Forbidden: ${label} requires an override approved by a second admin (overrides.request, then another admin approves; pass overrideId)`);
    const tenant = tenantOf(actor);
    const cands = await sql`SELECT * FROM override_request WHERE id = ANY(${ids}::uuid[]) AND tenant_id = ${tenant} AND kind = ${p.kind}
                            ORDER BY (status = 'approved') DESC, created_at DESC LIMIT 1`;
    const o = cands[0];
    if (!o) throw new OverrideError(`Forbidden: ${label} requires an override approved by a second admin (no matching ${p.kind} override found)`);
    if (o.status !== 'approved') throw new OverrideError(`Forbidden: override request is ${o.status}; it must be approved by a second admin`);
    if (p.versionId && o.version_id && o.version_id !== p.versionId) throw new OverrideError('Override request is for a different version');
    if (p.documentId && o.document_id && o.document_id !== p.documentId) throw new OverrideError('Override request is for a different document');
    if (p.requestId && o.request_id && o.request_id !== p.requestId) throw new OverrideError('Override request is for a different review');
    if (!o.version_id && !o.document_id && !o.request_id) throw new OverrideError('Override request has no target');
    const rows = await sql`UPDATE override_request SET status = 'consumed', consumed_at = now()
                           WHERE id = ${o.id} AND tenant_id = ${tenant} AND status = 'approved' RETURNING id`;
    if (!rows.length) throw new OverrideError('Override request was already used');
    await appendAudit(sql, { tenantId: tenant, actor: actor.userId, action: 'override.consumed', entityType: 'override_request', entityId: o.id,
        data: { kind: o.kind, versionId: o.version_id, documentId: o.document_id, requestId: o.request_id, approvedBy: o.decided_by } });
    return { ...o, params: o.params ?? {} } as { id: string; kind: OverrideKind; params: any; reason: string; requested_by: string; decided_by: string };
}

export async function listOverrides(sql: Sql, actor: OverrideActor, p: { status?: string; versionId?: string } = {}) {
    const tenant = tenantOf(actor);
    const status = p.status ?? 'pending';
    return sql`
        SELECT o.id, o.kind, o.version_id AS "versionId", o.document_id AS "documentId", o.request_id AS "requestId", o.params, o.reason,
               o.status, o.requested_by AS "requestedBy", o.decided_by AS "decidedBy", o.decided_at AS "decidedAt",
               o.decision_note AS "decisionNote", o.created_at AS "createdAt",
               d.title, pv.version_label AS "versionLabel",
               (lower(o.requested_by) <> lower(${actor.userId})) AS "canDecide"
        FROM override_request o
        LEFT JOIN policy_version pv ON pv.id = o.version_id
        LEFT JOIN policy_document d ON d.id = coalesce(o.document_id, pv.document_id)
        WHERE o.tenant_id = ${tenant} AND (${status} = 'all' OR o.status = ${status})
          AND (${p.versionId ?? null}::uuid IS NULL OR o.version_id = ${p.versionId ?? null}::uuid)
        ORDER BY o.created_at DESC LIMIT 200`;
}
