/** Review routing actions: queues, decisions, open requests, pre-checks, chain override. */
import { getSql, withTx } from '../../common/db';
import { requireAdmin, requireAuth, tenantOf, UserError, type ActionHandler, type ActionContext } from '../types';
import { consumeOverride } from '../../common/lifecycle/overrides';
import { requireViewVersion } from '../access';
import { decideReview, createDraft, saveDraft } from '../../common/lifecycle/workflow';
import { analyzeVersion, overrideChain, reviewerStatus, canDecide, loadSetting, applyAiDraftStages, loadTemplate, hrStagePolicy } from '../../common/lifecycle/review-routing';
import { latestAssessment } from '../../common/authoring/tone-store';
import { listConflicts } from '../../common/lifecycle/conflicts';
import { hrLint, isHrPolicy, atWillApplies } from '../../common/hr/hr-lint';

/** HR/legal lint for a version when its document is an HR policy (else null). */
async function hrLintFor(sql: any, versionId: string, clauses?: { eid?: string; heading?: string | null; text: string }[]) {
    const [d] = await sql`SELECT d.areas, d.department, d.jurisdictions FROM policy_version pv JOIN policy_document d ON d.id = pv.document_id WHERE pv.id = ${versionId}`;
    if (!d || !isHrPolicy(d)) return null;
    const cl = clauses ?? await sql`SELECT coalesce(cv.eid, c.eid) AS eid, cv.heading, cv.text FROM clause_version cv JOIN clause c ON c.id = cv.clause_id
                                    WHERE cv.policy_version_id = ${versionId} ORDER BY cv.ordinal`;
    return hrLint(cl, { atWillJurisdiction: atWillApplies(d.jurisdictions ?? []) });
}

const actor = (ctx: ActionContext) => ({ userId: ctx.userId, isAdmin: ctx.isAdmin, email: ctx.email ?? null, tenantId: tenantOf(ctx) });
const ids = (ctx: ActionContext) => [ctx.userId, ...(ctx.email ? [ctx.email] : [])].map((x) => x.toLowerCase());

const REQUEST_COLS = (sql: any) => sql`
    rr.id, rr.version_id AS "versionId", rr.tier, rr.areas, rr.chain, rr.current_stage AS "currentStage", rr.status,
    rr.chain_override AS "chainOverride", rr.override_reason AS "overrideReason", rr.effective_from::text AS "effectiveFrom",
    rr.submitted_by AS "submittedBy", rr.created_at AS "createdAt", rr.closed_at AS "closedAt", rr.kind, rr.attachments,
    pv.version_label AS "versionLabel", pv.status AS "versionStatus", pv.origin, d.id AS "documentId", d.title, d.department`;

async function loadRequest(sql: any, where: { id?: string; versionId?: string }, tenant: string) {
    const rows = where.id
        ? await sql`SELECT ${REQUEST_COLS(sql)} FROM review_request rr JOIN policy_version pv ON pv.id = rr.version_id
                    JOIN policy_document d ON d.id = pv.document_id WHERE rr.id = ${where.id} AND d.tenant_id = ${tenant}`
        : await sql`SELECT ${REQUEST_COLS(sql)} FROM review_request rr JOIN policy_version pv ON pv.id = rr.version_id
                    JOIN policy_document d ON d.id = pv.document_id WHERE rr.version_id = ${where.versionId} AND d.tenant_id = ${tenant}
                    ORDER BY rr.created_at DESC LIMIT 1`;
    return rows[0] ?? null;
}

