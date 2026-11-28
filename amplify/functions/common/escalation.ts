/**
 * Escalation tickets (escalation_ticket) + profile helpers shared by chat and the API.
 * Optional SES notification when ESCALATION_EMAIL (and optionally ESCALATION_FROM) is set.
 * The SES client is loaded lazily via createRequire: it is not a project dependency,
 * but the Lambda Node.js runtime ships AWS SDK v3, so it resolves there; failures are logged only.
 */
import { createRequire } from 'node:module';
import { getSql } from './db';
import type { Profile } from './authz';

export type EscalationReason = 'low_confidence' | 'contradiction' | 'no_context' | 'user_request';

export interface CreateTicketInput {
    question: string;
    reason: EscalationReason | string;
    userId?: string | null;
    qaId?: string | null;
    draftAnswer?: string | null;
    confidence?: number | null;
}

export async function createTicket(t: CreateTicketInput): Promise<string> {
    const sql = getSql();
    const rows = await sql`
        INSERT INTO escalation_ticket (qa_id, user_id, question, draft_answer, reason, confidence)
        VALUES (${t.qaId ?? null}, ${t.userId ?? null}, ${t.question}, ${t.draftAnswer ?? null},
                ${t.reason}, ${t.confidence ?? null})
        RETURNING id`;
    const id = rows[0].id as string;
    await notify(id, t).catch((e) => console.warn('[escalation] email failed:', e?.message ?? e));
    return id;
}

async function notify(id: string, t: CreateTicketInput): Promise<void> {
    const to = process.env.ESCALATION_EMAIL;
    if (!to) return;
    const req = createRequire(import.meta.url);
    const ses = req(['@aws-sdk', 'client-sesv2'].join('/'));
    const client = new ses.SESv2Client({ region: process.env.AWS_REGION });
    await client.send(new ses.SendEmailCommand({
        FromEmailAddress: process.env.ESCALATION_FROM || to,
        Destination: { ToAddresses: [to] },
        Content: { Simple: {
            Subject: { Data: `[PolicyPal] Escalation ${id.slice(0, 8)} (${t.reason})` },
            Body: { Text: { Data: `Question: ${t.question}\nReason: ${t.reason}\nConfidence: ${t.confidence ?? 'n/a'}\nUser: ${t.userId ?? 'unknown'}\nTicket: ${id}\n\nDraft answer:\n${t.draftAnswer ?? '(none)'}` } },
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
    displayName?: string | null; notificationPrefs?: unknown; source?: 'manual' | 'sync'; updatedBy?: string | null }) {
    const rows = await getSql()`
        INSERT INTO employee_profile (user_id, email, role, department, jurisdiction, hire_date, attributes, display_name, notification_prefs, source, updated_by, updated_at)
        VALUES (${userId}, ${p.email ?? null}, ${p.role ?? 'Employee'}, ${p.department ?? null},
                ${p.jurisdiction ?? null}, ${p.hireDate ?? null}, ${JSON.stringify(p.attributes ?? {})}::jsonb,
                ${p.displayName ?? null}, ${JSON.stringify(p.notificationPrefs ?? {})}::jsonb, ${p.source ?? 'manual'}, ${p.updatedBy ?? null}, now())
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
            updated_at   = now()
        RETURNING *`;
    return rowToProfile(rows[0]);
}
