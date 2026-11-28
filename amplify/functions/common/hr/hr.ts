/** Shared R2 HR helpers: settings, pseudonyms, audiences, CSV, notice periods, notifications, change notices. */
import { createHash } from 'node:crypto';
import { DEFAULT_TENANT, UserError } from '../../api/types';

type Sql = any;
const T = (t?: string | null) => t || DEFAULT_TENANT;

/** Bump when the wording of the chat privacy notice changes materially (forces re-acceptance). */
export const CHAT_NOTICE_VERSION = 1;

export const DEFAULT_DISCLAIMER = 'PolicyPal summarises company policy and can make mistakes. It is not legal advice. The policy text and HR have the final word.';

export interface HrSettings {
    hrContact: string; ethicsHotline: string; noticePeriodDays: number; ackReminderDays: number;
    qaRetentionDays: number; hrRequiresLegal: boolean; hrExtraReviewRoles: string[]; sensitiveLlmCheck: boolean;
}

export async function loadHrSettings(sql: Sql, tenantId?: string | null): Promise<HrSettings> {
    const rows = await sql`SELECT key, value FROM review_setting WHERE tenant_id = ${T(tenantId)}
                           AND key IN ('hr_contact', 'ethics_hotline', 'notice_period_days', 'ack_reminder_days', 'qa_retention_days',
                                       'hr_requires_legal', 'hr_extra_review_roles', 'sensitive_llm_check')`;
    const m: Record<string, any> = Object.fromEntries(rows.map((r: any) => [r.key, r.value]));
    return {
        hrContact: typeof m.hr_contact === 'string' ? m.hr_contact : '',
        ethicsHotline: typeof m.ethics_hotline === 'string' ? m.ethics_hotline : '',
        noticePeriodDays: Math.max(0, Number(m.notice_period_days) || 0),
        ackReminderDays: Math.max(1, Number(m.ack_reminder_days) || 3),
        qaRetentionDays: Number(m.qa_retention_days) || 90,
        hrRequiresLegal: m.hr_requires_legal !== false,
        hrExtraReviewRoles: Array.isArray(m.hr_extra_review_roles) ? m.hr_extra_review_roles.map(String) : [],
        sensitiveLlmCheck: m.sensitive_llm_check !== false,
    };
}

/**
 * Stable, non-reversible pseudonym for a user within a tenant. Salted with PSEUDONYM_SALT when set
 * (recommended in production), so the hash cannot be recomputed from a known user id without the secret.
 */
export function pseudonym(userId: string | null | undefined, tenantId?: string | null, salt = process.env.PSEUDONYM_SALT ?? '') {
    if (!userId) return null;
    return 'u_' + createHash('sha256').update(`${salt}\u0000${T(tenantId)}\u0000${userId}`).digest('hex').slice(0, 12);
}

/* ----------------------------- audiences ----------------------------- */

export interface Audience { departments?: string[]; jurisdictions?: string[]; roles?: string[] }
const lc = (a?: unknown) => (Array.isArray(a) ? a : []).map((x) => String(x).trim().toLowerCase()).filter(Boolean);

export function normalizeAudience(a: any): Audience {
    return { departments: lc(a?.departments), jurisdictions: lc(a?.jurisdictions), roles: lc(a?.roles) };
}

/** Empty filter dimension = everyone. Jurisdiction "US" also matches "US-CA". */
export function matchesAudience(p: { department?: string | null; jurisdiction?: string | null; role?: string | null }, a: Audience): boolean {
    const n = normalizeAudience(a);
    const dep = String(p.department ?? '').toLowerCase();
    const jur = String(p.jurisdiction ?? '').toLowerCase();
    const role = String(p.role ?? '').toLowerCase();
    if (n.departments!.length && !n.departments!.includes(dep)) return false;
    if (n.jurisdictions!.length && !n.jurisdictions!.some((j) => jur === j || jur.startsWith(`${j}-`))) return false;
    if (n.roles!.length && !n.roles!.includes(role)) return false;
    return true;
}

/* ----------------------------- CSV ----------------------------- */

const cell = (v: unknown) => {
    let s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection guard
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (header: string[], rows: unknown[][]) => [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';

/* ----------------------------- notice period ----------------------------- */

export const addDaysISO = (iso: string, days: number) => {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
};

/** Earliest allowed effective date for a change to an existing policy. */
export const earliestEffective = (today: string, noticeDays: number) => addDaysISO(today, Math.max(0, noticeDays));

/** Pure: throws unless the change respects the notice period (or a waiver/backdate override applies). */
export function assertNoticePeriod(effectiveFrom: string, today: string, noticeDays: number, waived = false) {
    if (waived || noticeDays <= 0) return;
    const min = earliestEffective(today, noticeDays);
    if (effectiveFrom < min)
        throw new UserError(`Forbidden: the ${noticeDays}-day change-notice period requires an effective date on or after ${min}; publishing sooner needs a notice_waiver (or backdate) override approved by a second admin`);
}

export const SUMMARY_MIN = 10;

/** System-generated change_summary values are not a plain-language summary for employees. */
const AUTO_SUMMARY = /^(draft from |new draft$|ai draft from |from template )/i;
export const plainSummary = (s?: string | null) => {
    const t = (s ?? '').trim();
    return t && !AUTO_SUMMARY.test(t) ? t : '';
};

/* ----------------------------- notifications ----------------------------- */

export async function notify(sql: Sql, n: { tenantId?: string | null; userId?: string | null; kind: string; title: string; body?: string | null; link?: string | null; dedupeKey?: string | null }) {
    const rows = await sql`
        INSERT INTO notification (tenant_id, user_id, kind, title, body, link, dedupe_key)
        VALUES (${T(n.tenantId)}, ${n.userId ?? null}, ${n.kind}, ${n.title}, ${n.body ?? null}, ${n.link ?? null}, ${n.dedupeKey ?? null})
        ON CONFLICT DO NOTHING RETURNING id`;
    return rows[0]?.id ?? null;
}

/**
 * Record the change notice for a publish and broadcast it to every user of the tenant.
 * Runs inside the publish transaction.
 */
export async function recordChangeNotice(sql: Sql, p: {
    tenantId?: string | null; documentId: string; versionId: string; priorVersionId?: string | null; summary: string;
    effectiveFrom: string; noticeDays: number; waiverOverride?: string | null; publishedBy?: string | null; title: string;
}) {
    const [r] = await sql`
        INSERT INTO change_notice (tenant_id, document_id, version_id, prior_version_id, summary, effective_from, notice_days, waiver_override, published_by)
        VALUES (${T(p.tenantId)}, ${p.documentId}, ${p.versionId}, ${p.priorVersionId ?? null}, ${p.summary}, ${p.effectiveFrom}::date,
                ${p.noticeDays}, ${p.waiverOverride ?? null}, ${p.publishedBy ?? null})
        RETURNING id`;
    await notify(sql, {
        tenantId: p.tenantId, userId: null, kind: 'change_notice',
        title: `${p.priorVersionId ? 'Policy updated' : 'New policy'}: ${p.title} (effective ${p.effectiveFrom})`,
        body: p.summary, link: `#policies?doc=${p.documentId}`, dedupeKey: `change:${p.versionId}`,
    });
    return r.id as string;
}
