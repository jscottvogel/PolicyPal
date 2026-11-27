export interface ActionContext {
    userId: string;
    email?: string;
    groups: string[];
    isAdmin: boolean;
}

export type ActionHandler = (payload: any, ctx: ActionContext) => Promise<unknown>;

export const requireAdmin = (ctx: ActionContext) => {
    if (!ctx.isAdmin) throw new Error('Forbidden: admin only');
};
