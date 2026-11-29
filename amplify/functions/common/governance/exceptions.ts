/**
 * R3a policy exceptions: request -> approval (owner; + area reviewer for high/critical) -> expiry / revocation.
 *
 * Rules:
 *  - The requester can never approve their own exception, and one person can't fill two approval roles.
 *  - Owner role: policy_document.owner_id or backup_owner_id; when the document has no owner, admins fill it.
 *  - Area role: an area_reviewer of any of the document's areas; when none are configured, admins fill it.
 *  - Max term is MAX_EXCEPTION_DAYS; expired exceptions are flipped nightly (and treated as expired on read regardless).
 */
import { UserError } from '../../api/types';
import { isActor, type Who } from './implementation';
import { notify } from '../hr/hr';

type Sql = any;
export const RISKS = ['low', 'medium', 'high', 'critical'] as const;
export type Risk = (typeof RISKS)[number];
export type ApprovalRole = 'owner' | 'area';
export const MAX_EXCEPTION_DAYS = 365;
export const EXPIRY_WARNING_DAYS = 14;

export const requiredRolesFor = (risk: Risk): ApprovalRole[] => (risk === 'high' || risk === 'critical' ? ['owner', 'area'] : ['owner']);

export function validateExceptionRequest(p: any, today = new Date().toISOString().slice(0, 10)) {
    const documentId = String(p?.documentId ?? '').trim();
    if (!documentId) throw new UserError('documentId is required');
    const scope = p?.scope === 'team' ? 'team' : 'individual';
    const justification = String(p?.justification ?? '').trim();
    if (justification.length < 10) throw new UserError('A justification (at least 10 characters) is required');
    const risk = String(p?.riskRating ?? '').toLowerCase() as Risk;
    if (!RISKS.includes(risk)) throw new UserError(`riskRating must be one of ${RISKS.join(', ')}`);
    const expiresAt = String(p?.expiresAt ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiresAt) || Number.isNaN(Date.parse(expiresAt))) throw new UserError('expiresAt (YYYY-MM-DD) is required');
    if (expiresAt <= today) throw new UserError('expiresAt must be in the future');
    const max = new Date(`${today}T00:00:00Z`); max.setUTCDate(max.getUTCDate() + MAX_EXCEPTION_DAYS);
    if (expiresAt > max.toISOString().slice(0, 10)) throw new UserError(`Exceptions can last at most ${MAX_EXCEPTION_DAYS} days`);
    const compensating = String(p?.compensatingControls ?? '').trim().slice(0, 4000) || null;
    if ((risk === 'high' || risk === 'critical') && !compensating) throw new UserError('Compensating controls are required for high/critical risk exceptions');
    return {
        documentId, clauseId: String(p?.clauseId ?? '').trim() || null, scope, team: scope === 'team' ? String(p?.team ?? '').trim() || null : null,
        justification: justification.slice(0, 4000), compensating, risk, expiresAt, requiredRoles: requiredRolesFor(risk),
    } as const;
}

export interface ApproverFacts {
    ownerIds: (string | null | undefined)[];      // owner_id, backup_owner_id
    areaReviewers: { user_id?: string | null; email?: string | null }[];
    isAdmin: boolean;
}

/** Roles this person may fill for a request (requester excluded; admin fallback only where nobody is configured). */
export function rolesFor(who: Who, requesterId: string, f: ApproverFacts): ApprovalRole[] {
    if (isActor(requesterId, who)) return [];
    const out: ApprovalRole[] = [];
    const owners = f.ownerIds.filter((x): x is string => !!String(x ?? '').trim());
    if (owners.some((o) => isActor(o, who)) || (!owners.length && f.isAdmin)) out.push('owner');
    if (f.areaReviewers.some((r) => isActor(r.user_id, who) || isActor(r.email, who)) || (!f.areaReviewers.length && f.isAdmin)) out.push('area');
    return out;
}

/** Status after the approvals recorded so far. */
export function resolveStatus(required: string[], approvals: { role: string; decision: string }[]): 'requested' | 'approved' | 'rejected' {
    if (approvals.some((a) => a.decision === 'reject')) return 'rejected';
    return required.every((r) => approvals.some((a) => a.role === r && a.decision === 'approve')) ? 'approved' : 'requested';
}

/** Effective status (approved but past expiry reads as expired even before the nightly job runs). */
export const effectiveStatus = (status: string, expiresAt: any, today = new Date().toISOString().slice(0, 10)) => {
    const exp = expiresAt instanceof Date ? expiresAt.toISOString().slice(0, 10) : String(expiresAt ?? '').slice(0, 10);
    return status === 'approved' && exp && exp < today ? 'expired' : status;
};

