/**
 * Escalation tickets (escalation_ticket) + profile helpers shared by chat and the API.
 * Optional SES notification when ESCALATION_EMAIL (and optionally ESCALATION_FROM) is set.
 * The SES client is loaded lazily via createRequire: it is not a project dependency,
 * but the Lambda Node.js runtime ships AWS SDK v3, so it resolves there; failures are logged only.
 */
import { createRequire } from 'node:module';
import { getSql } from './db';
import type { Profile } from './authz';
import { DEFAULT_SLA_HOURS } from './hr/sensitive';

export type EscalationReason = 'low_confidence' | 'contradiction' | 'no_context' | 'user_request' | 'sensitive_topic';

export interface CreateTicketInput {
    question: string;
    reason: EscalationReason | string;
    userId?: string | null;
    qaId?: string | null;
    draftAnswer?: string | null;
    confidence?: number | null;
    tenantId?: string | null;
    /** Sensitive-topic category (harassment, ...); null for ordinary escalations. */
    category?: string | null;
    priority?: 'low' | 'normal' | 'high' | 'urgent';
    slaHours?: number;
    sensitive?: boolean;
}

export async function createTicket(t: CreateTicketInput): Promise<string> {
    const sql = getSql();
    const due = new Date(Date.now() + (t.slaHours ?? DEFAULT_SLA_HOURS) * 3600_000).toISOString();
    const rows = await sql`
        INSERT INTO escalation_ticket (tenant_id, qa_id, user_id, question, draft_answer, reason, confidence, category, priority, sla_due_at, sensitive)
        VALUES (${t.tenantId || 'default'}, ${t.qaId ?? null}, ${t.userId ?? null}, ${t.question}, ${t.draftAnswer ?? null},
                ${t.reason}, ${t.confidence ?? null}, ${t.category ?? null}, ${t.priority ?? 'normal'}, ${due}::timestamptz, ${!!t.sensitive})
        RETURNING id`;
    const id = rows[0].id as string;
    await notify(id, t).catch((e) => console.warn('[escalation] email failed:', e?.message ?? e));
    return id;
}

/** Privacy: the email carries only a link and the category — never the question, draft answer or user identity. */
export function escalationEmail(id: string, t: Pick<CreateTicketInput, 'category' | 'reason' | 'priority'>, appUrl = process.env.APP_URL ?? '') {
    const category = t.category ? t.category.replace(/_/g, ' ') : String(t.reason).replace(/_/g, ' ');
    const link = `${appUrl.replace(/\/$/, '')}/#escalations?ticket=${id}`;
    return {
        subject: `[PolicyPal] ${t.priority === 'urgent' || t.priority === 'high' ? `${t.priority.toUpperCase()} ` : ''}escalation: ${category}`,
        body: `A new escalation ticket needs attention.\n\nCategory: ${category}\nOpen ticket: ${link}\n\nDetails are only available in PolicyPal to authorised HR staff.`,
    };
}

async function notify(id: string, t: CreateTicketInput): Promise<void> {
    const to = process.env.ESCALATION_EMAIL;
    if (!to) return;
    const req = createRequire(import.meta.url);
    const ses = req(['@aws-sdk', 'client-sesv2'].join('/'));
    const client = new ses.SESv2Client({ region: process.env.AWS_REGION });
    const m = escalationEmail(id, t);
    await client.send(new ses.SendEmailCommand({
        FromEmailAddress: process.env.ESCALATION_FROM || to,
        Destination: { ToAddresses: [to] },
        Content: { Simple: {
            Subject: { Data: m.subject },
            Body: { Text: { Data: m.body } },
        } },
    }));
}

/* ----------------------------- profiles ----------------------------- */

export interface Identity { userId: string; email?: string | null; groups?: string[] }

export const roleFromGroups = (groups: string[] = []) =>
    groups.some((g) => /^admins?$/i.test(g)) ? 'Admin' : groups.some((g) => /^(hr|hradmins)$/i.test(g)) ? 'HR' : 'Employee';

