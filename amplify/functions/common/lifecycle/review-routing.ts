/**
 * Review routing: compliance areas -> sensitivity tier -> approval chain -> staged review tasks.
 *
 * Pure helpers (buildChain, evaluateStage, deriveSensitivity, suggestAreas, canDecide, returnTarget)
 * are unit-tested; DB helpers take a neon `sql` tag.
 */
import { createHash, randomUUID } from 'crypto';
import { createRequire } from 'module';
import { recordVersionEvent, DEFAULT_TENANT } from '../audit';
import { UserError } from '../../api/types';

type Sql = any;

export type Tier = 'low' | 'standard' | 'high' | 'critical';
export const TIERS: Tier[] = ['low', 'standard', 'high', 'critical'];
export type Quorum = 'all' | 'any';
export type StageKind = 'areas' | 'roles' | 'owner';
export type Decision = 'approve' | 'changes' | 'reject';

/** `areas` on an 'areas' stage pins it to fixed area keys (e.g. ['tone']) instead of the policy's affected areas. */
export interface StageTemplate { name: string; kind: StageKind; roles?: string[]; areas?: string[]; quorum: Quorum }
export interface Slot { slot: string; label: string; assignees: string[] }
export interface ChainStage { name: string; kind: StageKind; quorum: Quorum; slots: Slot[] }
export interface AreaDef { key: string; name: string; scf_domains: string[]; frameworks: string[]; high_risk: boolean; enabled?: boolean }
export interface AreaSignal { domain: string | null; frameworks: string[] }

/** Reviewer map keys: `area:<key>` and `role:<key>`; values are user ids or emails. */
export type ReviewerMap = Record<string, string[]>;

const norm = (s: string) => s.trim().toLowerCase();

export function validateStages(stages: unknown): StageTemplate[] {
    if (!Array.isArray(stages) || !stages.length) throw new Error('A chain needs at least one stage');
    return stages.map((s: any, i) => {
        if (!s || typeof s !== 'object') throw new Error(`Stage ${i + 1} is invalid`);
        if (!['areas', 'roles', 'owner'].includes(s.kind)) throw new Error(`Stage ${i + 1}: kind must be areas, roles or owner`);
        const quorum: Quorum = s.quorum === 'any' ? 'any' : 'all';
        const roles = s.kind === 'roles' ? (Array.isArray(s.roles) ? s.roles.map(String).map(norm).filter(Boolean) : []) : undefined;
        if (s.kind === 'roles' && !roles!.length) throw new Error(`Stage ${i + 1}: roles stage needs at least one role`);
        const areas = s.kind === 'areas' && Array.isArray(s.areas) && s.areas.length ? s.areas.map(String).map(norm).filter(Boolean) : undefined;
        return { name: String(s.name || `Stage ${i + 1}`), kind: s.kind, quorum, ...(roles ? { roles } : {}), ...(areas ? { areas } : {}) };
    });
}

// ---------------- AI drafts: mandatory extra stages ----------------

export const TONE_AREA = 'tone';
export const TONE_STAGE: StageTemplate = { name: 'Tone & Style', kind: 'areas', areas: [TONE_AREA], quorum: 'any' };
export const LEGAL_STAGE: StageTemplate = { name: 'Legal', kind: 'roles', roles: ['legal'], quorum: 'all' };

const hasToneStage = (t: StageTemplate[]) => t.some((s) => s.kind === 'areas' && (s.areas ?? []).includes(TONE_AREA));
const hasLegalStage = (t: StageTemplate[]) => t.some((s) => s.kind === 'roles' && (s.roles ?? []).includes('legal'));

/**
 * AI-drafted versions (origin = 'ai') always get a Tone & Style stage and a Legal stage, inserted before the
 * final sign-off stage (skipped when the chain already has them). Only an admin waiver (with reason) removes them.
 */
export function applyAiDraftStages(template: StageTemplate[], o: { origin?: string | null; required?: boolean; waived?: boolean }): StageTemplate[] {
    if (o.origin !== 'ai' || o.required === false || o.waived) return template;
    const extra: StageTemplate[] = [];
    if (!hasToneStage(template)) extra.push(TONE_STAGE);
    if (!hasLegalStage(template)) extra.push(LEGAL_STAGE);
    if (!extra.length) return template;
    const at = Math.max(0, template.length - 1);
    return [...template.slice(0, at), ...extra, ...template.slice(at)];
}

