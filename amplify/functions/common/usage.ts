/**
 * Bedrock token usage capture (cost reporting).
 *
 * Callers wrap a request in `withUsageContext({ tenantId, userId, fn, action }, ...)`; every `complete()` call in
 * common/llm then records one llm_usage row (input/output tokens, latency) for that context. Recording is
 * best-effort: a failure is logged and never breaks the request. Titan embeddings are not recorded (negligible cost).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { log } from './log';

export interface UsageContext { tenantId?: string | null; userId?: string | null; fn: string; action?: string | null }
export interface UsageRecord { modelId: string; inputTokens: number; outputTokens: number; latencyMs: number }

const store = new AsyncLocalStorage<UsageContext>();

export const withUsageContext = <T>(ctx: UsageContext, fn: () => Promise<T>): Promise<T> => store.run(ctx, fn);
export const usageContext = (): UsageContext | undefined => store.getStore();

/** USD per 1M tokens (input, output). Unknown models fall back to the Haiku 4.5 price. Estimates only. */
export const PRICES: Record<string, { in: number; out: number }> = {
    'claude-haiku-4-5': { in: 1, out: 5 },
    'claude-3-5-haiku': { in: 0.8, out: 4 },
    'claude-3-haiku': { in: 0.25, out: 1.25 },
    'claude-sonnet-4': { in: 3, out: 15 },
    'claude-3-5-sonnet': { in: 3, out: 15 },
};

export function priceFor(modelId: string) {
    const m = String(modelId).toLowerCase();
    const key = Object.keys(PRICES).find((k) => m.includes(k));
    return PRICES[key ?? 'claude-haiku-4-5'];
}

export const estimateCostUsd = (modelId: string, inputTokens: number, outputTokens: number) => {
    const p = priceFor(modelId);
    return Math.round(((inputTokens * p.in + outputTokens * p.out) / 1_000_000) * 1e6) / 1e6;
};

/** Pure: extract token counts from an Anthropic-on-Bedrock response body. */
export const tokensFrom = (body: any) => ({
    inputTokens: Number(body?.usage?.input_tokens) || 0,
    outputTokens: Number(body?.usage?.output_tokens) || 0,
});

type SqlProvider = () => any;
let sqlProvider: SqlProvider | null = null;
/** Injected lazily so this module never imports the DB driver itself (keeps llm.ts test mocks simple). */
export const setUsageSql = (p: SqlProvider | null) => { sqlProvider = p; };

export async function recordUsage(r: UsageRecord, ctx: UsageContext | undefined = usageContext()) {
    log.info('llm.usage', { tenantId: ctx?.tenantId ?? null, action: ctx?.action ?? null, fn: ctx?.fn ?? 'unknown',
        modelId: r.modelId, inputTokens: r.inputTokens, outputTokens: r.outputTokens, latencyMs: r.latencyMs });
    if (!process.env.DATABASE_URL) return;
    try {
        const sql = sqlProvider ? sqlProvider() : (await import('./db')).getSql();
        await sql`INSERT INTO llm_usage (tenant_id, user_id, fn, action, model_id, input_tokens, output_tokens, latency_ms)
                  VALUES (${ctx?.tenantId || 'default'}, ${ctx?.userId ?? null}, ${ctx?.fn ?? 'unknown'}, ${ctx?.action ?? null},
                          ${r.modelId}, ${r.inputTokens}, ${r.outputTokens}, ${Math.round(r.latencyMs)})`;
    } catch (e) {
        log.warn('llm.usage record failed', { err: e });
    }
}
