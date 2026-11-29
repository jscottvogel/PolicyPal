/**
 * Per-user chat rate limiting (fixed windows, Postgres counters — no Redis).
 *   - short window: `chat_rate_window_max` questions per `chat_rate_window_minutes`
 *   - daily cap:    `chat_rate_daily_max` questions per UTC day
 * Every attempt increments both counters in ONE upsert statement (race-safe). A limit of 0 disables that check.
 * Fails open: a DB error never blocks an employee from asking (the chat would surface its own DB error anyway).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sql = any;
import { log } from './log';

export interface RateLimits { windowMinutes: number; windowMax: number; dailyMax: number }
export const DEFAULT_RATE_LIMITS: RateLimits = { windowMinutes: 10, windowMax: 30, dailyMax: 300 };

export interface RateDecision { allowed: boolean; reason?: 'window' | 'daily'; windowCount: number; dailyCount: number; retryAfterSec?: number }

const num = (v: unknown, d: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : d;
};

/** Pure: normalize settings rows (review_setting values) into limits. */
export function limitsFrom(s: Record<string, unknown> | null | undefined): RateLimits {
    return {
        windowMinutes: num(s?.chat_rate_window_minutes, DEFAULT_RATE_LIMITS.windowMinutes, 1, 1440),
        windowMax: num(s?.chat_rate_window_max, DEFAULT_RATE_LIMITS.windowMax, 0, 10000),
        dailyMax: num(s?.chat_rate_daily_max, DEFAULT_RATE_LIMITS.dailyMax, 0, 100000),
    };
}

/** Pure: bucket keys and expiry for `now`. */
export function buckets(now: Date, windowMinutes: number) {
    const w = windowMinutes * 60_000;
    const start = Math.floor(now.getTime() / w) * w;
    const day = now.toISOString().slice(0, 10);
    const dayEnd = new Date(`${day}T00:00:00.000Z`).getTime() + 86_400_000;
    return {
        window: { key: `w${windowMinutes}:${start}`, expiresAt: new Date(start + w), resetSec: Math.ceil((start + w - now.getTime()) / 1000) },
        daily: { key: `d:${day}`, expiresAt: new Date(dayEnd), resetSec: Math.ceil((dayEnd - now.getTime()) / 1000) },
    };
}

/** Pure: decide from post-increment counts. */
export function decide(limits: RateLimits, windowCount: number, dailyCount: number, b: ReturnType<typeof buckets>): RateDecision {
    if (limits.dailyMax > 0 && dailyCount > limits.dailyMax) return { allowed: false, reason: 'daily', windowCount, dailyCount, retryAfterSec: b.daily.resetSec };
    if (limits.windowMax > 0 && windowCount > limits.windowMax) return { allowed: false, reason: 'window', windowCount, dailyCount, retryAfterSec: b.window.resetSec };
    return { allowed: true, windowCount, dailyCount };
}

export async function loadRateLimits(sql: Sql, tenantId: string): Promise<RateLimits> {
    const rows: any[] = await sql`SELECT key, value FROM review_setting WHERE tenant_id = ${tenantId}
        AND key IN ('chat_rate_window_minutes', 'chat_rate_window_max', 'chat_rate_daily_max')`;
    return limitsFrom(Object.fromEntries(rows.map((r) => [r.key, r.value])));
}

export async function checkChatRate(sql: Sql, tenantId: string, userId: string, limits: RateLimits, now = new Date()): Promise<RateDecision> {
    if (limits.windowMax <= 0 && limits.dailyMax <= 0) return { allowed: true, windowCount: 0, dailyCount: 0 };
    const b = buckets(now, limits.windowMinutes);
    try {
        const rows: any[] = await sql`
            INSERT INTO chat_rate_counter (tenant_id, user_id, bucket, count, expires_at)
            VALUES (${tenantId}, ${userId}, ${b.window.key}, 1, ${b.window.expiresAt.toISOString()}),
                   (${tenantId}, ${userId}, ${b.daily.key}, 1, ${b.daily.expiresAt.toISOString()})
            ON CONFLICT (tenant_id, user_id, bucket) DO UPDATE SET count = chat_rate_counter.count + 1
            RETURNING bucket, count`;
        const get = (k: string) => Number(rows.find((r) => r.bucket === k)?.count) || 0;
        // Opportunistic cleanup of expired counters (~2% of calls), keeps the table tiny without a cron.
        if (Math.random() < 0.02) await sql`DELETE FROM chat_rate_counter WHERE expires_at < now() - interval '1 day'`.catch(() => undefined);
        return decide(limits, get(b.window.key), get(b.daily.key), b);
    } catch (e) {
        log.warn('chat.rateLimit check failed (fail-open)', { tenantId, err: e });
        return { allowed: true, windowCount: 0, dailyCount: 0 };
    }
}
