/** R2 HR essentials actions: chat privacy notice, notifications, acknowledgements, change notices, HR settings. */
import { getSql } from '../../common/db';
import { requireAuth, requireHrAdmin, isHrAdmin, tenantOf, UserError, type ActionHandler } from '../types';
import { appendAudit } from '../../common/audit';
import { contentHash } from '../../common/lifecycle/workflow';
import { loadHrSettings, CHAT_NOTICE_VERSION, DEFAULT_DISCLAIMER } from '../../common/hr/hr';
import { myAcks, openAck, markReadToEnd, acknowledge, campaignStatus, campaignCsv, createCampaign, sendAckReminders } from '../../common/hr/acks';

const HR_KEYS: Record<string, (v: any) => unknown> = {
    hr_contact: (v) => String(v ?? '').trim().slice(0, 500),
    ethics_hotline: (v) => String(v ?? '').trim().slice(0, 500),
    notice_period_days: (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 365) throw new UserError('notice_period_days must be 0-365'); return n; },
    ack_reminder_days: (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 60) throw new UserError('ack_reminder_days must be 1-60'); return n; },
    hr_requires_legal: (v) => v !== false,
    sensitive_llm_check: (v) => v !== false,
    hr_extra_review_roles: (v) => {
        const arr = Array.isArray(v) ? v : String(v ?? '').split(',');
        const out = arr.map((r) => String(r).trim().toLowerCase()).filter(Boolean);
        if (out.some((r) => !/^[a-z][a-z0-9_-]{1,39}$/.test(r))) throw new UserError('hr_extra_review_roles: use simple role keys like payroll, labor_relations');
        return [...new Set(out)];
    },
};

