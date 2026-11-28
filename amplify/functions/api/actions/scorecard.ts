import { getSql } from '../../common/db';
import { getProfile } from '../../common/escalation';
import { requireAdmin, tenantOf, type ActionContext, type ActionHandler } from '../types';
import { computeScorecard, scorecardHistory, scorecardToCsv, scopeOf, takeSnapshot, TRIGGERS, type SnapshotTrigger } from '../../common/governance/scorecard';

/**
 * Scope rules: admins may request any department (or org). Non-admins are forced to their own
 * employee_profile.department; without one they get the org summary minus escalation details.
 */
async function resolveScope(p: any, ctx: ActionContext): Promise<{ department: string | null; includeEscalations: boolean; tenantId: string }> {
    const tenantId = tenantOf(ctx);
    if (ctx.isAdmin) return { department: String(p?.department ?? '').trim() || null, includeEscalations: true, tenantId };
    const prof: any = await getProfile(ctx.userId).catch(() => null);
    const dept = String(prof?.department ?? '').trim() || null;
    return dept ? { department: dept, includeEscalations: true, tenantId } : { department: null, includeEscalations: false, tenantId };
}

const sql = () => getSql() as any;

export const actions: Record<string, ActionHandler> = {
    'scorecard.get': async (p, ctx) => computeScorecard(sql(), await resolveScope(p, ctx)),

    'scorecard.snapshot': async (p, ctx) => {
        requireAdmin(ctx);
        const trigger = (p?.trigger ?? 'manual') as SnapshotTrigger;
        if (!TRIGGERS.includes(trigger)) throw new Error(`invalid trigger: ${trigger}`);
        return takeSnapshot(sql(), trigger, String(p?.department ?? '').trim() || null);
    },

    'scorecard.history': async (p, ctx) => {
        let scope = String(p?.scope ?? '').trim() || 'org';
        if (!ctx.isAdmin) scope = scopeOf((await resolveScope({}, ctx)).department);
        return scorecardHistory(sql(), scope, p?.limit);
    },

    'scorecard.exportCsv': async (p, ctx) => ({ csv: scorecardToCsv(await computeScorecard(sql(), await resolveScope(p, ctx))) }),

    /** Distinct departments (admin filter dropdown). */
    'scorecard.departments': async (_p, ctx) => {
        requireAdmin(ctx);
        const rows: any = await getSql().query(`
            SELECT department FROM policy_document WHERE department IS NOT NULL AND department <> ''
            UNION SELECT department FROM employee_profile WHERE department IS NOT NULL AND department <> ''
            ORDER BY 1`);
        return (Array.isArray(rows) ? rows : rows?.rows ?? []).map((r: any) => r.department);
    },
};
