import type { ActionHandler } from '../types';
import { ensureProfile, upsertProfile } from '../../common/escalation';
import { isPrivileged } from './escalations';

const ROLES = ['Employee', 'Manager', 'HR', 'Admin'];

export const actions: Record<string, ActionHandler> = {
    /** Own profile (auto-created); HR/Admin may pass userId. */
    'profile.get': async (payload, ctx) => {
        const target = payload?.userId && payload.userId !== ctx.userId ? payload.userId : null;
        if (target) {
            if (!(await isPrivileged(ctx))) throw new Error('Forbidden: HR/Admin only');
            return ensureProfile({ userId: target });
        }
        return ensureProfile({ userId: ctx.userId, email: ctx.email, groups: ctx.groups });
    },

    /** Self-service edits department/jurisdiction/hireDate; role changes (or other users) need HR/Admin. */
    'profile.upsert': async (payload, ctx) => {
        const p = payload ?? {};
        const userId: string = p.userId || ctx.userId;
        const priv = await isPrivileged(ctx);
        if (userId !== ctx.userId && !priv) throw new Error('Forbidden: HR/Admin only');
        let role: string | null = p.role ?? null;
        if (role) {
            role = ROLES.find((r) => r.toLowerCase() === String(role).toLowerCase()) ?? null;
            if (!role) throw new Error(`invalid role: ${p.role}`);
            if (!priv) {
                const current = await ensureProfile({ userId: ctx.userId, email: ctx.email, groups: ctx.groups });
                if ((current.role ?? 'Employee') !== role) throw new Error('Forbidden: only HR/Admin can change roles');
            }
        }
        if (p.hireDate && isNaN(new Date(p.hireDate).getTime())) throw new Error('invalid hireDate');
        return upsertProfile(userId, {
            email: userId === ctx.userId ? ctx.email ?? null : null,
            role,
            department: p.department ?? null,
            jurisdiction: p.jurisdiction ? String(p.jurisdiction).toUpperCase() : null,
            hireDate: p.hireDate ?? null,
            attributes: p.attributes,
        });
    },
};