/** True when a chain built from `stages` still contains both AI-draft stages. */
export const hasAiDraftStages = (stages: StageTemplate[]) => hasToneStage(stages) && hasLegalStage(stages);

export const HR_AREA = 'hr';

/**
 * HR routing (R2): policies in the 'hr' compliance area at Standard tier or above route through a Legal stage
 * (plus optional extra roles such as payroll / labor_relations). AI-drafted HR policies ALWAYS get Legal, at any
 * tier, even when the generic AI-draft stages were waived. Inserted before the final sign-off stage.
 */
export function applyHrStages(template: StageTemplate[], o: { areas: string[]; tier: Tier; origin?: string | null; requiresLegal?: boolean; extraRoles?: string[] }): StageTemplate[] {
    if (!o.areas.includes(HR_AREA)) return template;
    const ai = o.origin === 'ai';
    const atLeastStandard = TIERS.indexOf(o.tier) >= TIERS.indexOf('standard');
    const extra: StageTemplate[] = [];
    if ((ai || (atLeastStandard && o.requiresLegal !== false)) && !hasLegalStage(template)) extra.push(LEGAL_STAGE);
    const roles = [...new Set((o.extraRoles ?? []).map((r) => String(r).trim().toLowerCase()).filter((r) => /^[a-z][a-z0-9_-]{1,39}$/.test(r)))]
        .filter((r) => !template.some((s) => s.kind === 'roles' && (s.roles ?? []).includes(r)));
    if (atLeastStandard && roles.length) extra.push({ name: 'HR specialists', kind: 'roles', roles, quorum: 'all' });
    if (!extra.length) return template;
    const at = Math.max(0, template.length - 1);
    return [...template.slice(0, at), ...extra, ...template.slice(at)];
}

/** Load HR routing settings and apply them. */
export async function hrStagePolicy(sql: Sql, template: StageTemplate[], p: { areas: string[]; tier: Tier; origin?: string | null; tenantId?: string | null }) {
    const requiresLegal = (await loadSetting(sql, 'hr_requires_legal', true, p.tenantId)) !== false;
    const extra = await loadSetting<unknown>(sql, 'hr_extra_review_roles', [], p.tenantId);
    return applyHrStages(template, { ...p, requiresLegal, extraRoles: Array.isArray(extra) ? extra.map(String) : [] });
}

/**
 * Build the concrete chain for a submission. Area stages with no affected areas are skipped.
 * The submitter is excluded from assignees (separation of duties); an empty assignee list
 * means any admin can decide that slot.
 */
export function buildChain(
    template: StageTemplate[],
    p: { areas: string[]; areaNames?: Record<string, string>; reviewers: ReviewerMap; ownerId?: string | null; submitterId?: string | null },
): ChainStage[] {
    const sub = p.submitterId ? norm(p.submitterId) : null;
    const who = (list: string[] = []) => [...new Set(list.filter(Boolean))].filter((a) => norm(a) !== sub);
    const out: ChainStage[] = [];
    for (const t of template) {
        let slots: Slot[] = [];
        if (t.kind === 'areas') {
            slots = (t.areas ?? p.areas).map((a) => ({ slot: `area:${a}`, label: p.areaNames?.[a] ?? a, assignees: who(p.reviewers[`area:${a}`]) }));
        } else if (t.kind === 'roles') {
            slots = (t.roles ?? []).map((r) => ({ slot: `role:${r}`, label: r.length <= 4 ? r.toUpperCase() : r[0].toUpperCase() + r.slice(1), assignees: who(p.reviewers[`role:${r}`]) }));
        } else {
            slots = [{ slot: 'owner', label: 'Policy owner', assignees: who(p.ownerId ? [p.ownerId] : []) }];
        }
        if (!slots.length) continue;
        out.push({ name: t.name, kind: t.kind, quorum: t.quorum, slots });
    }
    if (!out.length) out.push({ name: 'Owner sign-off', kind: 'owner', quorum: 'any', slots: [{ slot: 'owner', label: 'Policy owner', assignees: who(p.ownerId ? [p.ownerId] : []) }] });
    return out;
}

/** Outcome of a stage given its task statuses (superseded tasks are ignored). */
export function evaluateStage(statuses: string[], quorum: Quorum): 'approved' | 'returned' | 'pending' {
    const live = statuses.filter((s) => s !== 'superseded');
    if (live.some((s) => s === 'rejected' || s === 'changes')) return 'returned';
    if (!live.length) return 'pending';
    if (quorum === 'any') return live.some((s) => s === 'approved') ? 'approved' : 'pending';
    return live.every((s) => s === 'approved') ? 'approved' : 'pending';
}