export const actions: Record<string, ActionHandler> = {
    /* ---------------- chat privacy notice ---------------- */

    /** Everything the pre-chat notice needs: retention days, who can see logs, contacts, acceptance state. */
    'privacy.status': async (_p, ctx) => {
        requireAuth(ctx);
        const sql: any = getSql();
        const s = await loadHrSettings(sql, tenantOf(ctx));
        const [a] = await sql`SELECT accepted_at FROM chat_notice_acceptance
                              WHERE tenant_id = ${tenantOf(ctx)} AND user_id = ${ctx.userId} AND notice_version = ${CHAT_NOTICE_VERSION}`;
        return {
            version: CHAT_NOTICE_VERSION, retentionDays: s.qaRetentionDays, hrContact: s.hrContact, ethicsHotline: s.ethicsHotline,
            accepted: !!a, acceptedAt: a?.accepted_at ?? null, disclaimer: DEFAULT_DISCLAIMER,
            visibleTo: 'HR administrators can review chat logs; your name is hidden (shown as a pseudonym) unless your question becomes an HR ticket. Every access to the logs is itself recorded.',
        };
    },

    'privacy.accept': async (p, ctx) => {
        requireAuth(ctx);
        if (Number(p?.version ?? CHAT_NOTICE_VERSION) !== CHAT_NOTICE_VERSION) throw new UserError('The privacy notice has changed; please review the new version');
        const sql: any = getSql();
        const s = await loadHrSettings(sql, tenantOf(ctx));
        await sql`INSERT INTO chat_notice_acceptance (tenant_id, user_id, notice_version, retention_days)
                  VALUES (${tenantOf(ctx)}, ${ctx.userId}, ${CHAT_NOTICE_VERSION}, ${s.qaRetentionDays})
                  ON CONFLICT (tenant_id, user_id, notice_version) DO NOTHING`;
        await appendAudit(sql, { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'privacy.accepted', entityType: 'chat_notice', entityId: String(CHAT_NOTICE_VERSION),
            data: { retentionDays: s.qaRetentionDays } });
        return { accepted: true, version: CHAT_NOTICE_VERSION };
    },

    /* ---------------- notifications ---------------- */

    'notifications.list': async (p, ctx) => {
        requireAuth(ctx);
        const limit = Math.min(Math.max(Number(p?.limit) || 30, 1), 100);
        return getSql()`
            SELECT n.id, n.kind, n.title, n.body, n.link, n.created_at, (r.read_at IS NOT NULL) AS read
            FROM notification n LEFT JOIN notification_read r ON r.notification_id = n.id AND r.user_id = ${ctx.userId}
            WHERE n.tenant_id = ${tenantOf(ctx)} AND (n.user_id = ${ctx.userId} OR n.user_id IS NULL)
            ORDER BY n.created_at DESC LIMIT ${limit}`;
    },

    'notifications.markRead': async (p, ctx) => {
        requireAuth(ctx);
        const sql: any = getSql();
        const ids: string[] = p?.all ? (await sql`SELECT n.id FROM notification n WHERE n.tenant_id = ${tenantOf(ctx)} AND (n.user_id = ${ctx.userId} OR n.user_id IS NULL)
                                                   AND NOT EXISTS (SELECT 1 FROM notification_read r WHERE r.notification_id = n.id AND r.user_id = ${ctx.userId})`).map((r: any) => r.id)
            : (Array.isArray(p?.ids) ? p.ids : [p?.id]).filter(Boolean).map(String);
        if (!ids.length) return { marked: 0 };
        const r = await sql`INSERT INTO notification_read (tenant_id, notification_id, user_id)
                            SELECT n.tenant_id, n.id, ${ctx.userId} FROM notification n
                            WHERE n.id::text = ANY(${ids}::text[]) AND n.tenant_id = ${tenantOf(ctx)} AND (n.user_id = ${ctx.userId} OR n.user_id IS NULL)
                            ON CONFLICT DO NOTHING RETURNING notification_id`;
        return { marked: r.length };
    },

    /* ---------------- acknowledgements (employee) ---------------- */

    'acks.mine': async (_p, ctx) => { requireAuth(ctx); return myAcks(getSql(), tenantOf(ctx), ctx.userId); },

    'acks.open': async (p, ctx) => {
        requireAuth(ctx);
        if (!p?.campaignId) throw new UserError('campaignId required');
        return openAck(getSql(), tenantOf(ctx), p.campaignId, { userId: ctx.userId, email: ctx.email });
    },

    'acks.readToEnd': async (p, ctx) => {
        requireAuth(ctx);
        if (!p?.campaignId) throw new UserError('campaignId required');
        return markReadToEnd(getSql(), tenantOf(ctx), p.campaignId, ctx.userId);
    },

    'acks.acknowledge': async (p, ctx) => {
        requireAuth(ctx);
        if (!p?.campaignId) throw new UserError('campaignId required');
        const sql: any = getSql();
        const r: any = await acknowledge(sql, tenantOf(ctx), p.campaignId, ctx.userId, (v) => contentHash(sql, v));
        if (!r.already) await appendAudit(sql, { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'policy.acknowledged', entityType: 'version', entityId: r.versionId,
            data: { campaignId: p.campaignId, contentHash: r.contentHash } });
        return r;
    },

    /* ---------------- acknowledgements (HR admin) ---------------- */

    'acks.listCampaigns': async (_p, ctx) => {
        requireHrAdmin(ctx);
        const sql: any = getSql();
        const rows = await sql`
            SELECT c.id, c.title, c.document_id, c.version_id, c.audience, c.due_date::text AS due_date, c.status, c.created_by, c.created_at,
                   d.title AS doc_title, pv.version_label,
                   (SELECT count(*)::int FROM policy_acknowledgement a WHERE a.tenant_id = c.tenant_id AND a.version_id = c.version_id AND a.acknowledged_at IS NOT NULL) AS acknowledged
            FROM ack_campaign c JOIN policy_document d ON d.id = c.document_id JOIN policy_version pv ON pv.id = c.version_id
            WHERE c.tenant_id = ${tenantOf(ctx)} ORDER BY c.created_at DESC LIMIT 200`;
        return rows;
    },

    'acks.createCampaign': async (p, ctx) => {
        requireHrAdmin(ctx);
        if (!p?.versionId) throw new UserError('versionId required');
        const sql: any = getSql();
        const r = await createCampaign(sql, tenantOf(ctx), p, ctx.userId);
        await appendAudit(sql, { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'ack_campaign.created', entityType: 'ack_campaign', entityId: r.id,
            data: { versionId: p.versionId, audience: r.audience, dueDate: p.dueDate ?? null } });
        return r;
    },

    'acks.closeCampaign': async (p, ctx) => {
        requireHrAdmin(ctx);
        const sql: any = getSql();
        const r = await sql`UPDATE ack_campaign SET status = 'closed', closed_at = now() WHERE id = ${p?.id} AND tenant_id = ${tenantOf(ctx)} AND status = 'active' RETURNING id`;
        if (!r.length) throw new UserError('Campaign not found or already closed');
        await appendAudit(sql, { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'ack_campaign.closed', entityType: 'ack_campaign', entityId: p.id });
        return { closed: true };
    },

    'acks.campaignStatus': async (p, ctx) => {
        requireHrAdmin(ctx);
        if (!p?.id) throw new UserError('id required');
        return campaignStatus(getSql(), tenantOf(ctx), p.id);
    },

    'acks.exportCsv': async (p, ctx) => {
        requireHrAdmin(ctx);
        if (!p?.id) throw new UserError('id required');
        const sql: any = getSql();
        const st = await campaignStatus(sql, tenantOf(ctx), p.id);
        await appendAudit(sql, { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'ack_campaign.exported', entityType: 'ack_campaign', entityId: p.id, data: { rows: st.rows.length } });
        return { filename: `acknowledgements-${String(st.campaign.title).replace(/[^\w.-]+/g, '_').slice(0, 60)}.csv`, csv: campaignCsv(st.rows) };
    },

    'acks.sendReminders': async (_p, ctx) => { requireHrAdmin(ctx); return sendAckReminders(getSql(), tenantOf(ctx)); },

    /* ---------------- change notices ---------------- */

    'changes.list': async (p, ctx) => {
        requireAuth(ctx);
        const limit = Math.min(Math.max(Number(p?.limit) || 50, 1), 200);
        return getSql()`
            SELECT n.id, n.document_id, n.version_id, n.summary, n.effective_from::text AS effective_from, n.notice_days, n.created_at,
                   (n.waiver_override IS NOT NULL) AS notice_waived, d.title, pv.version_label
            FROM change_notice n JOIN policy_document d ON d.id = n.document_id JOIN policy_version pv ON pv.id = n.version_id
            WHERE n.tenant_id = ${tenantOf(ctx)} ORDER BY n.created_at DESC LIMIT ${limit}`;
    },

    /* ---------------- HR settings ---------------- */

    'hr.getSettings': async (_p, ctx) => {
        requireAuth(ctx);
        const s = await loadHrSettings(getSql(), tenantOf(ctx));
        // Contacts are public to employees; routing knobs are HR-admin only.
        return isHrAdmin(ctx) ? s : { hrContact: s.hrContact, ethicsHotline: s.ethicsHotline, qaRetentionDays: s.qaRetentionDays };
    },

    'hr.saveSettings': async (p, ctx) => {
        requireHrAdmin(ctx);
        const sql: any = getSql();
        const changed: Record<string, unknown> = {};
        for (const [k, norm] of Object.entries(HR_KEYS)) {
            if (!(k in (p ?? {}))) continue;
            const v = norm(p[k]);
            await sql`INSERT INTO review_setting (tenant_id, key, value) VALUES (${tenantOf(ctx)}, ${k}, ${JSON.stringify(v)}::jsonb)
                      ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value`;
            changed[k] = v;
        }
        if (!Object.keys(changed).length) throw new UserError('No HR settings supplied');
        await appendAudit(sql, { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'setting.changed', entityType: 'setting', entityId: 'hr', data: changed });
        return loadHrSettings(sql, tenantOf(ctx));
    },
};
