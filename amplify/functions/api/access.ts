/**
 * Read-access helpers for policy versions.
 * Published versions are readable by every signed-in user
 * (handbooks are transparent: NO applicability filtering on library reads, only status filtering).
 * Draft / review / approved versions: admins, the author/submitter, and reviewers holding a task on that version.
 */
import { UserError, type ActionContext } from './types';

export const PUBLIC_STATUSES = ['published'];

const me = (ctx: ActionContext) => [ctx.userId, ...(ctx.email ? [ctx.email] : [])].map((x) => x.toLowerCase());

export async function canViewVersion(sql: any, ctx: ActionContext, versionId: string): Promise<boolean> {
    if (!versionId) return false;
    const ids = me(ctx);
    const rows = await sql`
        SELECT pv.status::text AS status,
               (lower(coalesce(pv.created_by, '')) = ANY(${ids}::text[]) OR lower(coalesce(pv.submitted_by, '')) = ANY(${ids}::text[])) AS mine,
               EXISTS (SELECT 1 FROM review_request rr WHERE rr.version_id = pv.id AND lower(coalesce(rr.submitted_by, '')) = ANY(${ids}::text[])) AS submitted,
               EXISTS (SELECT 1 FROM review_task t JOIN review_request rr ON rr.id = t.request_id
                       WHERE rr.version_id = pv.id AND EXISTS (SELECT 1 FROM unnest(t.assignees) a WHERE lower(a) = ANY(${ids}::text[]))) AS reviewer
        FROM policy_version pv WHERE pv.id = ${versionId}`;
    const r = rows[0];
    if (!r) return false;
    return decideView(ctx, r);
}

/** Pure decision (exported for the matrix test). */
export const decideView = (ctx: ActionContext, r: { status: string; mine?: boolean; submitted?: boolean; reviewer?: boolean }) =>
    PUBLIC_STATUSES.includes(r.status) || ctx.isAdmin || !!r.mine || !!r.submitted || !!r.reviewer;

export async function requireViewVersion(sql: any, ctx: ActionContext, versionId: string) {
    if (!(await canViewVersion(sql, ctx, versionId))) throw new UserError('Version not found');
}

/** Version ids of a document the caller may see. */
export async function visibleVersionIds(sql: any, ctx: ActionContext, documentId: string): Promise<Set<string>> {
    const rows = await sql`SELECT id FROM policy_version WHERE document_id = ${documentId}`;
    const out = new Set<string>();
    for (const r of rows) if (await canViewVersion(sql, ctx, r.id)) out.add(r.id);
    return out;
}
