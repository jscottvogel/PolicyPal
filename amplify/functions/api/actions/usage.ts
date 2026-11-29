/** R3b admin Usage panel: Bedrock token usage + estimated cost, and chat rate-limit settings. */
import { getSql } from '../../common/db';
import { estimateCostUsd } from '../../common/usage';
import { loadRateLimits, limitsFrom } from '../../common/rate-limit';
import { pseudonym } from '../../common/hr/hr';
import { appendAudit } from '../../common/audit';
import { requireAdmin, tenantOf, UserError, type ActionHandler } from '../types';

const sql = () => getSql() as any;

/** Pure: roll raw grouped rows up into the panel's shape (cost computed per model). */
export function summarizeUsage(rows: { day: string; fn: string; action: string | null; model_id: string; calls: number; input_tokens: number; output_tokens: number }[]) {
    const byDay = new Map<string, { day: string; calls: number; inputTokens: number; outputTokens: number; costUsd: number }>();
    const byAction = new Map<string, { fn: string; action: string | null; calls: number; inputTokens: number; outputTokens: number; costUsd: number }>();
    const byModel = new Map<string, { modelId: string; calls: number; inputTokens: number; outputTokens: number; costUsd: number }>();
    const total = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const add = (o: any, r: any, cost: number) => { o.calls += Number(r.calls); o.inputTokens += Number(r.input_tokens); o.outputTokens += Number(r.output_tokens); o.costUsd += cost; };
    for (const r of rows) {
        const cost = estimateCostUsd(r.model_id, Number(r.input_tokens), Number(r.output_tokens));
        const d = byDay.get(r.day) ?? { day: r.day, calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }; add(d, r, cost); byDay.set(r.day, d);
        const ak = `${r.fn}|${r.action ?? ''}`;
        const a = byAction.get(ak) ?? { fn: r.fn, action: r.action, calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }; add(a, r, cost); byAction.set(ak, a);
        const m = byModel.get(r.model_id) ?? { modelId: r.model_id, calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }; add(m, r, cost); byModel.set(r.model_id, m);
        add(total, r, cost);
    }
    const round = <T extends { costUsd: number }>(o: T) => ({ ...o, costUsd: Math.round(o.costUsd * 10000) / 10000 });
    return {
        total: round(total),
        byDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)).map(round),
        byAction: [...byAction.values()].sort((a, b) => b.costUsd - a.costUsd).map(round),
        byModel: [...byModel.values()].sort((a, b) => b.costUsd - a.costUsd).map(round),
    };
}

export const actions: Record<string, ActionHandler> = {
    'usage.summary': async (p, ctx) => {
        requireAdmin(ctx);
        const t = tenantOf(ctx);
        const days = Math.min(Math.max(Math.round(Number(p?.days) || 30), 1), 365);
        const rows = await sql()`SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, fn, action, model_id,
                count(*)::int AS calls, sum(input_tokens)::bigint AS input_tokens, sum(output_tokens)::bigint AS output_tokens
            FROM llm_usage WHERE tenant_id = ${t} AND created_at >= now() - make_interval(days => ${days})
            GROUP BY 1, 2, 3, 4`;
        // Top users are pseudonymised: the panel is for cost control, not monitoring individuals.
        const users = await sql()`SELECT user_id, count(*)::int AS calls, sum(input_tokens)::bigint AS input_tokens, sum(output_tokens)::bigint AS output_tokens
            FROM llm_usage WHERE tenant_id = ${t} AND fn = 'chat' AND user_id IS NOT NULL AND created_at >= now() - make_interval(days => ${days})
            GROUP BY 1 ORDER BY 2 DESC LIMIT 10`;
        const limited = await sql()`SELECT count(DISTINCT user_id)::int AS n FROM chat_rate_counter
            WHERE tenant_id = ${t} AND bucket LIKE 'd:%' AND expires_at > now() - interval '1 day'`;
        return {
            days, ...summarizeUsage(rows),
            topUsers: users.map((u: any) => ({ user: pseudonym(u.user_id, t), calls: u.calls, inputTokens: Number(u.input_tokens), outputTokens: Number(u.output_tokens) })),
            activeChatUsersToday: limited[0]?.n ?? 0,
            limits: await loadRateLimits(sql(), t),
        };
    },

    'usage.setLimits': async (p, ctx) => {
        requireAdmin(ctx);
        const t = tenantOf(ctx);
        if (!p || typeof p !== 'object') throw new UserError('limits are required');
        const l = limitsFrom({ chat_rate_window_minutes: p.windowMinutes, chat_rate_window_max: p.windowMax, chat_rate_daily_max: p.dailyMax });
        const entries: [string, number][] = [['chat_rate_window_minutes', l.windowMinutes], ['chat_rate_window_max', l.windowMax], ['chat_rate_daily_max', l.dailyMax]];
        for (const [k, v] of entries) {
            await sql()`INSERT INTO review_setting (tenant_id, key, value) VALUES (${t}, ${k}, ${JSON.stringify(v)}::jsonb)
                        ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value`;
        }
        await appendAudit(sql(), { tenantId: t, actor: ctx.email ?? ctx.userId, action: 'setting.changed', entityType: 'setting', entityId: 'chat_rate_limits', data: l });
        return l;
    },
};
