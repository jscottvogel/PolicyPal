/** Policy acknowledgement campaigns (R2): audience resolution, employee list, reading proof, reminders, CSV. */
import { DEFAULT_TENANT, UserError } from '../../api/types';
import { matchesAudience, normalizeAudience, notify, toCsv, type Audience } from './hr';

type Sql = any;
const T = (t?: string | null) => t || DEFAULT_TENANT;

export interface Member { user_id: string; email?: string | null; department?: string | null; jurisdiction?: string | null; role?: string | null }

/** Everyone in the tenant's employee directory who matches the campaign audience. */
export async function audienceMembers(sql: Sql, tenantId: string | null | undefined, audience: Audience): Promise<Member[]> {
    const rows: Member[] = await sql`SELECT user_id, email, department, jurisdiction, role FROM employee_profile WHERE tenant_id = ${T(tenantId)}`;
    return rows.filter((r) => matchesAudience(r, audience));
}

export async function myProfile(sql: Sql, tenantId: string | null | undefined, userId: string): Promise<Member> {
    const [r] = await sql`SELECT user_id, email, department, jurisdiction, role FROM employee_profile WHERE user_id = ${userId} AND tenant_id = ${T(tenantId)}`;
    return r ?? { user_id: userId };
}

/** Active campaigns that target this user, with their acknowledgement state. */
export async function myAcks(sql: Sql, tenantId: string | null | undefined, userId: string) {
    const me = await myProfile(sql, tenantId, userId);
    const rows = await sql`
        SELECT c.id, c.title, c.document_id, c.version_id, c.audience, c.due_date::text AS due_date, c.created_at,
               d.title AS doc_title, pv.version_label, pv.change_summary,
               a.opened_at, a.read_to_end_at, a.acknowledged_at
        FROM ack_campaign c JOIN policy_document d ON d.id = c.document_id JOIN policy_version pv ON pv.id = c.version_id
        LEFT JOIN policy_acknowledgement a ON a.tenant_id = c.tenant_id AND a.version_id = c.version_id AND a.user_id = ${userId}
        WHERE c.tenant_id = ${T(tenantId)} AND c.status = 'active'
        ORDER BY (a.acknowledged_at IS NOT NULL), c.due_date NULLS LAST, c.created_at DESC`;
    return rows.filter((r: any) => matchesAudience(me, r.audience)).map(({ audience: _a, ...r }: any) => r);
}

async function loadCampaign(sql: Sql, tenantId: string | null | undefined, id: string) {
    const [c] = await sql`SELECT * FROM ack_campaign WHERE id = ${id} AND tenant_id = ${T(tenantId)}`;
    if (!c) throw new UserError('Campaign not found');
    return c;
}

async function assertTargeted(sql: Sql, tenantId: string | null | undefined, c: any, userId: string) {
    if (c.status !== 'active') throw new UserError('This acknowledgement campaign is closed');
    if (!matchesAudience(await myProfile(sql, tenantId, userId), c.audience)) throw new UserError('Forbidden: this policy is not assigned to you');
}

/** Opening returns the FULL policy text (every clause, no applicability filter) and records opened_at. */
export async function openAck(sql: Sql, tenantId: string | null | undefined, campaignId: string, user: { userId: string; email?: string | null }) {
    const c = await loadCampaign(sql, tenantId, campaignId);
    await assertTargeted(sql, tenantId, c, user.userId);
    await sql`INSERT INTO policy_acknowledgement (tenant_id, version_id, document_id, campaign_id, user_id, user_email)
              VALUES (${T(tenantId)}, ${c.version_id}, ${c.document_id}, ${c.id}, ${user.userId}, ${user.email ?? null})
              ON CONFLICT (tenant_id, version_id, user_id) DO NOTHING`;
    const clauses = await sql`
        SELECT cv.clause_id AS "clauseId", coalesce(cv.eid, cl.eid) AS eid, cv.node_type AS "nodeType", cv.depth, cv.num, cv.heading, cv.text
        FROM clause_version cv JOIN clause cl ON cl.id = cv.clause_id WHERE cv.policy_version_id = ${c.version_id} ORDER BY cv.ordinal`;
    const [d] = await sql`SELECT d.title, pv.version_label, pv.change_summary FROM policy_document d JOIN policy_version pv ON pv.id = ${c.version_id} WHERE d.id = ${c.document_id}`;
    const [a] = await sql`SELECT opened_at, read_to_end_at, acknowledged_at FROM policy_acknowledgement WHERE tenant_id = ${T(tenantId)} AND version_id = ${c.version_id} AND user_id = ${user.userId}`;
    return { campaign: { id: c.id, title: c.title, dueDate: c.due_date }, versionId: c.version_id, title: d?.title, versionLabel: d?.version_label, changeSummary: d?.change_summary, clauses, ack: a };
}

