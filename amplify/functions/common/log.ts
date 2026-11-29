/**
 * Structured JSON logging for Lambda (one JSON object per line, CloudWatch Logs Insights friendly).
 *   log.info('policyApi', { requestId, tenantId, action, latencyMs, ok })
 * Never log question text, answers or other employee content here — ids and metrics only.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogFields {
    requestId?: string | null;
    tenantId?: string | null;
    userId?: string | null;
    action?: string | null;
    latencyMs?: number | null;
    [k: string]: unknown;
}

const errFields = (e: unknown) => (e instanceof Error ? { error: e.message, errorName: e.name } : e == null ? {} : { error: String(e) });

/** Pure: builds the log record (exported for tests). */
export function logRecord(level: LogLevel, msg: string, fields: LogFields = {}, now = new Date()) {
    const { err, ...rest } = fields as LogFields & { err?: unknown };
    const out: Record<string, unknown> = { ts: now.toISOString(), level, msg };
    for (const [k, v] of Object.entries(rest)) if (v !== undefined) out[k] = v;
    return { ...out, ...errFields(err) };
}

export function emit(level: LogLevel, msg: string, fields?: LogFields) {
    const line = JSON.stringify(logRecord(level, msg, fields));
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
}

export const log = {
    debug: (msg: string, f?: LogFields) => emit('debug', msg, f),
    info: (msg: string, f?: LogFields) => emit('info', msg, f),
    warn: (msg: string, f?: LogFields) => emit('warn', msg, f),
    error: (msg: string, f?: LogFields) => emit('error', msg, f),
};

/** Request id from a Lambda context or an AppSync event (falls back to a random id). */
export function requestIdOf(event: any, context?: any): string {
    return context?.awsRequestId
        ?? event?.request?.headers?.['x-amzn-requestid']
        ?? event?.requestContext?.requestId
        ?? `local-${Math.random().toString(36).slice(2, 10)}`;
}

/** Time an async call and log one line with latency and outcome. */
export async function timed<T>(msg: string, fields: LogFields, fn: () => Promise<T>): Promise<T> {
    const t0 = Date.now();
    try {
        const r = await fn();
        log.info(msg, { ...fields, ok: true, latencyMs: Date.now() - t0 });
        return r;
    } catch (e) {
        log.error(msg, { ...fields, ok: false, latencyMs: Date.now() - t0, err: e });
        throw e;
    }
}
