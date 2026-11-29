/** R3b manager Team page + manager guidance tags. All reads scoped to the caller's own direct reports. */
import { getSql } from '../../common/db';
import { assertManager, teamOverview, sendTeamReminder, managerGuide, setClauseAudience, clauseAudienceTags } from '../../common/hr/team';
import { requireHrAdmin, tenantOf, isHrAdmin, UserError, type ActionHandler } from '../types';

const sql = () => getSql() as any;

export const actions: Record<string, ActionHandler> = {
    /** Direct reports, their ack status per active campaign, overdue list and their exceptions. */
    'team.overview': async (_p, ctx) => {
        await assertManager(sql(), tenantOf(ctx), ctx.userId, isHrAdmin(ctx));
        return teamOverview(sql(), tenantOf(ctx), ctx.userId);
    },

    /** Remind outstanding direct reports for one campaign (all, or one userId who must be a direct report). */
    'team.remind': async (p, ctx) => {
        await assertManager(sql(), tenantOf(ctx), ctx.userId, isHrAdmin(ctx));
        return sendTeamReminder(sql(), tenantOf(ctx), { userId: ctx.userId, email: ctx.email }, { campaignId: String(p?.campaignId ?? ''), userId: p?.userId ? String(p.userId) : null });
    },

    /** Manager guide: in-force clauses tagged audience 'manager'. */
    'team.guide': async (_p, ctx) => {
        await assertManager(sql(), tenantOf(ctx), ctx.userId, isHrAdmin(ctx));
        return managerGuide(sql(), tenantOf(ctx));
    },

    /** HR admin: tag / untag a clause as manager guidance. */
    'team.setClauseAudience': async (p, ctx) => {
        requireHrAdmin(ctx);
        if (typeof p?.on !== 'boolean') throw new UserError('on must be true or false');
        return setClauseAudience(sql(), tenantOf(ctx), ctx.email ?? ctx.userId, { clauseId: String(p?.clauseId ?? ''), audience: p?.audience, on: p.on });
    },

    /** HR admin: audience tags on one document's clauses (for the tagging UI). */
    'team.clauseAudiences': async (p, ctx) => {
        requireHrAdmin(ctx);
        if (!p?.documentId) throw new UserError('documentId is required');
        return clauseAudienceTags(sql(), tenantOf(ctx), String(p.documentId));
    },
};