export async function approverFacts(sql: Sql, tenantId: string, documentId: string, isAdmin: boolean): Promise<ApproverFacts & { doc: any }> {
    const [doc] = await sql`SELECT id, title, owner_id, backup_owner_id, areas, tenant_id FROM policy_document WHERE id = ${documentId} AND tenant_id = ${tenantId}`;
    if (!doc) throw new UserError('Policy not found');
    const areas: string[] = doc.areas ?? [];
    const areaReviewers = areas.length
        ? await sql`SELECT user_id, email FROM area_reviewer WHERE tenant_id = ${tenantId} AND scope = 'area' AND area_key = ANY(${areas}::text[])`
        : [];
    return { doc, ownerIds: [doc.owner_id, doc.backup_owner_id], areaReviewers, isAdmin };
}

/** Notify the people who can act on a request (owners / area reviewers; admins are notified via the register). */
export async function notifyApprovers(sql: Sql, tenantId: string, ex: { id: string; title: string }, f: ApproverFacts) {
    const targets = new Set<string>();
    for (const o of f.ownerIds) if (o) targets.add(o);
    for (const r of f.areaReviewers) if (r.user_id || r.email) targets.add((r.user_id || r.email)!);
    for (const t of targets) {
        await notify(sql, { tenantId, userId: t, kind: 'exception_request', title: `Exception request: ${ex.title}`,
            link: `#exceptions?id=${ex.id}`, dedupeKey: `exreq:${ex.id}:${t}` });
    }
}

/** Approved, unexpired exceptions that apply to this user (individual: requester; team: their department). */
export async function activeExceptionsFor(sql: Sql, tenantId: string, user: { userId: string; department?: string | null }, documentIds: string[], asOf: string) {
    if (!documentIds.length) return [];
    return sql`
        SELECT e.id, e.document_id, e.clause_id, e.scope, e.team, e.expires_at, d.title, coalesce(cl.eid, '') AS eid
        FROM policy_exception e JOIN policy_document d ON d.id = e.document_id LEFT JOIN clause cl ON cl.id = e.clause_id
        WHERE e.tenant_id = ${tenantId} AND e.status = 'approved' AND e.expires_at >= ${asOf}::date
          AND e.document_id = ANY(${documentIds}::uuid[])
          AND ((e.scope = 'individual' AND e.requester_id = ${user.userId})
               OR (e.scope = 'team' AND ${user.department ?? null}::text IS NOT NULL AND lower(e.team) = lower(${user.department ?? null})))
        ORDER BY e.expires_at`;
}

export function exceptionNote(rows: { title: string; eid?: string | null; scope: string; team?: string | null; expires_at: any }[]): string | null {
    if (!rows.length) return null;
    const d = (v: any) => (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10);
    const lines = rows.map((r) => `- ${r.title}${r.eid ? ` §${r.eid}` : ''} (${r.scope === 'team' ? `team: ${r.team}` : 'you'}), valid until ${d(r.expires_at)}`);
    return `**Note: you have an approved policy exception** that may change how this applies to you:\n${lines.join('\n')}\nThe answer above describes the general policy; check the exception's terms in PolicyPal.`;
}

/** Nightly: flip approved -> expired, warn requesters EXPIRY_WARNING_DAYS before expiry. */
export async function sweepExceptions(sql: Sql, today = new Date().toISOString().slice(0, 10)) {
    const expired = await sql`
        UPDATE policy_exception SET status = 'expired', updated_at = now()
        WHERE status = 'approved' AND expires_at < ${today}::date RETURNING id, tenant_id, requester_id, document_id`;
    for (const e of expired) {
        await notify(sql, { tenantId: e.tenant_id, userId: e.requester_id, kind: 'exception_expired', title: 'Your policy exception has expired',
            link: `#exceptions?id=${e.id}`, dedupeKey: `exexp:${e.id}` });
    }
    const soon = await sql`
        SELECT e.id, e.tenant_id, e.requester_id, e.expires_at, d.title FROM policy_exception e JOIN policy_document d ON d.id = e.document_id
        WHERE e.status = 'approved' AND e.expires_at BETWEEN ${today}::date AND ${today}::date + ${EXPIRY_WARNING_DAYS}`;
    let warned = 0;
    for (const e of soon) {
        const id = await notify(sql, { tenantId: e.tenant_id, userId: e.requester_id, kind: 'exception_expiring',
            title: `Exception for ${e.title} expires ${String(e.expires_at instanceof Date ? e.expires_at.toISOString() : e.expires_at).slice(0, 10)}`,
            link: `#exceptions?id=${e.id}`, dedupeKey: `exsoon:${e.id}` });
        if (id) warned++;
    }
    return { expired: expired.length, warned };
}
