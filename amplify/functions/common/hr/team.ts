/**
 * R3b manager views: a manager sees ONLY their direct reports (employee_profile.manager_id = manager's user id,
 * same tenant). Every query here is scoped by that relation server-side; nothing takes a report list from the client.
 */
import { DEFAULT_TENANT, UserError } from '../../api/types';
import { matchesAudience, notify } from './hr';
import { appendAudit } from '../audit';
import { effectiveStatus } from '../governance/exceptions';

type Sql = any;
const T = (t?: string | null) => t || DEFAULT_TENANT;
const iso = (d: any) => (d == null ? null : String(d instanceof Date ? d.toISOString() : d).slice(0, 10));

export interface Report { user_id: string; email: string | null; display_name: string | null; department: string | null; jurisdiction: string | null; role: string | null }
export type AckState = 'acknowledged' | 'opened' | 'pending' | 'overdue';

/** Pure: same status rule as the admin campaign dashboard (common/hr/acks.ts campaignStatus). */
export function ackState(a: { acknowledged_at?: any; opened_at?: any } | undefined, due: string | null, today: string): AckState {
    if (a?.acknowledged_at) return 'acknowledged';
    if (due && today > due) return 'overdue';
    return a?.opened_at ? 'opened' : 'pending';
}

/** Managers = profile role 'Manager' (set by HR admin / HRIS sync) or HR admins. */
export async function assertManager(sql: Sql, tenantId: string | null | undefined, userId: string, isHrAdmin = false) {
    if (isHrAdmin) return;
    const [p] = await sql`SELECT role FROM employee_profile WHERE user_id = ${userId} AND tenant_id = ${T(tenantId)}`;
    if (String(p?.role ?? '').toLowerCase() !== 'manager') throw new UserError('Forbidden: managers only');
}

export async function directReports(sql: Sql, tenantId: string | null | undefined, managerId: string): Promise<Report[]> {
    return sql`SELECT user_id, email, display_name, department, jurisdiction, role FROM employee_profile
               WHERE tenant_id = ${T(tenantId)} AND manager_id = ${managerId} ORDER BY coalesce(display_name, email, user_id)`;
}

/** Throws unless `userId` is a direct report of `managerId` in this tenant. */
export async function assertDirectReport(sql: Sql, tenantId: string | null | undefined, managerId: string, userId: string) {
    const [r] = await sql`SELECT 1 FROM employee_profile WHERE tenant_id = ${T(tenantId)} AND user_id = ${userId} AND manager_id = ${managerId}`;
    if (!r) throw new UserError('Forbidden: not your direct report');
}

/** Pure: build per-campaign rows for the given reports. */
export function teamAckMatrix(campaigns: any[], reports: Report[], acks: { version_id: string; user_id: string; opened_at?: any; acknowledged_at?: any }[], today: string) {
    const key = (v: string, u: string) => `${v}|${u}`;
    const byKey = new Map(acks.map((a) => [key(a.version_id, a.user_id), a]));
    return campaigns.map((c) => {
        const due = iso(c.due_date);
        const members = reports.filter((r) => matchesAudience(r, c.audience ?? {}));
        const rows = members.map((r) => {
            const a: any = byKey.get(key(c.version_id, r.user_id));
            return { userId: r.user_id, email: r.email, displayName: r.display_name, status: ackState(a, due, today),
                openedAt: a?.opened_at ?? null, acknowledgedAt: a?.acknowledged_at ?? null };
        });
        const acknowledged = rows.filter((r) => r.status === 'acknowledged').length;
        return { id: c.id, title: c.title, documentTitle: c.doc_title ?? null, dueDate: due, total: rows.length, acknowledged,
            overdue: rows.filter((r) => r.status === 'overdue').length,
            completion: rows.length ? Math.round((acknowledged / rows.length) * 100) : 100, rows };
    }).filter((c) => c.total > 0);
}

export async function teamOverview(sql: Sql, tenantId: string | null | undefined, managerId: string, today = new Date().toISOString().slice(0, 10)) {
    const t = T(tenantId);
    const reports = await directReports(sql, t, managerId);
    if (!reports.length) return { reports: [], campaigns: [], overdue: [], exceptions: [] };
    const ids = reports.map((r) => r.user_id);
    const campaigns = await sql`SELECT c.id, c.title, c.version_id, c.audience, c.due_date, d.title AS doc_title
        FROM ack_campaign c JOIN policy_document d ON d.id = c.document_id
        WHERE c.tenant_id = ${t} AND c.status = 'active' ORDER BY c.due_date NULLS LAST, c.created_at DESC`;
    const acks = campaigns.length ? await sql`SELECT version_id, user_id, opened_at, acknowledged_at FROM policy_acknowledgement
        WHERE tenant_id = ${t} AND user_id = ANY(${ids}::text[]) AND version_id = ANY(${campaigns.map((c: any) => c.version_id)}::uuid[])` : [];
    const matrix = teamAckMatrix(campaigns, reports, acks, today);
    const overdue = matrix.flatMap((c) => c.rows.filter((r) => r.status === 'overdue')
        .map((r) => ({ campaignId: c.id, campaignTitle: c.title, dueDate: c.dueDate, userId: r.userId, email: r.email, displayName: r.displayName })));
    const ex = await sql`SELECT e.id, e.requester_id AS "requesterId", e.requester_email AS "requesterEmail", d.title AS "documentTitle",
            e.scope, e.risk_rating AS "riskRating", e.status, e.expires_at AS "expiresAt", e.created_at AS "createdAt"
        FROM policy_exception e JOIN policy_document d ON d.id = e.document_id
        WHERE e.tenant_id = ${t} AND e.requester_id = ANY(${ids}::text[]) ORDER BY e.created_at DESC LIMIT 200`;
    const exceptions = ex.map((r: any) => ({ ...r, status: effectiveStatus(r.status, r.expiresAt) }));
    const pending = new Map<string, number>();
    for (const c of matrix) for (const r of c.rows) if (r.status !== 'acknowledged') pending.set(r.userId, (pending.get(r.userId) ?? 0) + 1);
    return {
        reports: reports.map((r) => ({ userId: r.user_id, email: r.email, displayName: r.display_name, department: r.department,
            jurisdiction: r.jurisdiction, outstandingAcks: pending.get(r.user_id) ?? 0 })),
        campaigns: matrix, overdue, exceptions,
    };
}