/** Rejection sends the review back ONE stage; -1 means back to draft (author). */
export const returnTarget = (stage: number) => stage - 1;

export function suggestAreas(signals: AreaSignal[], areas: AreaDef[]): string[] {
    const hit = new Set<string>();
    for (const a of areas) {
        if (a.enabled === false) continue;
        const doms = new Set(a.scf_domains.map((d) => d.toUpperCase()));
        const fws = new Set(a.frameworks.map(norm));
        if (signals.some((s) => (s.domain && doms.has(s.domain.toUpperCase())) || s.frameworks.some((f) => fws.has(norm(f))))) hit.add(a.key);
    }
    return areas.filter((a) => hit.has(a.key)).map((a) => a.key);
}

export function deriveSensitivity(areaKeys: string[], areas: AreaDef[], criticalThreshold = 4): Tier {
    if (!areaKeys.length) return 'low';
    if (areaKeys.length >= criticalThreshold) return 'critical';
    const risky = new Set(areas.filter((a) => a.high_risk).map((a) => a.key));
    return areaKeys.some((k) => risky.has(k)) ? 'high' : 'standard';
}

export const effectiveTier = (doc: { sensitivity?: string | null; sensitivity_override?: string | null }): Tier =>
    ((doc.sensitivity_override || doc.sensitivity || 'standard') as Tier);

export interface Who { userId: string; email?: string | null; isAdmin: boolean }

/** 'assignee' when listed; 'admin' when admin fallback/override; null when not allowed. */
export function canDecide(assignees: string[], who: Who): 'assignee' | 'admin' | null {
    const ids = new Set(assignees.map(norm));
    if (ids.has(norm(who.userId)) || (who.email && ids.has(norm(who.email)))) return 'assignee';
    if (who.isAdmin) return 'admin';
    return null;
}

export const decisionHash = (parts: (string | null | undefined)[]) =>
    createHash('sha256').update(parts.map((p) => p ?? '').join('\u0000')).digest('hex');

// ============================== DB helpers ==============================

const T = (t?: string | null) => t || DEFAULT_TENANT;

export async function loadAreas(sql: Sql, all = false, tenantId?: string | null): Promise<AreaDef[]> {
    return all
        ? sql`SELECT key, name, description, scf_domains, frameworks, high_risk, enabled, sort FROM compliance_area WHERE tenant_id = ${T(tenantId)} ORDER BY sort, key`
        : sql`SELECT key, name, description, scf_domains, frameworks, high_risk, enabled, sort FROM compliance_area WHERE tenant_id = ${T(tenantId)} AND enabled ORDER BY sort, key`;
}

export async function loadSetting<T>(sql: Sql, key: string, fallback: T, tenantId?: string | null): Promise<T> {
    const r = await sql`SELECT value FROM review_setting WHERE key = ${key} AND tenant_id = ${T(tenantId)}`;
    return r.length ? (r[0].value as T) : fallback;
}

export async function loadTemplate(sql: Sql, tier: Tier, tenantId?: string | null): Promise<StageTemplate[]> {
    const r = await sql`SELECT stages FROM approval_chain_template WHERE tier = ${tier} AND tenant_id = ${T(tenantId)}`;
    if (!r.length) return [{ name: 'Owner sign-off', kind: 'owner', quorum: 'any' }];
    return validateStages(r[0].stages);
}

export async function loadReviewerMap(sql: Sql, tenantId?: string | null): Promise<ReviewerMap> {
    const rows = await sql`SELECT scope, area_key, user_id, email FROM area_reviewer WHERE tenant_id = ${T(tenantId)}`;
    const m: ReviewerMap = {};
    for (const r of rows) (m[`${r.scope}:${r.area_key}`] ??= []).push(r.user_id || r.email);
    return m;
}