export const actions: Record<string, ActionHandler> = {
    /** Persona info for the UI: reviewer flag + badge count. */
    'reviews.me': async (_p, ctx) => ({ ...(await reviewerStatus(getSql(), { userId: ctx.userId, email: ctx.email })), isAdmin: ctx.isAdmin }),

    /** Open tasks I can decide (admins also see unassigned slots). */
    'reviews.myQueue': async (_p, ctx) => {
        const sql: any = getSql();
        const me = ids(ctx);
        return sql`
            SELECT t.id AS "taskId", t.stage, t.label, t.slot, t.assignees, t.created_at AS "createdAt",
                   ${REQUEST_COLS(sql)}, rr.id AS "requestId"
            FROM review_task t JOIN review_request rr ON rr.id = t.request_id
            JOIN policy_version pv ON pv.id = rr.version_id JOIN policy_document d ON d.id = pv.document_id
            WHERE t.status = 'open' AND rr.status = 'open' AND t.stage = rr.current_stage AND d.tenant_id = ${tenantOf(ctx)}
              AND (EXISTS (SELECT 1 FROM unnest(t.assignees) a WHERE lower(a) = ANY(${me}::text[]))
                   OR (${ctx.isAdmin} AND cardinality(t.assignees) = 0))
            ORDER BY t.created_at`;
    },

    'reviews.decide': async (p, ctx) => {
        if (!p?.taskId) throw new Error('taskId required');
        return decideReview(getSql(), { taskId: p.taskId, decision: p.decision, comment: p.comment, clauseId: p.clauseId }, actor(ctx));
    },

    /** Admin: every open review with its stage progress. */
    'reviews.listOpen': async (p, ctx) => {
        requireAdmin(ctx);
        const sql: any = getSql();
        const status = p?.status ?? 'open';
        return sql`
            SELECT ${REQUEST_COLS(sql)},
                   coalesce((SELECT json_agg(json_build_object('id', t.id, 'stage', t.stage, 'slot', t.slot, 'label', t.label, 'status', t.status,
                                    'assignees', t.assignees, 'decidedBy', t.decided_by, 'decidedAt', t.decided_at) ORDER BY t.stage, t.created_at)
                             FROM review_task t WHERE t.request_id = rr.id AND t.status <> 'superseded'), '[]') AS tasks
            FROM review_request rr JOIN policy_version pv ON pv.id = rr.version_id JOIN policy_document d ON d.id = pv.document_id
            WHERE (${status} = 'all' OR rr.status = ${status}) AND d.tenant_id = ${tenantOf(ctx)}
            ORDER BY rr.created_at DESC LIMIT 200`;
    },

    /** Request detail: chain, tasks, comments, clauses (for clause-level comments) and events. */
    'reviews.getRequest': async (p, ctx) => {
        const sql: any = getSql();
        const r = await loadRequest(sql, { id: p?.id, versionId: p?.versionId }, tenantOf(ctx));
        if (!r) return null;
        const tasks = await sql`SELECT id, stage, slot, label, assignees, status, decided_by AS "decidedBy", decided_at AS "decidedAt",
                                       comment, clause_id AS "clauseId", hash, created_at AS "createdAt"
                                FROM review_task WHERE request_id = ${r.id} ORDER BY stage, created_at`;
        const allowed = ctx.isAdmin || r.submittedBy === ctx.userId || tasks.some((t: any) => canDecide(t.assignees ?? [], { ...actor(ctx), isAdmin: false }));
        if (!allowed) throw new Error('Forbidden: not a participant in this review');
        const [comments, clauses, events] = await Promise.all([
            sql`SELECT c.id, c.task_id AS "taskId", c.clause_id AS "clauseId", c.author, c.body, c.created_at AS "createdAt", cl.eid
                FROM review_comment c LEFT JOIN clause cl ON cl.id = c.clause_id WHERE c.request_id = ${r.id} ORDER BY c.created_at`,
            sql`SELECT cv.clause_id AS "clauseId", coalesce(cv.eid, c.eid) AS eid, cv.node_type AS "nodeType", cv.depth, cv.num, cv.heading, cv.text
                FROM clause_version cv JOIN clause c ON c.id = cv.clause_id WHERE cv.policy_version_id = ${r.versionId} ORDER BY cv.ordinal`,
            sql`SELECT id, event, actor, comment, created_at AS "createdAt" FROM version_event WHERE policy_version_id = ${r.versionId} ORDER BY created_at, id`,
        ]);
        const myTasks = tasks.filter((t: any) => t.status === 'open' && t.stage === r.currentStage
            && canDecide(t.assignees ?? [], actor(ctx))).map((t: any) => t.id);
        return { ...r, tasks, comments, clauses, events, myTasks, hrLint: await hrLintFor(sql, r.versionId, clauses) };
    },

    /** Clause-level comment without a decision. */
    'reviews.comment': async (p, ctx) => {
        if (!p?.requestId || !p?.body?.trim()) throw new Error('requestId and body required');
        const sql: any = getSql();
        const r = await loadRequest(sql, { id: p.requestId }, tenantOf(ctx));
        if (!r) throw new Error('Review request not found');
        const tasks = await sql`SELECT assignees FROM review_task WHERE request_id = ${r.id}`;
        if (!(ctx.isAdmin || r.submittedBy === ctx.userId || tasks.some((t: any) => canDecide(t.assignees ?? [], { ...actor(ctx), isAdmin: false }))))
            throw new Error('Forbidden: not a participant in this review');
        const [c] = await sql`INSERT INTO review_comment (request_id, clause_id, author, body)
                              VALUES (${r.id}, ${p.clauseId || null}, ${ctx.userId}, ${p.body.trim()}) RETURNING id`;
        return { id: c.id };
    },

    /** Requests for a version (history). */
    'reviews.history': async (p, ctx) => {
        requireAuth(ctx);
        if (!p?.versionId) throw new UserError('versionId required');
        const sql: any = getSql();
        await requireViewVersion(sql, ctx, p.versionId);
        return sql`SELECT ${REQUEST_COLS(sql)} FROM review_request rr JOIN policy_version pv ON pv.id = rr.version_id
                   JOIN policy_document d ON d.id = pv.document_id WHERE rr.version_id = ${p.versionId} ORDER BY rr.created_at DESC`;
    },

    /** Pre-review checks: conflicts, rule links, mapping coverage, suggested areas and system sensitivity. */
    'reviews.precheck': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.versionId) throw new Error('versionId required');
        const sql: any = getSql();
        const tenant = tenantOf(ctx);
        const analysis = await analyzeVersion(sql, p.versionId, true, tenant);
        const [conflicts, rules, mapping] = await Promise.all([
            listConflicts(sql, { documentId: analysis.documentId, status: 'open' }),
            sql`SELECT r.id, r.name, r.enabled, r.clause_id AS "clauseId",
                       EXISTS (SELECT 1 FROM clause_version cv WHERE cv.policy_version_id = ${p.versionId} AND cv.clause_id = r.clause_id) AS "clausePresent"
                FROM decision_rule r JOIN clause c ON c.id = r.clause_id WHERE c.document_id = ${analysis.documentId}`,
            sql`SELECT count(*)::int AS total,
                       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM clause_control_map m WHERE m.clause_id = cv.clause_id))::int AS mapped,
                       coalesce(json_agg(json_build_object('clauseId', cv.clause_id, 'eid', cv.eid, 'heading', cv.heading, 'text', left(cv.text, 160)) ORDER BY cv.ordinal)
                                FILTER (WHERE cv.modality IN ('obligation', 'prohibition') AND NOT EXISTS (SELECT 1 FROM clause_control_map m WHERE m.clause_id = cv.clause_id)), '[]') AS unmapped
                FROM clause_version cv WHERE cv.policy_version_id = ${p.versionId} AND cv.node_type <> 'list'`,
        ]);
        const brokenRules = rules.filter((r: any) => !r.clausePresent);
        const [ver] = await sql`SELECT origin FROM policy_version WHERE id = ${p.versionId}`;
        const origin = ver?.origin ?? 'human';
        const aiRequired = (await loadSetting(sql, 'ai_draft_extra_stages', true, tenant)) !== false;
        const template = await hrStagePolicy(sql, applyAiDraftStages(await loadTemplate(sql, analysis.tier, tenant), { origin, required: aiRequired }),
            { areas: analysis.areas, tier: analysis.tier, origin, tenantId: tenant });
        const [tone, threshold, lint] = await Promise.all([latestAssessment(sql, p.versionId), loadSetting(sql, 'tone_threshold', 70, tenant), hrLintFor(sql, p.versionId)]);
        return {
            ...analysis,
            conflicts: conflicts.slice(0, 50),
            rules: { linked: rules.length, broken: brokenRules },
            mapping: { total: mapping[0].total, mapped: mapping[0].mapped, unmapped: (mapping[0].unmapped ?? []).slice(0, 25) },
            origin, aiStagesRequired: origin === 'ai' && aiRequired, template,
            tone, toneThreshold: Number(threshold) || 70, hrLint: lint,
            ok: !conflicts.some((c: any) => c.label === 'contradiction') && !brokenRules.length,
        };
    },

    /**
     * Replace the chain of an open request. Requires an approved `chain_override` override from a
     * second admin (pass overrideId / overrideIds); waiving AI stages also needs `waive_ai_stages`.
     * The override's params.stages (if set) win over p.stages.
     */
    'reviews.overrideChain': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.requestId) throw new UserError('requestId required');
        const who = actor(ctx);
        return withTx(getSql(), async (sql: any) => {
            const target = { requestId: p.requestId };
            const o = await consumeOverride(sql, { id: p.overrideId, ids: p.overrideIds, kind: 'chain_override', ...target }, who);
            if (p.waiveAiStages) await consumeOverride(sql, { id: p.waiveOverrideId, ids: p.overrideIds, kind: 'waive_ai_stages', ...target }, who);
            const reason = `${o.reason} (requested by ${o.requested_by}, approved by ${o.decided_by})`;
            return overrideChain(sql, p.requestId, o.params?.stages ?? p.stages, reason, ctx.userId,
                { waiveAiStages: !!p.waiveAiStages, overrideApproved: true, tenantId: who.tenantId });
        });
    },

    /** Admin authoring workspace: every version with its document, routing info and open review stage. */
    'reviews.workspace': async (_p, ctx) => {
        requireAdmin(ctx);
        const sql: any = getSql();
        return sql`
            SELECT pv.id AS "versionId", pv.version_label AS "versionLabel", pv.status, pv.created_at AS "createdAt",
                   pv.effective_from::text AS "effectiveFrom", pv.created_by AS "createdBy", pv.origin,
                   rr.kind AS "requestKind",
                   d.id AS "documentId", d.title, d.department, d.owner_id AS "ownerId", d.areas,
                   coalesce(d.sensitivity_override, d.sensitivity) AS tier, d.sensitivity_override IS NOT NULL AS "tierOverridden",
                   rr.id AS "requestId", rr.current_stage AS "currentStage", jsonb_array_length(rr.chain) AS "stageCount",
                   rr.chain -> rr.current_stage ->> 'name' AS "stageName",
                   (SELECT count(*)::int FROM clause_version cv WHERE cv.policy_version_id = pv.id) AS "clauseCount"
            FROM policy_version pv JOIN policy_document d ON d.id = pv.document_id
            LEFT JOIN LATERAL (SELECT * FROM review_request r WHERE r.version_id = pv.id AND r.status = 'open'
                               ORDER BY r.created_at DESC LIMIT 1) rr ON true
            WHERE d.tenant_id = ${tenantOf(ctx)}
            ORDER BY pv.created_at DESC LIMIT 500`;
    },

    /** Author a brand-new policy (markdown); it starts as a draft and must go through review. */
    'reviews.newPolicy': async (p, ctx) => {
        requireAdmin(ctx);
        const title = String(p?.title ?? '').trim();
        if (!title) throw new Error('title required');
        const sql: any = getSql();
        const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'policy';
        const slug = `${base}-${Date.now().toString(36)}`;
        const [d] = await sql`INSERT INTO policy_document (tenant_id, frbr_work_uri, title, slug, department, owner, owner_id)
                              VALUES (${tenantOf(ctx)}, ${`/akn/us/doc/policy/${slug}`}, ${title}, ${slug}, ${p.department?.trim() || null},
                                      ${p.owner?.trim() || null}, ${p.ownerId?.trim() || null}) RETURNING id`;
        const who = actor(ctx);
        const { versionId } = await createDraft(sql, { documentId: d.id, versionLabel: String(p.versionLabel || '1.0') }, who);
        const markdown = String(p.markdown ?? '').trim() || `## Purpose\n\nDescribe the purpose of ${title}.`;
        await saveDraft(sql, { versionId, markdown }, who);
        return { documentId: d.id, versionId };
    },

    /**
     * Impact of changing a version (or one clause): REFERENCES / EXCEPTION_TO edges, mapped controls and
     * which would lose coverage (only mapped via these clauses), other policies citing them, SUPERSEDES lineage.
     */
    'library.impact': async (p, ctx) => {
        requireAuth(ctx);
        if (!p?.versionId) throw new UserError('versionId required');
        const sql: any = getSql();
        await requireViewVersion(sql, ctx, p.versionId);
        const [v] = await sql`SELECT document_id FROM policy_version WHERE id = ${p.versionId}`;
        if (!v) throw new Error('Version not found');
        const scope: string[] = (await sql`SELECT clause_id FROM clause_version WHERE policy_version_id = ${p.versionId}`)
            .map((r: any) => r.clause_id).filter((id: string) => !p.clauseId || id === p.clauseId);
        if (!scope.length) return { scope: 0, references: [], exceptions: [], citedBy: [], controls: [], supersedes: [], versions: [] };
        const [edges, controls, versions] = await Promise.all([
            sql`
                SELECT e.type::text AS type, (e.src_clause_id = ANY(${scope}::uuid[])) AS outbound,
                       CASE WHEN e.src_clause_id = ANY(${scope}::uuid[]) THEN e.src_clause_id ELSE e.dst_clause_id END AS "selfClauseId",
                       o.id AS "clauseId", o.eid, d.id AS "documentId", d.title, lv.num, lv.heading, left(lv.text, 160) AS text,
                       e.confidence, e.source
                FROM clause_edge e
                JOIN clause o ON o.id = CASE WHEN e.src_clause_id = ANY(${scope}::uuid[]) THEN e.dst_clause_id ELSE e.src_clause_id END
                JOIN policy_document d ON d.id = o.document_id
                LEFT JOIN LATERAL (SELECT cv.num, cv.heading, cv.text FROM clause_version cv JOIN policy_version pv ON pv.id = cv.policy_version_id
                                   WHERE cv.clause_id = o.id AND (${ctx.isAdmin} OR pv.status = 'published')
                                   ORDER BY (pv.status = 'published') DESC, pv.created_at DESC LIMIT 1) lv ON true
                WHERE (e.src_clause_id = ANY(${scope}::uuid[]) OR e.dst_clause_id = ANY(${scope}::uuid[]))
                  AND e.type IN ('REFERENCES', 'EXCEPTION_TO', 'SUPERSEDES')
                  AND NOT (e.src_clause_id = ANY(${scope}::uuid[]) AND e.dst_clause_id = ANY(${scope}::uuid[]))
                LIMIT 300`,
            sql`
                SELECT c.id AS "controlId", c.ref, c.title, f.key AS framework, array_agg(DISTINCT cl.eid) AS "viaEids",
                       NOT EXISTS (SELECT 1 FROM clause_control_map m2 WHERE m2.control_id = c.id AND NOT (m2.clause_id = ANY(${scope}::uuid[]))) AS "soleCoverage",
                       (SELECT count(DISTINCT m3.clause_id)::int FROM clause_control_map m3 WHERE m3.control_id = c.id) AS "totalMappings"
                FROM clause_control_map m JOIN control c ON c.id = m.control_id JOIN control_framework f ON f.id = c.framework_id
                JOIN clause cl ON cl.id = m.clause_id
                WHERE m.clause_id = ANY(${scope}::uuid[])
                GROUP BY c.id, c.ref, c.title, f.key ORDER BY 6 DESC, f.key, c.ref LIMIT 300`,
            sql`SELECT id, version_label AS "versionLabel", status, effective_from::text AS "effectiveFrom", effective_to::text AS "effectiveTo", created_at AS "createdAt"
                FROM policy_version WHERE document_id = ${v.document_id} AND (${ctx.isAdmin} OR status = 'published') ORDER BY created_at`,
        ]);
        return { scope: scope.length, ...splitImpact(edges, v.document_id), controls, versions };
    },
};

/** Partition impact edges into the panel's buckets. Exported for tests. */
export function splitImpact(edges: any[], documentId: string) {
    return {
        references: edges.filter((e) => e.type === 'REFERENCES' && (e.outbound || e.documentId === documentId)),
        exceptions: edges.filter((e) => e.type === 'EXCEPTION_TO'),
        citedBy: edges.filter((e) => e.type === 'REFERENCES' && !e.outbound && e.documentId !== documentId),
        supersedes: edges.filter((e) => e.type === 'SUPERSEDES'),
    };
}
