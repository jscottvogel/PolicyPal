/** Review settings: compliance areas, reviewers (in-app table), approval chains, routing options, per-policy overrides. */
import { getSql } from '../../common/db';
import { requireAdmin, requireAuth, requireHrAdmin, UserError, type ActionHandler } from '../types';
import { TIERS, validateStages, analyzeVersion, reviewerStatus, type Tier } from '../../common/lifecycle/review-routing';

const KEY = /^[a-z][a-z0-9_-]{1,39}$/;
const strArr = (v: unknown) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((s) => String(s).trim()).filter(Boolean);
const SETTING_KEYS = new Set(['critical_area_threshold', 'auto_publish', 'ai_draft_extra_stages', 'tone_threshold', 'review_overdue_days', 'tone_sweep_cap', 'qa_retention_days']);
/** Settings HR admins (not only Admins) may change. */
const HR_SETTING_KEYS = new Set(['qa_retention_days']);
const NUMERIC: Record<string, [number, number]> = { tone_threshold: [0, 100], review_overdue_days: [30, 1825], tone_sweep_cap: [0, 200], qa_retention_days: [1, 3650] };

export const actions: Record<string, ActionHandler> = {
    /** Everything the Settings page needs in one call. */
    'settings.get': async (_p, ctx) => {
        requireAdmin(ctx);
        const sql: any = getSql();
        const [areas, reviewers, chains, settings, people] = await Promise.all([
            sql`SELECT key, name, description, scf_domains AS "scfDomains", frameworks, high_risk AS "highRisk", enabled, sort FROM compliance_area ORDER BY sort, key`,
            sql`SELECT id, scope, area_key AS "areaKey", user_id AS "userId", email, created_at AS "createdAt" FROM area_reviewer ORDER BY scope, area_key, email`,
            sql`SELECT tier, stages, updated_by AS "updatedBy", updated_at AS "updatedAt" FROM approval_chain_template`,
            sql`SELECT key, value FROM review_setting`,
            sql`SELECT user_id AS "userId", email, role, department FROM employee_profile ORDER BY email NULLS LAST LIMIT 500`,
        ]);
        chains.sort((a: any, b: any) => TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier));
        return { areas, reviewers, chains, settings: Object.fromEntries(settings.map((s: any) => [s.key, s.value])), people, tiers: TIERS };
    },

    'settings.listAreas': async (_p, ctx) => {
        requireAuth(ctx);
        return getSql()`SELECT key, name, scf_domains AS "scfDomains", frameworks, high_risk AS "highRisk", enabled FROM compliance_area ORDER BY sort, key`;
    },

    'settings.upsertArea': async (p, ctx) => {
        requireAdmin(ctx);
        const key = String(p?.key ?? '').trim().toLowerCase();
        if (!KEY.test(key)) throw new Error('key must be 2-40 chars: lowercase letters, digits, - or _');
        if (!String(p?.name ?? '').trim()) throw new Error('name required');
        const doms = strArr(p.scfDomains).map((d) => d.toUpperCase());
        const fws = strArr(p.frameworks).map((f) => f.toLowerCase());
        await getSql()`
            INSERT INTO compliance_area (key, name, description, scf_domains, frameworks, high_risk, enabled, sort)
            VALUES (${key}, ${p.name.trim()}, ${p.description ?? null}, ${doms}::text[], ${fws}::text[], ${!!p.highRisk}, ${p.enabled !== false}, ${Number(p.sort) || 0})
            ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, scf_domains = EXCLUDED.scf_domains,
                frameworks = EXCLUDED.frameworks, high_risk = EXCLUDED.high_risk, enabled = EXCLUDED.enabled, sort = EXCLUDED.sort`;
        return { key };
    },

    'settings.deleteArea': async (p, ctx) => {
        requireAdmin(ctx);
        const sql: any = getSql();
        await sql`DELETE FROM area_reviewer WHERE scope = 'area' AND area_key = ${p?.key}`;
        await sql`DELETE FROM compliance_area WHERE key = ${p?.key}`;
        return {};
    },

    'settings.addReviewer': async (p, ctx) => {
        requireAdmin(ctx);
        const scope = p?.scope === 'role' ? 'role' : 'area';
        const areaKey = String(p?.areaKey ?? '').trim().toLowerCase();
        if (!KEY.test(areaKey)) throw new Error('areaKey (area or role key) required');
        const userId = p?.userId?.trim() || null;
        const email = p?.email?.trim().toLowerCase() || null;
        if (!userId && !email) throw new Error('userId or email required');
        if (email && !/^[^@\s]+@[^@\s]+$/.test(email)) throw new Error('invalid email');
        const sql: any = getSql();
        if (scope === 'area' && !(await sql`SELECT 1 FROM compliance_area WHERE key = ${areaKey}`).length) throw new Error(`Unknown area ${areaKey}`);
        const [r] = await sql`INSERT INTO area_reviewer (scope, area_key, user_id, email) VALUES (${scope}, ${areaKey}, ${userId}, ${email})
                              ON CONFLICT DO NOTHING RETURNING id`;
        return { id: r?.id ?? null };
    },

    'settings.removeReviewer': async (p, ctx) => {
        requireAdmin(ctx);
        await getSql()`DELETE FROM area_reviewer WHERE id = ${p?.id}`;
        return {};
    },

    'settings.upsertChain': async (p, ctx) => {
        requireAdmin(ctx);
        const tier = p?.tier as Tier;
        if (!TIERS.includes(tier)) throw new Error(`tier must be one of ${TIERS.join(', ')}`);
        const stages = validateStages(p.stages);
        await getSql()`INSERT INTO approval_chain_template (tier, stages, updated_by, updated_at)
                       VALUES (${tier}, ${JSON.stringify(stages)}::jsonb, ${ctx.email ?? ctx.userId}, now())
                       ON CONFLICT (tier) DO UPDATE SET stages = EXCLUDED.stages, updated_by = EXCLUDED.updated_by, updated_at = now()`;
        return { tier, stages };
    },

    'settings.set': async (p, ctx) => {
        if (HR_SETTING_KEYS.has(p?.key)) requireHrAdmin(ctx); else requireAdmin(ctx);
        if (!SETTING_KEYS.has(p?.key)) throw new UserError(`Unknown setting ${p?.key}`);
        if (NUMERIC[p.key]) {
            const n = Number(p.value), [lo, hi] = NUMERIC[p.key];
            if (!Number.isFinite(n) || n < lo || n > hi) throw new UserError(`${p.key} must be between ${lo} and ${hi}`);
        }
        if (p.key === 'ai_draft_extra_stages' && p.value === false) {
            // AI drafts always get Tone & Style + Legal stages; turning that off is an admin decision on the record.
            if (!String(p.reason ?? '').trim()) throw new Error('A reason is required to stop adding review stages to AI drafts');
            await getSql()`INSERT INTO review_setting (key, value, updated_at)
                           VALUES ('ai_draft_extra_stages_waiver', ${JSON.stringify({ reason: String(p.reason).trim(), by: ctx.email ?? ctx.userId, at: new Date().toISOString() })}::jsonb, now())
                           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
            console.warn('ai_draft_extra_stages disabled', ctx.userId, p.reason);
        }
        await getSql()`INSERT INTO review_setting (key, value, updated_at) VALUES (${p.key}, ${JSON.stringify(p.value)}::jsonb, now())
                       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
        return {};
    },

    /** Policy-level routing info: system sensitivity, admin override, owner, areas. */
    'settings.getPolicyRouting': async (p, ctx) => {
        requireAuth(ctx);
        if (!p?.documentId) throw new UserError('documentId required');
        if (!ctx.isAdmin && !(await reviewerStatus(getSql(), { userId: ctx.userId, email: ctx.email })).isReviewer)
            throw new UserError('Forbidden: admins and reviewers only');
        const [d] = await getSql()`SELECT id, title, sensitivity, sensitivity_override AS "sensitivityOverride", sensitivity_reason AS "sensitivityReason",
                                          owner_id AS "ownerId", owner, areas FROM policy_document WHERE id = ${p.documentId}`;
        return d ?? null;
    },

    /** Admin override of the system-derived sensitivity (reason required). Pass tier=null to clear. */
    'settings.setSensitivity': async (p, ctx) => {
        requireAdmin(ctx);
        const sql: any = getSql();
        const tier = p?.tier ?? null;
        if (tier && !TIERS.includes(tier)) throw new Error(`tier must be one of ${TIERS.join(', ')}`);
        if (tier && !String(p?.reason ?? '').trim()) throw new Error('A reason is required to override sensitivity');
        await sql`UPDATE policy_document SET sensitivity_override = ${tier}, sensitivity_reason = ${tier ? p.reason.trim() : null} WHERE id = ${p.documentId}`;
        const [v] = await sql`SELECT id FROM policy_version WHERE document_id = ${p.documentId} ORDER BY created_at DESC LIMIT 1`;
        if (v) await sql`INSERT INTO version_event (policy_version_id, event, actor, comment)
                         VALUES (${v.id}, 'sensitivity_override', ${ctx.userId}, ${tier ? `${tier}: ${p.reason.trim()}` : 'cleared'})`;
        return {};
    },

    'settings.setOwner': async (p, ctx) => {
        requireAdmin(ctx);
        await getSql()`UPDATE policy_document SET owner_id = ${p?.ownerId?.trim() || null} WHERE id = ${p?.documentId}`;
        return {};
    },

    /** Recompute suggested areas/sensitivity for a version without submitting. */
    'settings.analyze': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.versionId) throw new Error('versionId required');
        return analyzeVersion(getSql(), p.versionId);
    },

    /** HR admin: Q&A retention (days) used by the nightly purge. */
    'settings.getQaRetention': async (_p, ctx) => {
        requireHrAdmin(ctx);
        const [r] = await getSql()`SELECT value FROM review_setting WHERE key = 'qa_retention_days'`;
        return { days: Number(r?.value ?? 90) || 90 };
    },
};