/**
 * Manager-sent reminder for outstanding acknowledgements of ONE campaign: to one report (userId) or to all of the
 * manager's outstanding reports. At most one manager reminder per report per campaign per day (dedupe key).
 */
export async function sendTeamReminder(sql: Sql, tenantId: string | null | undefined, manager: { userId: string; email?: string | null },
    p: { campaignId: string; userId?: string | null }, today = new Date().toISOString().slice(0, 10)) {
    const t = T(tenantId);
    if (!p.campaignId) throw new UserError('campaignId is required');
    if (p.userId) await assertDirectReport(sql, t, manager.userId, p.userId);
    const [c] = await sql`SELECT id, title, version_id, audience, due_date, status FROM ack_campaign WHERE id = ${p.campaignId} AND tenant_id = ${t}`;
    if (!c) throw new UserError('Campaign not found');
    if (c.status !== 'active') throw new UserError('This acknowledgement campaign is closed');
    const reports = (await directReports(sql, t, manager.userId)).filter((r) => !p.userId || r.user_id === p.userId);
    const [m] = teamAckMatrix([c], reports, reports.length ? await sql`SELECT version_id, user_id, opened_at, acknowledged_at
        FROM policy_acknowledgement WHERE tenant_id = ${t} AND version_id = ${c.version_id} AND user_id = ANY(${reports.map((r) => r.user_id)}::text[])` : [], today);
    const targets = (m?.rows ?? []).filter((r) => r.status !== 'acknowledged');
    if (p.userId && !targets.length) throw new UserError('Nothing to remind: this person has acknowledged or is not in the campaign audience');
    let sent = 0;
    for (const r of targets) {
        const id = await notify(sql, { tenantId: t, userId: r.userId, kind: 'ack_reminder',
            title: `Your manager asked you to acknowledge: ${c.title}`, body: m.dueDate ? `Due ${m.dueDate}` : null,
            link: `#acknowledgements?campaign=${c.id}`, dedupeKey: `mgrrem:${c.id}:${r.userId}:${today}` });
        if (id) sent++;
    }
    await appendAudit(sql, { tenantId: t, actor: manager.email ?? manager.userId, action: 'team.reminder', entityType: 'ack_campaign', entityId: c.id,
        data: { targets: targets.map((r) => r.userId), sent } });
    return { sent, targeted: targets.length };
}

/* ----------------------------- manager guidance ----------------------------- */

/** Current (in-force today) text of clauses tagged audience 'manager' in this tenant. */
export async function managerGuide(sql: Sql, tenantId: string | null | undefined, today = new Date().toISOString().slice(0, 10)) {
    return sql`SELECT cv.clause_id AS "clauseId", coalesce(cv.eid, cl.eid) AS eid, cv.num, cv.heading, cv.text,
                      d.id AS "documentId", d.title AS "documentTitle", pv.version_label AS "versionLabel"
               FROM clause_audience_tag tg
               JOIN clause cl ON cl.id = tg.clause_id
               JOIN policy_document d ON d.id = cl.document_id AND d.tenant_id = ${T(tenantId)} AND d.archived_at IS NULL
               JOIN clauses_as_of(${today}::date) cv ON cv.clause_id = tg.clause_id
               JOIN policy_version pv ON pv.id = cv.policy_version_id
               WHERE tg.tenant_id = ${T(tenantId)} AND tg.audience = 'manager'
               ORDER BY d.title, cv.ordinal`;
}

export async function setClauseAudience(sql: Sql, tenantId: string | null | undefined, actor: string, p: { clauseId: string; audience?: string; on: boolean }) {
    const t = T(tenantId);
    const audience = p.audience ?? 'manager';
    if (audience !== 'manager') throw new UserError('unsupported audience');
    if (!p.clauseId) throw new UserError('clauseId is required');
    const [cl] = await sql`SELECT cl.id FROM clause cl JOIN policy_document d ON d.id = cl.document_id WHERE cl.id = ${p.clauseId} AND d.tenant_id = ${t}`;
    if (!cl) throw new UserError('Clause not found');
    if (p.on) await sql`INSERT INTO clause_audience_tag (tenant_id, clause_id, audience, created_by) VALUES (${t}, ${p.clauseId}, ${audience}, ${actor})
                        ON CONFLICT DO NOTHING`;
    else await sql`DELETE FROM clause_audience_tag WHERE tenant_id = ${t} AND clause_id = ${p.clauseId} AND audience = ${audience}`;
    await appendAudit(sql, { tenantId: t, actor, action: p.on ? 'clause.audience_tagged' : 'clause.audience_untagged', entityType: 'clause', entityId: p.clauseId, data: { audience } });
    return { clauseId: p.clauseId, audience, on: !!p.on };
}

export async function clauseAudienceTags(sql: Sql, tenantId: string | null | undefined, documentId: string) {
    const rows = await sql`SELECT tg.clause_id AS "clauseId", tg.audience FROM clause_audience_tag tg JOIN clause cl ON cl.id = tg.clause_id
                           WHERE tg.tenant_id = ${T(tenantId)} AND cl.document_id = ${documentId}`;
    return rows;
}
