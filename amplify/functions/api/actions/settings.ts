/** Review settings: compliance areas, reviewers (in-app table), approval chains, routing options, per-policy overrides. */
import { getSql, withTx } from '../../common/db';
import { requireAdmin, requireAuth, requireHrAdmin, tenantOf, UserError, type ActionHandler } from '../types';
import { TIERS, validateStages, analyzeVersion, reviewerStatus, type Tier } from '../../common/lifecycle/review-routing';
import { appendAudit, recordVersionEvent } from '../../common/audit';
import { consumeOverride } from '../../common/lifecycle/overrides';

const KEY = /^[a-z][a-z0-9_-]{1,39}$/;
const strArr = (v: unknown) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((s) => String(s).trim()).filter(Boolean);
const SETTING_KEYS = new Set(['critical_area_threshold', 'auto_publish', 'ai_draft_extra_stages', 'tone_threshold', 'review_overdue_days',
    'tone_sweep_cap', 'qa_retention_days', 'allow_self_approval']);
/** Settings HR admins (not only Admins) may change. */
const HR_SETTING_KEYS = new Set(['qa_retention_days']);
/** Settings that weaken controls: a reason is required and they are flagged on the scorecard. */
const WEAKENING: Record<string, unknown> = { allow_self_approval: true, ai_draft_extra_stages: false };
const NUMERIC: Record<string, [number, number]> = { tone_threshold: [0, 100], review_overdue_days: [30, 1825], tone_sweep_cap: [0, 200], qa_retention_days: [1, 3650] };
const rank = (t: string | null | undefined) => TIERS.indexOf((t ?? 'standard') as Tier);