export async function markReadToEnd(sql: Sql, tenantId: string | null | undefined, campaignId: string, userId: string) {
    const c = await loadCampaign(sql, tenantId, campaignId);
    const r = await sql`UPDATE policy_acknowledgement SET read_to_end_at = coalesce(read_to_end_at, now())
                        WHERE tenant_id = ${T(tenantId)} AND version_id = ${c.version_id} AND user_id = ${userId} RETURNING read_to_end_at`;
    if (!r.length) throw new UserError('Open the policy before marking it read');
    return { readToEndAt: r[0].read_to_end_at };
}

/** Acknowledge: only after the full text was opened AND scrolled to the end. Content hash pins what was acknowledged. */
export async function acknowledge(sql: Sql, tenantId: string | null | undefined, campaignId: string, userId: string, contentHash: (versionId: string) => Promise<string>) {
    const c = await loadCampaign(sql, tenantId, campaignId);
    await assertTargeted(sql, tenantId, c, userId);
    const [a] = await sql`SELECT * FROM policy_acknowledgement WHERE tenant_id = ${T(tenantId)} AND version_id = ${c.version_id} AND user_id = ${userId}`;
    if (!a) throw new UserError('Open the full policy before acknowledging it');
    if (!a.read_to_end_at) throw new UserError('Scroll to the end of the policy before acknowledging it');
    if (a.acknowledged_at) return { acknowledgedAt: a.acknowledged_at, already: true };
    const hash = await contentHash(c.version_id);
    const [r] = await sql`UPDATE policy_acknowledgement SET acknowledged_at = now(), content_hash = ${hash}, campaign_id = coalesce(campaign_id, ${c.id})
                          WHERE id = ${a.id} RETURNING acknowledged_at`;
    return { acknowledgedAt: r.acknowledged_at, contentHash: hash, versionId: c.version_id };
}

export interface CampaignRow { user_id: string; email: string | null; department: string | null; jurisdiction: string | null; opened_at: any; read_to_end_at: any; acknowledged_at: any; status: 'acknowledged' | 'opened' | 'pending' | 'overdue' }

/** Admin dashboard: per-member status and completion %. */
export async function campaignStatus(sql: Sql, tenantId: string | null | undefined, campaignId: string, today = new Date().toISOString().slice(0, 10)) {
    const c = await loadCampaign(sql, tenantId, campaignId);
    const members = await audienceMembers(sql, tenantId, c.audience);
    const acks = await sql`SELECT user_id, opened_at, read_to_end_at, acknowledged_at FROM policy_acknowledgement WHERE tenant_id = ${T(tenantId)} AND version_id = ${c.version_id}`;
    const byUser = new Map(acks.map((a: any) => [a.user_id, a]));
    const due = c.due_date ? String(c.due_date instanceof Date ? c.due_date.toISOString().slice(0, 10) : c.due_date).slice(0, 10) : null;
    const rows: CampaignRow[] = members.map((m) => {
        const a: any = byUser.get(m.user_id) ?? {};
        const status = a.acknowledged_at ? 'acknowledged' : due && today > due ? 'overdue' : a.opened_at ? 'opened' : 'pending';
        return { user_id: m.user_id, email: m.email ?? null, department: m.department ?? null, jurisdiction: m.jurisdiction ?? null,
            opened_at: a.opened_at ?? null, read_to_end_at: a.read_to_end_at ?? null, acknowledged_at: a.acknowledged_at ?? null, status };
    });
    const done = rows.filter((r) => r.status === 'acknowledged').length;
    return { campaign: { ...c, due_date: due }, total: rows.length, acknowledged: done, completion: rows.length ? Math.round((done / rows.length) * 100) : 0, rows };
}