/** Signals from a version's mapped controls: SCF domain prefix + framework keys (incl. crosswalk targets). */
export async function areaSignals(sql: Sql, versionId: string): Promise<AreaSignal[]> {
    const rows = await sql`
        SELECT f.key AS fw, c.ref, array_remove(array_agg(DISTINCT ef.key), NULL) AS xfw
        FROM clause_version cv
        JOIN clause_control_map m ON m.clause_id = cv.clause_id
        JOIN control c ON c.id = m.control_id
        JOIN control_framework f ON f.id = c.framework_id
        LEFT JOIN control_crosswalk x ON x.scf_control_id = c.id
        LEFT JOIN control ec ON ec.id = x.ext_control_id
        LEFT JOIN control_framework ef ON ef.id = ec.framework_id
        WHERE cv.policy_version_id = ${versionId}
        GROUP BY f.key, c.ref`;
    return rows.map((r: any) => ({ domain: r.fw === 'scf' ? String(r.ref).split('-')[0] : null, frameworks: [r.fw, ...(r.xfw ?? [])] }));
}

/**
 * Pre-check analysis: suggested areas + system sensitivity. Persists derived values on the
 * document (areas, sensitivity) unless `persist` is false. Admin overrides are preserved.
 */
export async function analyzeVersion(sql: Sql, versionId: string, persist = true, tenantId?: string | null) {
    const [v] = await sql`SELECT pv.document_id, d.sensitivity_override, d.sensitivity_reason, d.owner_id, d.owner
                          FROM policy_version pv JOIN policy_document d ON d.id = pv.document_id
                          WHERE pv.id = ${versionId} AND d.tenant_id = ${T(tenantId)}`;
    if (!v) throw new Error('Version not found');
    const areas = await loadAreas(sql, false, tenantId);
    const signals = await areaSignals(sql, versionId);
    const suggested = suggestAreas(signals, areas);
    const threshold = Number(await loadSetting(sql, 'critical_area_threshold', 4, tenantId)) || 4;
    const derived = deriveSensitivity(suggested, areas, threshold);
    if (persist) await sql`UPDATE policy_document SET areas = ${suggested}::text[], sensitivity = ${derived} WHERE id = ${v.document_id}`;
    return {
        documentId: v.document_id as string, areas: suggested, mappedControls: signals.length,
        derivedSensitivity: derived, sensitivityOverride: v.sensitivity_override ?? null, sensitivityReason: v.sensitivity_reason ?? null,
        tier: effectiveTier({ sensitivity: derived, sensitivity_override: v.sensitivity_override }),
        ownerId: v.owner_id ?? null,
    };
}

export async function getActiveRequest(sql: Sql, versionId: string) {
    const r = await sql`SELECT * FROM review_request WHERE version_id = ${versionId} AND status = 'open' ORDER BY created_at DESC LIMIT 1`;
    return r[0] ?? null;
}

/** Insert open tasks for a stage of the chain snapshot and notify assignees. */
export async function activateStage(sql: Sql, requestId: string, chain: ChainStage[], stage: number) {
    const s = chain[stage];
    if (!s) throw new Error(`Stage ${stage} does not exist`);
    for (const slot of s.slots) {
        await sql`INSERT INTO review_task (request_id, stage, slot, label, assignees)
                  VALUES (${requestId}, ${stage}, ${slot.slot}, ${slot.label}, ${slot.assignees}::text[])`;
    }
    await sql`UPDATE review_request SET current_stage = ${stage} WHERE id = ${requestId}`;
    notifyStage(s, requestId).catch((e) => console.error('review notify failed', e));
}

export async function supersedeOpen(sql: Sql, requestId: string, stage?: number) {
    if (stage == null) await sql`UPDATE review_task SET status = 'superseded' WHERE request_id = ${requestId} AND status = 'open'`;
    else await sql`UPDATE review_task SET status = 'superseded' WHERE request_id = ${requestId} AND stage = ${stage} AND status = 'open'`;
}

/**
 * Resolve whether AI-draft stages apply. A waiver must already have been authorised by a
 * second admin (consumed waive_ai_stages override => overrideApproved) and carry a reason.
 */
export async function aiStagePolicy(sql: Sql, versionId: string, p: { waiveAiStages?: boolean; overrideReason?: string; overrideApproved?: boolean; tenantId?: string | null }) {
    const [v] = await sql`SELECT origin FROM policy_version WHERE id = ${versionId}`;
    const origin = v?.origin ?? 'human';
    const required = (await loadSetting(sql, 'ai_draft_extra_stages', true, p.tenantId)) !== false;
    const waived = origin === 'ai' && !!p.waiveAiStages;
    if (waived) {
        if (!p.overrideApproved) throw new UserError('Forbidden: waiving the AI-draft review stages requires an override approved by a second admin');
        if (!p.overrideReason?.trim()) throw new UserError('A reason is required to waive the AI-draft review stages');
    }
    return { origin, required, waived };
}