export const actions: Record<string, ActionHandler> = {
    /** Everything the Settings page needs in one call. */
    'settings.get': async (_p, ctx) => {
        requireAdmin(ctx);
        const sql: any = getSql();
        const t = tenantOf(ctx);
        const [areas, reviewers, chains, settings, people] = await Promise.all([
            sql`SELECT key, name, description, scf_domains AS "scfDomains", frameworks, high_risk AS "highRisk", enabled, sort FROM compliance_area WHERE tenant_id = ${t} ORDER BY sort, key`,
            sql`SELECT id, scope, area_key AS "areaKey", user_id AS "userId", email, created_at AS "createdAt" FROM area_reviewer WHERE tenant_id = ${t} ORDER BY scope, area_key, email`,
            sql`SELECT tier, stages, updated_by AS "updatedBy", updated_at AS "updatedAt" FROM approval_chain_template WHERE tenant_id = ${t}`,
            sql`SELECT key, value FROM review_setting WHERE tenant_id = ${t}`,
            sql`SELECT user_id AS "userId", email, role, department FROM employee_profile WHERE tenant_id = ${t} ORDER BY email NULLS LAST LIMIT 500`,
        ]);
        chains.sort((a: any, b: any) => TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier));
        return { areas, reviewers, chains, settings: Object.fromEntries(settings.map((s: any) => [s.key, s.value])), people, tiers: TIERS };
    },

    'settings.listAreas': async (_p, ctx) => {
        requireAuth(ctx);
        return getSql()`SELECT key, name, scf_domains AS "scfDomains", frameworks, high_risk AS "highRisk", enabled FROM compliance_area
                        WHERE tenant_id = ${tenantOf(ctx)} ORDER BY sort, key`;
    },

    'settings.upsertArea': async (p, ctx) => {
        requireAdmin(ctx);
        const key = String(p?.key ?? '').trim().toLowerCase();
        if (!KEY.test(key)) throw new UserError('key must be 2-40 chars: lowercase letters, digits, - or _');
        if (!String(p?.name ?? '').trim()) throw new UserError('name required');
        const doms = strArr(p.scfDomains).map((d) => d.toUpperCase());
        const fws = strArr(p.frameworks).map((f) => f.toLowerCase());
        const sql: any = getSql();
        const t = tenantOf(ctx);
        await sql`
            INSERT INTO compliance_area (tenant_id, key, name, description, scf_domains, frameworks, high_risk, enabled, sort)
            VALUES (${t}, ${key}, ${p.name.trim()}, ${p.description ?? null}, ${doms}::text[], ${fws}::text[], ${!!p.highRisk}, ${p.enabled !== false}, ${Number(p.sort) || 0})
            ON CONFLICT (tenant_id, key) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, scf_domains = EXCLUDED.scf_domains,
                frameworks = EXCLUDED.frameworks, high_risk = EXCLUDED.high_risk, enabled = EXCLUDED.enabled, sort = EXCLUDED.sort`;
        await appendAudit(sql, { tenantId: t, actor: ctx.userId, action: 'settings.upsertArea', entityType: 'compliance_area', entityId: key,
            data: { name: p.name.trim(), scfDomains: doms, frameworks: fws, highRisk: !!p.highRisk, enabled: p.enabled !== false } });
        return { key };
    },

    'settings.deleteArea': async (p, ctx) => {
        requireAdmin(ctx);
        const t = tenantOf(ctx);
        await withTx(getSql(), async (sql: any) => {
            await sql`DELETE FROM area_reviewer WHERE tenant_id = ${t} AND scope = 'area' AND area_key = ${p?.key}`;
            await sql`DELETE FROM compliance_area WHERE tenant_id = ${t} AND key = ${p?.key}`;
            await appendAudit(sql, { tenantId: t, actor: ctx.userId, action: 'settings.deleteArea', entityType: 'compliance_area', entityId: String(p?.key ?? '') });
        });
        return {};
    },

    'settings.addReviewer': async (p, ctx) => {
        requireAdmin(ctx);
        const scope = p?.scope === 'role' ? 'role' : 'area';
        const areaKey = String(p?.areaKey ?? '').trim().toLowerCase();
        if (!KEY.test(areaKey)) throw new UserError('areaKey (area or role key) required');
        const userId = p?.userId?.trim() || null;
        const email = p?.email?.trim().toLowerCase() || null;
        if (!userId && !email) throw new UserError('userId or email required');
        if (email && !/^[^@\s]+@[^@\s]+$/.test(email)) throw new UserError('invalid email');
        const sql: any = getSql();
        const t = tenantOf(ctx);
        if (scope === 'area' && !(await sql`SELECT 1 FROM compliance_area WHERE tenant_id = ${t} AND key = ${areaKey}`).length) throw new UserError(`Unknown area ${areaKey}`);
        const [r] = await sql`INSERT INTO area_reviewer (tenant_id, scope, area_key, user_id, email) VALUES (${t}, ${scope}, ${areaKey}, ${userId}, ${email})
                              ON CONFLICT DO NOTHING RETURNING id`;
        if (r) await appendAudit(sql, { tenantId: t, actor: ctx.userId, action: 'settings.addReviewer', entityType: 'area_reviewer', entityId: r.id,
            data: { scope, areaKey, userId, email } });
        return { id: r?.id ?? null };
    },

    'settings.removeReviewer': async (p, ctx) => {
        requireAdmin(ctx);
        const sql: any = getSql();
        const t = tenantOf(ctx);
        const rows = await sql`DELETE FROM area_reviewer WHERE id = ${p?.id} AND tenant_id = ${t} RETURNING scope, area_key, user_id, email`;
        if (rows.length) await appendAudit(sql, { tenantId: t, actor: ctx.userId, action: 'settings.removeReviewer', entityType: 'area_reviewer', entityId: String(p?.id), data: rows[0] });
        return {};
    },

    'settings.upsertChain': async (p, ctx) => {
        requireAdmin(ctx);
        const tier = p?.tier as Tier;
        if (!TIERS.includes(tier)) throw new UserError(`tier must be one of ${TIERS.join(', ')}`);
        const stages = validateStages(p.stages);
        const sql: any = getSql();
        const t = tenantOf(ctx);
        await sql`INSERT INTO approval_chain_template (tenant_id, tier, stages, updated_by, updated_at)
                  VALUES (${t}, ${tier}, ${JSON.stringify(stages)}::jsonb, ${ctx.email ?? ctx.userId}, now())
                  ON CONFLICT (tenant_id, tier) DO UPDATE SET stages = EXCLUDED.stages, updated_by = EXCLUDED.updated_by, updated_at = now()`;
        await appendAudit(sql, { tenantId: t, actor: ctx.userId, action: 'settings.upsertChain', entityType: 'approval_chain_template', entityId: tier, data: { stages } });
        return { tier, stages };
    },

    'settings.set': async (p, ctx) => {
        if (HR_SETTING_KEYS.has(p?.key)) requireHrAdmin(ctx); else requireAdmin(ctx);
        if (!SETTING_KEYS.has(p?.key)) throw new UserError(`Unknown setting ${p?.key}`);
        if (NUMERIC[p.key]) {
            const n = Number(p.value), [lo, hi] = NUMERIC[p.key];
            if (!Number.isFinite(n) || n < lo || n > hi) throw new UserError(`${p.key} must be between ${lo} and ${hi}`);
        }
        if (p.key in WEAKENING && typeof p.value !== 'boolean') throw new UserError(`${p.key} must be true or false`);
        const weakening = p.key in WEAKENING && p.value === WEAKENING[p.key];
        const reason = String(p.reason ?? '').trim();
        // Weakening a control is an admin decision on the record (reason required, audited, scorecard warning).
        if (weakening && !reason) throw new UserError(`A reason is required to set ${p.key} to ${p.value}`);
        const t = tenantOf(ctx);
        await withTx(getSql(), async (sql: any) => {
            if (p.key === 'ai_draft_extra_stages' && p.value === false) {
                await sql`INSERT INTO review_setting (tenant_id, key, value, updated_at)
                          VALUES (${t}, 'ai_draft_extra_stages_waiver', ${JSON.stringify({ reason, by: ctx.email ?? ctx.userId, at: new Date().toISOString() })}::jsonb, now())
                          ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
            }
            await sql`INSERT INTO review_setting (tenant_id, key, value, updated_at) VALUES (${t}, ${p.key}, ${JSON.stringify(p.value)}::jsonb, now())
                      ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
            await appendAudit(sql, { tenantId: t, actor: ctx.userId, action: 'settings.set', entityType: 'review_setting', entityId: p.key,
                data: { value: p.value, reason: reason || null, weakening } });
        });
        return {};
    },

    /** Policy-level routing info: system sensitivity, admin override, owner, areas. */
    'settings.getPolicyRouting': async (p, ctx) => {
        requireAuth(ctx);
        if (!p?.documentId) throw new UserError('documentId required');
        if (!ctx.isAdmin && !(await reviewerStatus(getSql(), { userId: ctx.userId, email: ctx.email })).isReviewer)
            throw new UserError('Forbidden: admins and reviewers only');
        const [d] = await getSql()`SELECT id, title, sensitivity, sensitivity_override AS "sensitivityOverride", sensitivity_reason AS "sensitivityReason",
                                          owner_id AS "ownerId", owner, areas FROM policy_document WHERE id = ${p.documentId} AND tenant_id = ${tenantOf(ctx)}`;
        return d ?? null;
    },

    /**
     * Admin override of the system-derived sensitivity (reason required). Pass tier=null to clear.
     * Lowering the effective tier (below the current effective tier) needs an approved
     * `sensitivity_downgrade` override from a second admin (pass overrideId).
     */
    'settings.setSensitivity': async (p, ctx) => {
        requireAdmin(ctx);
        const tier = p?.tier ?? null;
        if (tier && !TIERS.includes(tier)) throw new UserError(`tier must be one of ${TIERS.join(', ')}`);
        if (tier && !String(p?.reason ?? '').trim()) throw new UserError('A reason is required to override sensitivity');
        const t = tenantOf(ctx);
        await withTx(getSql(), async (sql: any) => {
            const [d] = await sql`SELECT id, sensitivity, sensitivity_override FROM policy_document WHERE id = ${p?.documentId} AND tenant_id = ${t} FOR UPDATE`;
            if (!d) throw new UserError('Document not found');
            const before = d.sensitivity_override ?? d.sensitivity ?? 'standard';
            const after = tier ?? d.sensitivity ?? 'standard';
            let overrideId: string | null = null;
            if (rank(after) < rank(before)) {
                const o = await consumeOverride(sql, { id: p?.overrideId, ids: p?.overrideIds, kind: 'sensitivity_downgrade', documentId: d.id }, ctx);
                if (o.params?.tier !== undefined && (o.params.tier ?? null) !== tier) throw new UserError(`Sensitivity override is for ${o.params.tier ?? 'clear'}, not ${tier ?? 'clear'}`);
                overrideId = o.id;
            }
            await sql`UPDATE policy_document SET sensitivity_override = ${tier}, sensitivity_reason = ${tier ? p.reason.trim() : null} WHERE id = ${d.id}`;
            const [v] = await sql`SELECT id FROM policy_version WHERE document_id = ${d.id} ORDER BY created_at DESC LIMIT 1`;
            const data = { before, after, override: overrideId };
            if (v) await recordVersionEvent(sql, { versionId: v.id, event: 'sensitivity_override', actor: ctx.userId,
                comment: tier ? `${tier}: ${p.reason.trim()}` : 'cleared', tenantId: t, data });
            else await appendAudit(sql, { tenantId: t, actor: ctx.userId, action: 'settings.setSensitivity', entityType: 'policy_document', entityId: d.id, data });
        });
        return {};
    },

    'settings.setOwner': async (p, ctx) => {
        requireAdmin(ctx);
        const sql: any = getSql();
        const t = tenantOf(ctx);
        const rows = await sql`UPDATE policy_document SET owner_id = ${p?.ownerId?.trim() || null} WHERE id = ${p?.documentId} AND tenant_id = ${t} RETURNING id`;
        if (!rows.length) throw new UserError('Document not found');
        await appendAudit(sql, { tenantId: t, actor: ctx.userId, action: 'settings.setOwner', entityType: 'policy_document', entityId: rows[0].id, data: { ownerId: p?.ownerId?.trim() || null } });
        return {};
    },

    /** Recompute suggested areas/sensitivity for a version without submitting. */
    'settings.analyze': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.versionId) throw new UserError('versionId required');
        return analyzeVersion(getSql(), p.versionId, true, tenantOf(ctx));
    },

    /** HR admin: Q&A retention (days) used by the nightly purge. */
    'settings.getQaRetention': async (_p, ctx) => {
        requireHrAdmin(ctx);
        const [r] = await getSql()`SELECT value FROM review_setting WHERE key = 'qa_retention_days' AND tenant_id = ${tenantOf(ctx)}`;
        return { days: Number(r?.value ?? 90) || 90 };
    },
};
