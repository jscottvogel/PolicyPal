/** Audit trail and second-admin override requests. */
import { getSql } from '../../common/db';
import { requireAdmin, tenantOf, UserError, type ActionHandler, type ActionContext } from '../types';
import { listAudit, verifyChain } from '../../common/audit';
import { requestOverride, decideOverride, cancelOverride, listOverrides } from '../../common/lifecycle/overrides';

const actor = (ctx: ActionContext) => ({ userId: ctx.userId, isAdmin: ctx.isAdmin, email: ctx.email ?? null, tenantId: tenantOf(ctx) });

export const actions: Record<string, ActionHandler> = {
    /**
     * Request an override that a SECOND admin must approve.
     * payload: { kind: approve_over_chain|chain_override|waive_ai_stages|sensitivity_downgrade|backdate,
     *            versionId?|documentId?|requestId?, reason, params? } -> { id, status: 'pending' }
     * params: chain_override { stages }, sensitivity_downgrade { tier }, backdate { effectiveFrom }.
     */
    'overrides.request': async (p, ctx) => { requireAdmin(ctx); return requestOverride(getSql(), p ?? {}, actor(ctx)); },
    /** payload: { id, decision: 'approve'|'reject', note? } — decider must be a different admin. */
    'overrides.decide': async (p, ctx) => { requireAdmin(ctx); return decideOverride(getSql(), p ?? {}, actor(ctx)); },
    /** Requester withdraws a pending/unused approved override. */
    'overrides.cancel': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.id) throw new UserError('id required');
        return cancelOverride(getSql(), p.id, actor(ctx));
    },
    /** payload: { status? ('pending' default | 'all' | ...), versionId? } */
    'overrides.list': async (p, ctx) => { requireAdmin(ctx); return listOverrides(getSql(), actor(ctx), p ?? {}); },

    /** Admin: audit events (newest first). payload: { entityType?, entityId?, limit? } */
    'audit.list': async (p, ctx) => { requireAdmin(ctx); return listAudit(getSql(), tenantOf(ctx), p ?? {}); },
    /** Admin: recompute the hash chain for this tenant. -> { ok, count, brokenSeq, reason? } */
    'audit.verify': async (_p, ctx) => { requireAdmin(ctx); return verifyChain(getSql(), tenantOf(ctx)); },
};