export async function createReviewRequest(
    sql: Sql, versionId: string, submitterId: string,
    p: { chainOverride?: unknown; overrideReason?: string; effectiveFrom?: string | null; isAdmin?: boolean; waiveAiStages?: boolean;
         /** true when the chain override / waiver was authorised by a consumed second-admin override_request. */
         overrideApproved?: boolean; tenantId?: string | null } = {},
) {
    const tenantId = p.tenantId;
    const a = await analyzeVersion(sql, versionId, true, tenantId);
    let template: StageTemplate[];
    const override = p.chainOverride != null;
    if (override) {
        if (!p.overrideApproved) throw new UserError('Forbidden: chain override requires an override approved by a second admin');
        if (!p.overrideReason?.trim()) throw new UserError('A reason is required to override the approval chain');
        template = validateStages(p.chainOverride);
    } else template = await loadTemplate(sql, a.tier, tenantId);
    const ai = await aiStagePolicy(sql, versionId, p);
    template = applyAiDraftStages(template, ai);
    template = await hrStagePolicy(sql, template, { areas: a.areas, tier: a.tier, origin: ai.origin, tenantId });
    if (ai.waived) await recordVersionEvent(sql, { versionId, event: 'ai_stages_waived', actor: submitterId, comment: p.overrideReason!.trim(), tenantId });
    const areaDefs = await loadAreas(sql, false, tenantId);
    const chain = buildChain(template, {
        areas: a.areas, areaNames: Object.fromEntries(areaDefs.map((x) => [x.key, x.name])),
        reviewers: await loadReviewerMap(sql, tenantId), ownerId: a.ownerId, submitterId,
    });
    const id = randomUUID();
    await sql`INSERT INTO review_request (id, version_id, tier, areas, chain, current_stage, chain_override, override_reason, effective_from, submitted_by)
              VALUES (${id}, ${versionId}, ${a.tier}, ${a.areas}::text[], ${JSON.stringify(chain)}::jsonb, 0, ${override},
                      ${override ? p.overrideReason!.trim() : null}, ${p.effectiveFrom || null}, ${submitterId})`;
    await activateStage(sql, id, chain, 0);
    return { id, tier: a.tier, areas: a.areas, chain };
}

/**
 * Replace the chain of an open request. Restarts at stage 1. The caller must have consumed an
 * approved chain_override (and, for waivers, waive_ai_stages) override_request.
 */
export async function overrideChain(sql: Sql, requestId: string, stages: unknown, reason: string, actorId: string,
    opts: { waiveAiStages?: boolean; overrideApproved?: boolean; tenantId?: string | null } = {}) {
    if (!opts.overrideApproved) throw new UserError('Forbidden: chain override requires an override approved by a second admin');
    if (!reason?.trim()) throw new UserError('A reason is required to override the approval chain');
    const tenantId = opts.tenantId;
    const [r] = await sql`SELECT rr.*, d.owner_id FROM review_request rr JOIN policy_version pv ON pv.id = rr.version_id
                          JOIN policy_document d ON d.id = pv.document_id WHERE rr.id = ${requestId} AND d.tenant_id = ${T(tenantId)}`;
    if (!r || r.status !== 'open') throw new UserError('Review request is not open');
    const ai = await aiStagePolicy(sql, r.version_id, { waiveAiStages: opts.waiveAiStages, overrideReason: reason, overrideApproved: true, tenantId });
    const template = r.kind === 'refresh' ? validateStages(stages)
        : await hrStagePolicy(sql, applyAiDraftStages(validateStages(stages), ai), { areas: r.areas ?? [], tier: r.tier, origin: ai.origin, tenantId });
    if (ai.waived) await recordVersionEvent(sql, { versionId: r.version_id, event: 'ai_stages_waived', actor: actorId, comment: reason.trim(), tenantId });
    const areaDefs = await loadAreas(sql, false, tenantId);
    const chain = buildChain(template, {
        areas: r.areas, areaNames: Object.fromEntries(areaDefs.map((x) => [x.key, x.name])),
        reviewers: await loadReviewerMap(sql, tenantId), ownerId: r.owner_id, submitterId: r.submitted_by,
    });
    await supersedeOpen(sql, requestId);
    await sql`UPDATE review_request SET chain = ${JSON.stringify(chain)}::jsonb, chain_override = true, override_reason = ${reason.trim()} WHERE id = ${requestId}`;
    await activateStage(sql, requestId, chain, 0);
    await recordVersionEvent(sql, { versionId: r.version_id, event: 'chain_overridden', actor: actorId, comment: reason.trim(), tenantId, data: { requestId } });
    return { chain };
}

