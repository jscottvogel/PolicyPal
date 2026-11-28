import { getSql } from '../../common/db';
import { requireAdmin, requireAuth, tenantOf, UserError, type ActionHandler, type ActionContext } from '../types';
import { requireViewVersion } from '../access';
import { createDraft, saveDraft, transition, listEvents, type Transition } from '../../common/lifecycle/workflow';
import { diffClauses } from '../../common/lifecycle/diff';
import { detectConflicts, listConflicts, resolveConflict } from '../../common/lifecycle/conflicts';
import { markdownToProsemirror, prosemirrorToMarkdown } from '../../common/lifecycle/prosemirror';

const actor = (ctx: ActionContext) => ({ userId: ctx.userId, isAdmin: ctx.isAdmin, email: ctx.email ?? null, tenantId: tenantOf(ctx) });
/** Role gates for each transition are enforced in workflow.transition (submit/reject are not admin-only). */
const step = (t: Transition): ActionHandler => (p, ctx) => { requireAuth(ctx); return transition(getSql(), t, p, actor(ctx)); };

const loadDiffClauses = async (versionId: string) => {
    const rows = await getSql()`
        SELECT cv.clause_id AS "clauseId", coalesce(cv.eid, c.eid) AS eid, cv.heading, cv.text, cv.ordinal
        FROM clause_version cv JOIN clause c ON c.id = cv.clause_id
        WHERE cv.policy_version_id = ${versionId} ORDER BY cv.ordinal`;
    return rows as any[];
};

export const actions: Record<string, ActionHandler> = {
    'lifecycle.createDraft': async (p, ctx) => { requireAdmin(ctx); return createDraft(getSql(), p, actor(ctx)); },
    'lifecycle.saveDraft': async (p, ctx) => { requireAdmin(ctx); return saveDraft(getSql(), p, actor(ctx)); },
    'lifecycle.submit': step('submit'),
    'lifecycle.approve': step('approve'),
    'lifecycle.reject': step('reject'),
    'lifecycle.publish': step('publish'),
    'lifecycle.retire': step('retire'),
    'lifecycle.events': async (p, ctx) => {
        requireAuth(ctx);
        if (!p?.versionId) throw new UserError('versionId required');
        await requireViewVersion(getSql(), ctx, p.versionId);
        return listEvents(getSql(), p.versionId);
    },

    'lifecycle.diff': async (p, ctx) => {
        requireAuth(ctx);
        if (!p?.fromVersionId || !p?.toVersionId) throw new UserError('fromVersionId and toVersionId required');
        await requireViewVersion(getSql(), ctx, p.fromVersionId);
        await requireViewVersion(getSql(), ctx, p.toVersionId);
        const [a, b] = await Promise.all([loadDiffClauses(p.fromVersionId), loadDiffClauses(p.toVersionId)]);
        return diffClauses(a, b);
    },

    /** Editor helpers: convert between TipTap JSON and markdown. */
    'lifecycle.toProsemirror': async (p) => markdownToProsemirror(String(p?.markdown ?? '')),
    'lifecycle.toMarkdown': async (p) => ({ markdown: prosemirrorToMarkdown(p?.prosemirror ?? { type: 'doc', content: [] }) }),

    'lifecycle.detectConflicts': async (p, ctx) => {
        requireAdmin(ctx);
        const r = await detectConflicts(getSql(), p?.documentId);
        return { findings: r.findings, candidates: r.candidates, contradictions: r.contradictions };
    },
    'lifecycle.listConflicts': async (p, ctx) => { requireAdmin(ctx); return listConflicts(getSql(), p ?? {}); },
    'lifecycle.resolveConflict': async (p, ctx) => { requireAdmin(ctx); return resolveConflict(getSql(), p.id, p.status); },
};