const rowToProfile = (r: Record<string, any>): Profile & Record<string, any> => ({
    userId: r.user_id,
    email: r.email,
    role: r.role,
    department: r.department,
    jurisdiction: r.jurisdiction,
    hireDate: r.hire_date ? (r.hire_date instanceof Date ? r.hire_date.toISOString().slice(0, 10) : String(r.hire_date).slice(0, 10)) : null,
    attributes: r.attributes ?? {},
    displayName: r.display_name ?? null,
    notificationPrefs: r.notification_prefs ?? {},
    source: r.source ?? 'manual',
    updatedBy: r.updated_by ?? null,
    updatedAt: r.updated_at,
    managerId: r.manager_id ?? null,
    preferredLanguage: r.preferred_language ?? 'en',
});

export async function getProfile(userId: string) {
    const rows = await getSql()`SELECT * FROM employee_profile WHERE user_id = ${userId}`;
    return rows[0] ? rowToProfile(rows[0]) : null;
}

/** Loads the profile, auto-creating a minimal row from the identity if missing. */
export async function ensureProfile(id: Identity) {
    const existing = await getProfile(id.userId);
    if (existing) return existing;
    const rows = await getSql()`
        INSERT INTO employee_profile (user_id, email, role)
        VALUES (${id.userId}, ${id.email ?? null}, ${roleFromGroups(id.groups)})
        ON CONFLICT (user_id) DO UPDATE SET email = COALESCE(employee_profile.email, EXCLUDED.email)
        RETURNING *`;
    return rowToProfile(rows[0]);
}

export async function upsertProfile(userId: string, p: { email?: string | null; role?: string | null; department?: string | null; jurisdiction?: string | null; hireDate?: string | null; attributes?: unknown;
    displayName?: string | null; notificationPrefs?: unknown; source?: 'manual' | 'sync'; updatedBy?: string | null;
    /** undefined = keep, null = clear. */
    managerId?: string | null; preferredLanguage?: string | null }) {
    const rows = await getSql()`
        INSERT INTO employee_profile (user_id, email, role, department, jurisdiction, hire_date, attributes, display_name, notification_prefs, source, updated_by, updated_at, manager_id, preferred_language)
        VALUES (${userId}, ${p.email ?? null}, ${p.role ?? 'Employee'}, ${p.department ?? null},
                ${p.jurisdiction ?? null}, ${p.hireDate ?? null}, ${JSON.stringify(p.attributes ?? {})}::jsonb,
                ${p.displayName ?? null}, ${JSON.stringify(p.notificationPrefs ?? {})}::jsonb, ${p.source ?? 'manual'}, ${p.updatedBy ?? null}, now(),
                ${p.managerId ?? null}, ${p.preferredLanguage ?? 'en'})
        ON CONFLICT (user_id) DO UPDATE SET
            email        = COALESCE(EXCLUDED.email, employee_profile.email),
            role         = COALESCE(${p.role ?? null}, employee_profile.role),
            department   = COALESCE(${p.department ?? null}, employee_profile.department),
            jurisdiction = COALESCE(${p.jurisdiction ?? null}, employee_profile.jurisdiction),
            hire_date    = COALESCE(${p.hireDate ?? null}::date, employee_profile.hire_date),
            attributes   = CASE WHEN ${p.attributes === undefined} THEN employee_profile.attributes ELSE EXCLUDED.attributes END,
            display_name = COALESCE(${p.displayName ?? null}, employee_profile.display_name),
            notification_prefs = CASE WHEN ${p.notificationPrefs === undefined} THEN employee_profile.notification_prefs ELSE EXCLUDED.notification_prefs END,
            source       = CASE WHEN ${p.source === undefined} THEN employee_profile.source ELSE EXCLUDED.source END,
            updated_by   = COALESCE(${p.updatedBy ?? null}, employee_profile.updated_by),
            manager_id   = CASE WHEN ${p.managerId === undefined} THEN employee_profile.manager_id ELSE EXCLUDED.manager_id END,
            preferred_language = COALESCE(${p.preferredLanguage ?? null}, employee_profile.preferred_language),
            updated_at   = now()
        RETURNING *`;
    return rowToProfile(rows[0]);
}
