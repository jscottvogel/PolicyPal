export interface ActionContext {
    userId: string;
    email?: string;
    groups: string[];
    isAdmin: boolean;
    /** HR admin: Admins (superset) or HRAdmins group. Optional for older call sites; derived from groups when absent. */
    isHrAdmin?: boolean;
    /** Tenant (from Cognito custom:tenant_id; 'default' when absent). Optional for older call sites. */
    tenantId?: string;
}

export const DEFAULT_TENANT = 'default';
const TENANT_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** Tenant id from identity claims (custom:tenant_id / tenant_id); invalid or missing => 'default'. */
export const tenantFromIdentity = (identity: any): string => {
    const c = identity?.claims ?? {};
    const raw = String(c['custom:tenant_id'] ?? c['custom:tenantId'] ?? c.tenant_id ?? '').trim().toLowerCase();
    return TENANT_RE.test(raw) ? raw : DEFAULT_TENANT;
};

/** The caller's tenant (always defined). */
export const tenantOf = (ctx: Pick<ActionContext, 'tenantId'> | null | undefined) => ctx?.tenantId || DEFAULT_TENANT;

export type ActionHandler = (payload: any, ctx: ActionContext) => Promise<unknown>;

/** Errors whose message is safe to show to clients (validation, authz). Everything else is masked. */
export class UserError extends Error {
    constructor(message: string) { super(message); this.name = 'UserError'; }
}

/** THE admin-detection helpers (Cognito groups only; DB roles never grant privilege). */
export const isAdminGroups = (groups: string[] = []) => groups.includes('Admins');
export const isHrAdminGroups = (groups: string[] = []) => isAdminGroups(groups) || groups.includes('HRAdmins');
export const isHrAdmin = (ctx: ActionContext) => ctx.isAdmin || isHrAdminGroups(ctx.groups);

/** Groups from an AppSync identity (claims 'cognito:groups'). */
export const groupsFromIdentity = (identity: any): string[] => {
    const g = identity?.groups ?? identity?.claims?.['cognito:groups'] ?? [];
    return Array.isArray(g) ? g : typeof g === 'string' ? [g] : [];
};

export const contextFromIdentity = (identity: any): ActionContext => {
    const groups = groupsFromIdentity(identity);
    return {
        userId: identity?.sub ?? identity?.username ?? 'anonymous',
        email: identity?.claims?.email,
        groups,
        isAdmin: isAdminGroups(groups),
        isHrAdmin: isHrAdminGroups(groups),
        tenantId: tenantFromIdentity(identity),
    };
};

export const requireAuth = (ctx: ActionContext) => {
    if (!ctx?.userId || ctx.userId === 'anonymous') throw new UserError('Forbidden: sign-in required');
};

export const requireAdmin = (ctx: ActionContext) => {
    if (!ctx.isAdmin) throw new UserError('Forbidden: admin only');
};

export const requireHrAdmin = (ctx: ActionContext) => {
    if (!isHrAdmin(ctx)) throw new UserError('Forbidden: HR admin only');
};

/** Messages that are safe to return to clients even from plain Errors (validation/authz wording). */
const SAFE = /^(Forbidden|Not found|Unknown|invalid|.*\b(required|not found|must be)\b)/i;

/** Client-facing error text: UserError / known validation messages verbatim, otherwise generic. */
export const clientMessage = (e: unknown): string => {
    if (e instanceof UserError) return e.message;
    const m = (e as any)?.message;
    if (typeof m === 'string' && m.length <= 300 && SAFE.test(m) && !/(sql|postgres|syntax|relation|column|ECONN|timeout)/i.test(m)) return m;
    return 'Internal error. Please try again or contact an administrator.';
};
