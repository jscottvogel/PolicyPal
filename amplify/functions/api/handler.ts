/**
 * Single "policyApi" Lambda: routes { action, payload } to domain modules.
 * Each domain file in ./actions exports `actions: Record<string, ActionHandler>`.
 * Action names are namespaced "<domain>.<verb>", e.g. "library.listDocuments".
 */
import type { Schema } from '../../data/resource';
import type { ActionContext, ActionHandler } from './types';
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

const registry: Record<string, ActionHandler> = {
    ...library, ...lifecycle, ...governance, ...escalations, ...rules, ...profile, ...controls, ...scorecard, ...reviews, ...settings, ...authoring, ...templates,
};

const parse = (p: unknown): any => {
    if (p == null) return {};
    if (typeof p === 'string') { try { return JSON.parse(p); } catch { return {}; } }
    return p;
};

const handle = async (event: any) => {
    const { action, payload } = event.arguments as { action: string; payload?: unknown };
    const identity: any = event.identity ?? {};
    const groups: string[] = identity.groups ?? identity.claims?.['cognito:groups'] ?? [];
    const ctx: ActionContext = {
        userId: identity.sub ?? identity.username ?? 'anonymous',
        email: identity.claims?.email,
        groups,
        isAdmin: groups.includes('Admin') || groups.includes('Admins'),
    };
    const fn = registry[action];
    if (!fn) return JSON.stringify({ ok: false, error: `Unknown action: ${action}` });
    try {
        const data = await fn(parse(payload), ctx);
        return JSON.stringify({ ok: true, data });
    } catch (e: any) {
        console.error(`policyApi ${action} failed:`, e);
        return JSON.stringify({ ok: false, error: e?.message ?? String(e) });
    }
};

export const queryHandler: Schema['policyQuery']['functionHandler'] = handle as any;
export const handler = handle;