export const campaignCsv = (rows: CampaignRow[]) => toCsv(
    ['user_id', 'email', 'department', 'jurisdiction', 'status', 'opened_at', 'read_to_end_at', 'acknowledged_at'],
    rows.map((r) => [r.user_id, r.email, r.department, r.jurisdiction, r.status, r.opened_at, r.read_to_end_at, r.acknowledged_at]),
);

export async function createCampaign(sql: Sql, tenantId: string | null | undefined, p: { versionId: string; title?: string; audience?: unknown; dueDate?: string | null }, actor: string) {
    const [v] = await sql`SELECT pv.id, pv.document_id, pv.status, pv.version_label, d.title FROM policy_version pv JOIN policy_document d ON d.id = pv.document_id
                          WHERE pv.id = ${p.versionId} AND d.tenant_id = ${T(tenantId)}`;
    if (!v) throw new UserError('Version not found');
    if (v.status !== 'published') throw new UserError('Only published versions can be sent for acknowledgement');
    if (p.dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(p.dueDate)) throw new UserError('dueDate must be YYYY-MM-DD');
    const audience = normalizeAudience(p.audience ?? {});
    const title = (p.title ?? '').trim() || `${v.title} v${v.version_label}`;
    const [c] = await sql`INSERT INTO ack_campaign (tenant_id, document_id, version_id, title, audience, due_date, created_by)
                          VALUES (${T(tenantId)}, ${v.document_id}, ${v.id}, ${title}, ${JSON.stringify(audience)}::jsonb, ${p.dueDate || null}, ${actor})
                          RETURNING id`;
    for (const m of await audienceMembers(sql, tenantId, audience)) {
        await notify(sql, { tenantId, userId: m.user_id, kind: 'ack_request', title: `Please read and acknowledge: ${title}`,
            body: p.dueDate ? `Due ${p.dueDate}` : null, link: `#acknowledgements?campaign=${c.id}`, dedupeKey: `ack:${c.id}` });
    }
    return { id: c.id as string, audience };
}

/**
 * Reminders for outstanding acknowledgements: at most one per user per campaign every `ack_reminder_days`
 * (dedupe key includes the reminder window). Runs nightly and on demand.
 */
export async function sendAckReminders(sql: Sql, tenantId?: string | null, now = new Date()) {
    const tenants: string[] = tenantId ? [tenantId] : (await sql`SELECT DISTINCT tenant_id FROM ack_campaign WHERE status = 'active'`).map((r: any) => r.tenant_id);
    let sent = 0;
    for (const t of tenants) {
        const [s] = await sql`SELECT value FROM review_setting WHERE tenant_id = ${t} AND key = 'ack_reminder_days'`;
        const every = Math.max(1, Number(s?.value) || 3);
        const window = Math.floor(now.getTime() / (every * 86400_000));
        const campaigns = await sql`SELECT id FROM ack_campaign WHERE tenant_id = ${t} AND status = 'active'`;
        for (const c of campaigns) {
            const st = await campaignStatus(sql, t, c.id, now.toISOString().slice(0, 10));
            for (const r of st.rows.filter((x) => x.status !== 'acknowledged')) {
                const id = await notify(sql, { tenantId: t, userId: r.user_id, kind: 'ack_reminder',
                    title: `${r.status === 'overdue' ? 'Overdue' : 'Reminder'}: acknowledge ${st.campaign.title}`,
                    body: st.campaign.due_date ? `Due ${st.campaign.due_date}` : null, link: `#acknowledgements?campaign=${c.id}`, dedupeKey: `ackrem:${c.id}:${window}` });
                if (id) sent++;
            }
        }
    }
    return { sent };
}