export const REFRESH_TEMPLATE: StageTemplate[] = [TONE_STAGE];

/**
 * Open a "refresh" review on a (published) version: a Tone & Style stage with the suggested rewrites attached.
 * Approval closes it and records a 'reviewed' event (resets the review clock); changes/reject close it as returned
 * without touching the published version — the owner then drafts a new version.
 */
export async function openRefreshReview(sql: Sql, versionId: string, attachments: Record<string, unknown>, actorId = 'system', tenantId?: string | null) {
    const existing = await sql`SELECT id FROM review_request WHERE version_id = ${versionId} AND status = 'open' AND kind = 'refresh' LIMIT 1`;
    if (existing.length) return { id: existing[0].id as string, existing: true };
    const [v] = await sql`SELECT d.owner_id, coalesce(d.sensitivity_override, d.sensitivity, 'standard') AS tier, d.areas, d.tenant_id
                          FROM policy_version pv JOIN policy_document d ON d.id = pv.document_id WHERE pv.id = ${versionId}`;
    if (!v) throw new Error('Version not found');
    if (tenantId && v.tenant_id && v.tenant_id !== tenantId) throw new Error('Version not found');
    const tenant = tenantId || v.tenant_id || DEFAULT_TENANT;
    const areaDefs = await loadAreas(sql, true, tenant);
    const chain = buildChain(REFRESH_TEMPLATE, {
        areas: [], areaNames: Object.fromEntries(areaDefs.map((x) => [x.key, x.name])),
        reviewers: await loadReviewerMap(sql, tenant), ownerId: v.owner_id, submitterId: null,
    });
    const id = randomUUID();
    await sql`INSERT INTO review_request (id, version_id, tier, areas, chain, current_stage, kind, attachments, submitted_by)
              VALUES (${id}, ${versionId}, ${v.tier}, ${[TONE_AREA]}::text[], ${JSON.stringify(chain)}::jsonb, 0, 'refresh',
                      ${JSON.stringify(attachments)}::jsonb, ${actorId})`;
    await activateStage(sql, id, chain, 0);
    await recordVersionEvent(sql, { versionId, event: 'refresh_opened', actor: actorId, comment: `tone ${attachments.score ?? '?'} < ${attachments.threshold ?? '?'}`, tenantId: tenant, data: { requestId: id } });
    return { id, existing: false };
}

/** Is this user a reviewer (assigned to an area/role or holding an open task)? */
export async function reviewerStatus(sql: Sql, who: { userId: string; email?: string | null }) {
    const ids = [who.userId, ...(who.email ? [who.email.toLowerCase()] : [])];
    const [r] = await sql`
        SELECT (SELECT count(*)::int FROM area_reviewer WHERE user_id = ANY(${ids}::text[]) OR lower(email) = ANY(${ids}::text[])) AS assignments,
               (SELECT count(*)::int FROM review_task t JOIN review_request rr ON rr.id = t.request_id
                 WHERE t.status = 'open' AND rr.status = 'open'
                   AND EXISTS (SELECT 1 FROM unnest(t.assignees) a WHERE lower(a) = ANY(${ids.map((x) => x.toLowerCase())}::text[]))) AS open_tasks`;
    return { isReviewer: r.assignments > 0 || r.open_tasks > 0, assignments: r.assignments as number, openTasks: r.open_tasks as number };
}

// Optional SES email (same lazy pattern as escalation.ts). Requires REVIEW_EMAIL_FROM.
async function notifyStage(stage: ChainStage, requestId: string) {
    const from = process.env.REVIEW_EMAIL_FROM;
    const to = stage.slots.flatMap((s) => s.assignees).filter((a) => a.includes('@'));
    if (!from || !to.length) return;
    const req = createRequire(import.meta.url);
    const ses = req(['@aws-sdk', 'client-sesv2'].join('/'));
    const client = new ses.SESv2Client({ region: process.env.AWS_REGION });
    await client.send(new ses.SendEmailCommand({
        FromEmailAddress: from,
        Destination: { ToAddresses: [...new Set(to)] },
        Content: { Simple: { Subject: { Data: `PolicyPal: review needed (${stage.name})` }, Body: { Text: { Data: `A policy is awaiting your review. Request ${requestId}.` } } } },
    }));
}
