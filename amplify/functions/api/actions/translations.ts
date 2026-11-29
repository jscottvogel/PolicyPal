/** R3b policy translations. HR admins manage; employees read approved translations only. */
import { getSql } from '../../common/db';
import { complete, modelId } from '../../common/llm';
import { generateDraft, saveTranslation, approveTranslation, adminGet, approvedTranslation, availableTranslations } from '../../common/hr/translations';
import { requireHrAdmin, tenantOf, UserError, type ActionContext, type ActionHandler } from '../types';

const sql = () => getSql() as any;
const actor = (ctx: ActionContext) => ctx.email ?? ctx.userId;
const vid = (p: any) => { const v = String(p?.versionId ?? ''); if (!v) throw new UserError('versionId is required'); return v; };

export const actions: Record<string, ActionHandler> = {
    'translations.get': async (p, ctx) => { requireHrAdmin(ctx); return adminGet(sql(), tenantOf(ctx), vid(p)); },
    'translations.generate': async (p, ctx) => {
        requireHrAdmin(ctx);
        return generateDraft(sql(), tenantOf(ctx), { versionId: vid(p), lang: p?.lang ?? 'es' }, actor(ctx), complete, modelId());
    },
    'translations.save': async (p, ctx) => {
        requireHrAdmin(ctx);
        return saveTranslation(sql(), tenantOf(ctx), { versionId: vid(p), lang: p?.lang ?? 'es', markdown: p?.markdown }, actor(ctx));
    },
    'translations.approve': async (p, ctx) => {
        requireHrAdmin(ctx);
        return approveTranslation(sql(), tenantOf(ctx), { versionId: vid(p), lang: p?.lang ?? 'es' }, actor(ctx));
    },
    /** Any signed-in employee: approved translation of a version (null if none). */
    'translations.forVersion': async (p, ctx) => approvedTranslation(sql(), tenantOf(ctx), vid(p), p?.lang ?? 'es'),
    /** Any signed-in employee: version ids with an approved translation in `lang`. */
    'translations.available': async (p, ctx) => availableTranslations(sql(), tenantOf(ctx), p?.lang ?? 'es'),
};
