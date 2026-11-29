/**
 * Single "policyApi" Lambda: routes { action, payload } to domain modules.
 * Each domain file in ./actions exports `actions: Record<string, ActionHandler>`.
 * Action names are namespaced "<domain>.<verb>", e.g. "library.listDocuments".
 */
import type { Schema } from '../../data/resource';
import { contextFromIdentity, requireAuth, clientMessage, type ActionContext, type ActionHandler } from './types';
import { actions as library } from './actions/library';
import { actions as lifecycle } from './actions/lifecycle';
import { actions as governance } from './actions/governance';
import { actions as escalations } from './actions/escalations';
import { actions as rules } from './actions/rules';
import { actions as profile } from './actions/profile';
import { actions as controls } from './actions/controls';
import { actions as scorecard } from './actions/scorecard';
import { actions as reviews } from './actions/reviews';
import { actions as settings } from './actions/settings';
import { actions as authoring } from './actions/authoring';
import { actions as templates } from './actions/templates';
import { actions as audit } from './actions/audit';
import { actions as hr } from './actions/hr';
import { actions as compliance } from './actions/compliance';
import { actions as exceptions } from './actions/exceptions';
import { actions as policies } from './actions/policies';
import { actions as team } from './actions/team';
import { actions as translations } from './actions/translations';
import { actions as usage } from './actions/usage';
import { precheck } from './permissions';
import { withUsageContext } from '../common/usage';
import { log, requestIdOf } from '../common/log';

export const registry: Record<string, ActionHandler> = {
    ...library, ...lifecycle, ...governance, ...escalations, ...rules, ...profile, ...controls, ...scorecard, ...reviews, ...settings, ...authoring, ...templates, ...audit, ...hr,
    ...compliance, ...exceptions, ...policies, ...team, ...translations, ...usage,
};

const parse = (p: unknown): any => {
    if (p == null) return {};
    if (typeof p === 'string') { try { return JSON.parse(p); } catch { return {}; } }
    return p;
};

const handle = async (event: any, context?: any) => {
    const { action, payload } = event.arguments as { action: string; payload?: unknown };
    const ctx: ActionContext = contextFromIdentity(event.identity ?? {});
    const requestId = requestIdOf(event, context);
    const t0 = Date.now();
    const fn = Object.prototype.hasOwnProperty.call(registry, action) ? registry[action] : undefined;
    if (!fn) {
        log.warn('policyApi', { requestId, tenantId: ctx.tenantId ?? null, action: String(action).slice(0, 80), ok: false, error: 'Unknown action' });
        return JSON.stringify({ ok: false, error: 'Unknown action' });
    }
    try {
        requireAuth(ctx);
        precheck(action, ctx); // central role gate (api/permissions.ts); per-action checks still apply
        const data = await withUsageContext({ tenantId: ctx.tenantId, userId: ctx.userId, fn: 'api', action }, () => fn(parse(payload), ctx));
        log.info('policyApi', { requestId, tenantId: ctx.tenantId ?? null, action, ok: true, latencyMs: Date.now() - t0 });
        return JSON.stringify({ ok: true, data });
    } catch (e: any) {
        log.error('policyApi', { requestId, tenantId: ctx.tenantId ?? null, action, ok: false, latencyMs: Date.now() - t0, err: e });
        return JSON.stringify({ ok: false, error: clientMessage(e) });
    }
};

export const queryHandler: Schema['policyQuery']['functionHandler'] = handle as any;
export const handler = handle;
