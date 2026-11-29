import { isHrAdmin, UserError, type ActionContext, type ActionHandler } from '../types';
import { ensureProfile, upsertProfile } from '../../common/escalation';

const ROLES = ['Employee', 'Manager', 'HR', 'Admin'];

/** ABAC-relevant fields: drive which clauses a user may read, so only HR admins may set them. managerId drives Team visibility. */
export const HR_ONLY_FIELDS = ['role', 'department', 'jurisdiction', 'hireDate', 'attributes', 'managerId'] as const;
/** Fields an employee may change on their own profile. */
export const SELF_FIELDS = ['displayName', 'notificationPrefs', 'preferredLanguage'] as const;
export const LANGUAGES = ['en', 'es'] as const;

const has = (p: any, k: string) => p != null && Object.prototype.hasOwnProperty.call(p, k) && p[k] !== undefined && p[k] !== null && p[k] !== '';

const displayFields = (p: any) => {
    const out: { displayName?: string | null; notificationPrefs?: unknown; preferredLanguage?: string } = {};
    if (has(p, 'displayName')) out.displayName = String(p.displayName).trim().slice(0, 120) || null;
    if (p?.notificationPrefs !== undefined) {
        if (typeof p.notificationPrefs !== 'object' || Array.isArray(p.notificationPrefs)) throw new UserError('invalid notificationPrefs');
        out.notificationPrefs = p.notificationPrefs;
    }
    if (has(p, 'preferredLanguage')) {
        const l = String(p.preferredLanguage).toLowerCase();
        if (!(LANGUAGES as readonly string[]).includes(l)) throw new UserError(`unsupported language: ${p.preferredLanguage}`);
        out.preferredLanguage = l;
    }
    return out;
};

/** undefined = not sent (keep); '' or null = clear; otherwise a user id (sub) that is not the user themself. */
export function managerIdField(p: any, userId: string): string | null | undefined {
    if (!p || !Object.prototype.hasOwnProperty.call(p, 'managerId') || p.managerId === undefined) return undefined;
    const v = p.managerId === null ? '' : String(p.managerId).trim();
    if (!v) return null;
    if (v.length > 128) throw new UserError('invalid managerId');
    if (v === userId) throw new UserError('a user cannot be their own manager');
    return v;
}

/** HR admin update of any user's ABAC fields (+ display fields). */
async function adminUpdate(p: any, ctx: ActionContext) {
    if (!isHrAdmin(ctx)) throw new UserError('Forbidden: HR admin only');
    const userId = String(p?.userId ?? '').trim();
    if (!userId) throw new UserError('userId is required');
    let role: string | null = null;
    if (has(p, 'role')) {
        role = ROLES.find((r) => r.toLowerCase() === String(p.role).toLowerCase()) ?? null;
        if (!role) throw new UserError(`invalid role: ${p.role}`);
    }
    if (has(p, 'hireDate') && isNaN(new Date(p.hireDate).getTime())) throw new UserError('invalid hireDate');
    if (p?.attributes !== undefined && (typeof p.attributes !== 'object' || Array.isArray(p.attributes) || p.attributes === null)) throw new UserError('invalid attributes');
    const source = p?.source === 'sync' ? 'sync' : 'manual';
    return upsertProfile(userId, {
        email: userId === ctx.userId ? ctx.email ?? null : null,
        role,
        department: has(p, 'department') ? String(p.department) : null,
        jurisdiction: has(p, 'jurisdiction') ? String(p.jurisdiction).toUpperCase() : null,
        hireDate: has(p, 'hireDate') ? p.hireDate : null,
        attributes: p?.attributes,
        managerId: managerIdField(p, userId),
        ...displayFields(p),
        source,
        updatedBy: ctx.email ?? ctx.userId,
    });
}

export const actions: Record<string, ActionHandler> = {
    /** Own profile (auto-created); HR admins may pass userId. */
    'profile.get': async (payload, ctx) => {
        const target = payload?.userId && payload.userId !== ctx.userId ? payload.userId : null;
        if (target) {
            if (!isHrAdmin(ctx)) throw new UserError('Forbidden: HR/Admin only');
            return ensureProfile({ userId: target });
        }
        const p = await ensureProfile({ userId: ctx.userId, email: ctx.email, groups: ctx.groups });
        return { ...p, canEditAccessFields: isHrAdmin(ctx) };
    },

    /**
     * Self-service: only display preferences (displayName, notificationPrefs).
     * Department / jurisdiction / hireDate / attributes / role are HR-admin only (they drive ABAC);
     * an HR admin calling upsert is treated as adminUpdate.
     */
    'profile.upsert': async (payload, ctx) => {
        const p = payload ?? {};
        if (isHrAdmin(ctx)) return adminUpdate({ ...p, userId: p.userId || ctx.userId }, ctx);
        if (p.userId && p.userId !== ctx.userId) throw new UserError('Forbidden: HR/Admin only');
        const blocked = HR_ONLY_FIELDS.filter((k) => has(p, k));
        if (blocked.length) {
            // Allow round-tripping unchanged values (e.g. the profile form re-sending current data).
            const cur: any = await ensureProfile({ userId: ctx.userId, email: ctx.email, groups: ctx.groups });
            const same = (k: string) => {
                if (k === 'attributes') return JSON.stringify(p.attributes ?? {}) === JSON.stringify(cur.attributes ?? {});
                if (k === 'role') return String(p.role).toLowerCase() === String(cur.role ?? 'Employee').toLowerCase();
                if (k === 'jurisdiction') return String(p.jurisdiction).toUpperCase() === String(cur.jurisdiction ?? '').toUpperCase();
                if (k === 'hireDate') return String(p.hireDate).slice(0, 10) === String(cur.hireDate ?? '');
                if (k === 'managerId') return String(p.managerId ?? '') === String(cur.managerId ?? '');
                return String(p[k]) === String(cur[k] ?? '');
            };
            const changed = blocked.filter((k) => !same(k));
            if (changed.length) throw new UserError(`Forbidden: only HR admins can change ${changed.join(', ')}`);
        }
        return upsertProfile(ctx.userId, { email: ctx.email ?? null, ...displayFields(p), updatedBy: ctx.email ?? ctx.userId });
    },

    'profile.adminUpdate': adminUpdate,
};
