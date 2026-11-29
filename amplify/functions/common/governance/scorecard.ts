/**
 * Compliance scorecard (workstream SC).
 *
 * computeScorecard(sql, {department?}) aggregates governance coverage, policy freshness, conflicts,
 * escalations and answer quality into a single posture score. All metric queries are sent in ONE
 * Neon HTTP round-trip (read-only transaction) when the driver supports it, else in parallel.
 *
 * Coverage semantics mirror coverage.ts (COVERAGE_SQL): only approved mappings on in-force, unchanged clauses
 * count (countingMapping). `covered`/`percent` = DIRECT policy coverage; crosswalk-only coverage is reported
 * separately as `indicative` ('indicative — needs validation') and never feeds the score. Frameworks whose
 * catalog is partial (catalog_complete=false) get percent=null and are excluded from the score.
 * NIST enhancements (metadata.parent) are excluded. Department scope only counts mappings from clauses whose
 * policy_document.department matches.
 *
 * ── Overall posture score (0-100) ────────────────────────────────────────────────────────────────
 *   coverage   C = 0.5 * SCF% + 0.5 * mean(external complete-catalog framework direct %)   (weight 0.40)
 *   freshness  F = 100 * (published - overdueReview) / published          (weight 0.20)
 *   quality    Q = 100 * (0.5*avgConfidence + 0.3*supportedRatioAvg + 0.2*(1 - escalationRate))
 *                  over the last 30 days                                  (weight 0.20)
 *   risk       R = max(0, 100 - 10*openContradictions - 4*openOverlaps - 5*openEscalations) (weight 0.20)
 *   overall = Σ wᵢ·componentᵢ / Σ wᵢ over components that are defined (no published policies -> F
 *   undefined; no questions in 30d -> Q undefined), rounded to 0.1.
 *   R3a: overdueReview comes from the policy_review_due view (per-policy cadence; only reviews of versions that were
 *   actually PUBLISHED reset the clock — approving a draft no longer does). `implementation` is a separate metric.
 */
import { implementationRollup } from './implementation';
type Sql = { query: (text: string, params?: any[]) => any; transaction?: (qs: any[], opts?: any) => Promise<any[]> };
const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.rows ?? []);

export type SnapshotTrigger = 'manual' | 'publish' | 'nightly';
export const TRIGGERS: SnapshotTrigger[] = ['manual', 'publish', 'nightly'];
export const scopeOf = (department?: string | null) => (department ? `dept:${department}` : 'org');

import { countingMapping, staleMapping, INDICATIVE_LABEL, PARTIAL_CATALOG_NOTE } from './coverage';

export interface FrameworkScore {
    key: string; name: string; total: number; covered: number; percent: number | null; trend: number | null;
    indicative?: number; catalogComplete?: boolean; needsRevalidation?: number; note?: string | null;
}
export interface ScoreInputs {
    frameworks: { key: string; percent: number | null; total: number }[];
    policies: { published: number; overdueReview: number };
    answerQuality: { questions30d: number; avgConfidence: number | null; escalationRate: number | null; supportedRatioAvg: number | null };
    conflicts: { open: number; contradictions: number };
    escalations: { open: number } | null;
}
export interface ScoreBreakdown { overall: number; components: { coverage: number | null; freshness: number | null; quality: number | null; risk: number }; weights: Record<string, number> }

export const WEIGHTS = { coverage: 0.4, freshness: 0.2, quality: 0.2, risk: 0.2 };
const r1 = (n: number) => Math.round(n * 10) / 10;
const clamp = (n: number) => Math.max(0, Math.min(100, n));
const num = (v: any, d = 0) => (v == null || Number.isNaN(Number(v)) ? d : Number(v));
const numOrNull = (v: any) => (v == null || Number.isNaN(Number(v)) ? null : Number(v));

/** Pure score formula (see header). */
export function computeScore(i: ScoreInputs): ScoreBreakdown {
    const fws = i.frameworks.filter((f) => f.total > 0 && f.percent != null) as { key: string; percent: number; total: number }[];
    const scf = fws.find((f) => f.key === 'scf');
    const ext = fws.filter((f) => f.key !== 'scf');
    const extMean = ext.length ? ext.reduce((s, f) => s + f.percent, 0) / ext.length : null;
    const coverage = scf && extMean != null ? 0.5 * scf.percent + 0.5 * extMean : scf ? scf.percent : extMean;

    const freshness = i.policies.published > 0
        ? clamp((100 * (i.policies.published - i.policies.overdueReview)) / i.policies.published) : null;

    const a = i.answerQuality;
    const quality = a.questions30d > 0
        ? clamp(100 * (0.5 * (a.avgConfidence ?? 0) + 0.3 * (a.supportedRatioAvg ?? a.avgConfidence ?? 0) + 0.2 * (1 - (a.escalationRate ?? 0))))
        : null;

    const overlaps = Math.max(0, i.conflicts.open - i.conflicts.contradictions);
    const risk = clamp(100 - 10 * i.conflicts.contradictions - 4 * overlaps - 5 * (i.escalations?.open ?? 0));

    const comps = { coverage, freshness, quality, risk } as Record<string, number | null>;
    let wsum = 0, total = 0;
    for (const [k, w] of Object.entries(WEIGHTS)) {
        const v = comps[k];
        if (v == null) continue;
        wsum += w; total += w * v;
    }
    return {
        overall: wsum ? r1(total / wsum) : 0,
        components: { coverage: coverage == null ? null : r1(coverage), freshness: freshness == null ? null : r1(freshness), quality: quality == null ? null : r1(quality), risk: r1(risk) },
        weights: WEIGHTS,
    };
}

// ── SQL ─────────────────────────────────────────────────────────────────────────────────────────
// $1 = department (text|null) in all scoped queries.
const MAPPED_CTE = `
m AS (SELECT DISTINCT ccm.control_id FROM clause_control_map ccm
      JOIN clause cl ON cl.id = ccm.clause_id JOIN policy_document d ON d.id = cl.document_id
      WHERE ($1::text IS NULL OR d.department = $1) AND ${countingMapping('ccm')}),
xw AS (SELECT x.ext_control_id AS id FROM control_crosswalk x JOIN m ON m.control_id = x.scf_control_id
        UNION SELECT x.scf_control_id FROM control_crosswalk x JOIN m ON m.control_id = x.ext_control_id),
cov AS (SELECT control_id AS id FROM m)`;

export const FRAMEWORKS_SQL = `
WITH ${MAPPED_CTE},
stale AS (SELECT DISTINCT ccm.control_id AS id FROM clause_control_map ccm
      JOIN clause cl ON cl.id = ccm.clause_id JOIN policy_document d ON d.id = cl.document_id
      WHERE ($1::text IS NULL OR d.department = $1) AND ${staleMapping('ccm')})
SELECT f.key, f.name, f.catalog_complete AS "catalogComplete", count(c.id)::int AS total, count(cov.id)::int AS covered,
       count(xw.id) FILTER (WHERE cov.id IS NULL)::int AS indicative, count(stale.id)::int AS "needsRevalidation"
FROM control_framework f JOIN control c ON c.framework_id = f.id AND (c.metadata->>'parent') IS NULL
LEFT JOIN cov ON cov.id = c.id LEFT JOIN xw ON xw.id = c.id LEFT JOIN stale ON stale.id = c.id
GROUP BY f.key, f.name, f.catalog_complete HAVING count(c.id) > 0
ORDER BY (f.key = 'scf') DESC, f.name`;

export const GAPS_SQL = `
WITH ${MAPPED_CTE},
lev AS (SELECT x.scf_control_id AS id, count(*)::int AS n, array_agg(DISTINCT ef.key ORDER BY ef.key) AS fws
        FROM control_crosswalk x JOIN control e ON e.id = x.ext_control_id JOIN control_framework ef ON ef.id = e.framework_id
        GROUP BY x.scf_control_id)
SELECT c.ref, c.title, COALESCE(c.family, 'Other') AS family, COALESCE(lev.n, 0) AS leverage, COALESCE(lev.fws, '{}') AS frameworks
FROM control c JOIN control_framework f ON f.id = c.framework_id AND f.key = 'scf'
LEFT JOIN lev ON lev.id = c.id
WHERE (c.metadata->>'parent') IS NULL AND NOT EXISTS (SELECT 1 FROM cov WHERE cov.id = c.id)
ORDER BY leverage DESC, c.ref LIMIT 10`;

/** A document is overdue when its last review (max of published effective_from and any
 *  approved/published/reviewed version_event) is older than $2 days (setting review_overdue_days, default 365), or it has neither. */
export const POLICIES_SQL = `
WITH d AS (SELECT * FROM policy_document WHERE $1::text IS NULL OR department = $1),
pub AS (SELECT DISTINCT ON (pv.document_id) pv.document_id, pv.id, pv.effective_from, pv.approved_at
        FROM policy_version pv JOIN d ON d.id = pv.document_id WHERE pv.status = 'published'
        ORDER BY pv.document_id, pv.effective_from DESC NULLS LAST, pv.created_at DESC),
rev AS (SELECT pv.document_id, max(e.created_at) AS at FROM version_event e
        JOIN policy_version pv ON pv.id = e.policy_version_id JOIN d ON d.id = pv.document_id
        WHERE e.event IN ('approved', 'published', 'reviewed') GROUP BY pv.document_id),
pubev AS (SELECT max(e.created_at) AS at FROM version_event e JOIN policy_version pv ON pv.id = e.policy_version_id
          JOIN d ON d.id = pv.document_id WHERE e.event = 'published')
SELECT (SELECT count(*)::int FROM d) AS documents,
       (SELECT count(*)::int FROM pub) AS published,
       (SELECT count(*)::int FROM policy_version pv JOIN d ON d.id = pv.document_id WHERE pv.status = 'draft') AS drafts,
       (SELECT count(*)::int FROM policy_version pv JOIN d ON d.id = pv.document_id WHERE pv.status IN ('review', 'approved')) AS "inReview",
        (SELECT count(*)::int FROM policy_review_due r JOIN d ON d.id = r.document_id
          WHERE COALESCE(r.next_review_due, current_date - COALESCE($2::int, 365)) < current_date) AS "overdueReview",
       GREATEST((SELECT at FROM pubev), (SELECT max(effective_from)::timestamptz FROM pub)) AS "lastPublished",
       (SELECT count(DISTINCT cl.id)::int FROM clause cl JOIN d ON d.id = cl.document_id) AS "totalClauses",
       (SELECT count(DISTINCT ccm.clause_id)::int FROM clause_control_map ccm JOIN clause cl ON cl.id = ccm.clause_id
         JOIN d ON d.id = cl.document_id WHERE ${countingMapping('ccm')}) AS "clausesMapped",
       (SELECT count(*)::int FROM clause_control_map ccm JOIN clause cl ON cl.id = ccm.clause_id
         JOIN d ON d.id = cl.document_id WHERE ccm.status = 'proposed') AS "mappingsProposed"`;

export const CONFLICTS_SQL = `
SELECT count(*)::int AS open, count(*) FILTER (WHERE f.label = 'contradiction')::int AS contradictions
FROM conflict_finding f JOIN clause a ON a.id = f.clause_a_id JOIN clause b ON b.id = f.clause_b_id
JOIN policy_document da ON da.id = a.document_id JOIN policy_document db ON db.id = b.document_id
WHERE f.status IN ('open', 'confirmed') AND ($1::text IS NULL OR da.department = $1 OR db.department = $1)`;

export const ESCALATIONS_SQL = `
SELECT count(*) FILTER (WHERE t.status IN ('open', 'in_progress'))::int AS open,
       count(*) FILTER (WHERE t.created_at > now() - interval '30 days')::int AS "last30d",
       avg(EXTRACT(EPOCH FROM (t.resolved_at - t.created_at)) / 3600) FILTER (WHERE t.resolved_at IS NOT NULL) AS "avgResolutionHours"
FROM escalation_ticket t LEFT JOIN employee_profile p ON p.user_id = t.user_id
WHERE $1::text IS NULL OR p.department = $1`;

export const ANSWERS_SQL = `
SELECT count(*)::int AS "questions30d", avg(q.confidence) AS "avgConfidence",
       avg(CASE WHEN q.escalated THEN 1.0 ELSE 0.0 END) AS "escalationRate",
       avg(NULLIF(q.verification->>'supportedRatio', '')::real) AS "supportedRatioAvg"
FROM qa_audit_log q LEFT JOIN employee_profile p ON p.user_id = q.user_id
WHERE q.created_at > now() - interval '30 days' AND ($1::text IS NULL OR p.department = $1)`;

export const LAST_SNAPSHOT_SQL = `
SELECT created_at, overall_score, data->'frameworks' AS frameworks FROM scorecard_snapshot
WHERE scope = $1 ORDER BY created_at DESC LIMIT 1`;

async function runAll(sql: Sql, qs: [string, any[]][]): Promise<any[][]> {
    if (typeof sql.transaction === 'function') {
        try {
            const res = await sql.transaction(qs.map(([t, p]) => sql.query(t, p)), { readOnly: true });
            return res.map(rowsOf);
        } catch (e: any) {
            if (!/transaction|not a function/i.test(String(e?.message))) throw e;
        }
    }
    return (await Promise.all(qs.map(([t, p]) => sql.query(t, p)))).map(rowsOf);
}

export interface Scorecard {
    scope: string; department: string | null; generatedAt: string;
    overallScore: number; scoreBreakdown: ScoreBreakdown; previous: { createdAt: string; overallScore: number } | null;
    frameworks: FrameworkScore[];
    policies: { documents: number; published: number; drafts: number; inReview: number; overdueReview: number; lastPublished: string | null };
    conflicts: { open: number; contradictions: number };
    escalations: { open: number; last30d: number; avgResolutionHours: number | null } | null;
    answerQuality: { questions30d: number; avgConfidence: number | null; escalationRate: number | null; supportedRatioAvg: number | null };
    topGaps: { ref: string; title: string; family: string; leverage: number; frameworks: string[] }[];
    mappings: { clausesMapped: number; totalClauses: number; proposed?: number };
    indicativeLabel?: string;
    /** R3a: control implementation/testing rollup. Reported separately; never mixed into policy coverage or overallScore. */
    implementation?: ReturnType<typeof implementationRollup> | null;
    warnings: { code: string; message: string }[];
}

export const SELF_APPROVAL_WARNING = { code: 'self_approval_enabled', message: 'Self-approval is allowed: separation of duties is weakened' };

/** Governance-hygiene warnings (tenant-scoped settings). Never throws. */
export async function scorecardWarnings(sql: Sql, tenantId = 'default'): Promise<{ code: string; message: string }[]> {
    const out: { code: string; message: string }[] = [];
    try {
        const rows = rowsOf(await sql.query(
            `SELECT value FROM review_setting WHERE key = 'allow_self_approval' AND tenant_id = $1`, [tenantId]));
        const v = rows[0]?.value;
        if (v === true || v === 'true') out.push(SELF_APPROVAL_WARNING);
    } catch { /* setting table/column missing: no warning */ }
    return out;
}

const iso = (v: any) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
const r3 = (v: number | null) => (v == null ? null : Math.round(v * 1000) / 1000);

async function overdueSetting(sql: Sql): Promise<number> {
    try {
        const rows = rowsOf(await sql.query(`SELECT value FROM review_setting WHERE key = 'review_overdue_days'`, []));
        return Math.round(Number(rows[0]?.value)) || 365;
    } catch { return 365; }
}

export async function computeScorecard(sql: Sql, opts: { department?: string | null; includeEscalations?: boolean; tenantId?: string } = {}): Promise<Scorecard> {
    const dept = opts.department?.trim() || null;
    const scope = scopeOf(dept);
    const p = [dept];
    const overdueDays = await overdueSetting(sql);
    const [fw, gaps, pol, conf, esc, ans, last] = await runAll(sql, [
        [FRAMEWORKS_SQL, p], [GAPS_SQL, p], [POLICIES_SQL, [dept, overdueDays]], [CONFLICTS_SQL, p],
        [ESCALATIONS_SQL, p], [ANSWERS_SQL, p], [LAST_SNAPSHOT_SQL, [scope]],
    ]);
    const prev = last[0];
    const prevPct = new Map<string, number>((Array.isArray(prev?.frameworks) ? prev.frameworks : [])
        .filter((f: any) => f?.percent != null).map((f: any) => [f.key, Number(f.percent)]));
    const frameworks: FrameworkScore[] = fw.map((r) => {
        const total = num(r.total), covered = num(r.covered);
        const complete = r.catalogComplete == null ? true : !!r.catalogComplete;
        const percent = !complete ? null : total ? r1((covered / total) * 100) : 0;
        const prevP = prevPct.get(r.key);
        return {
            key: r.key, name: r.name, total, covered, percent,
            trend: percent != null && prevP != null && Number.isFinite(prevP) ? r1(percent - prevP) : null,
            indicative: num(r.indicative), catalogComplete: complete, needsRevalidation: num(r.needsRevalidation),
            note: complete ? null : PARTIAL_CATALOG_NOTE,
        };
    });
    const P = pol[0] ?? {};
    const policies = {
        documents: num(P.documents), published: num(P.published), drafts: num(P.drafts), inReview: num(P.inReview),
        overdueReview: num(P.overdueReview), lastPublished: iso(P.lastPublished),
    };
    const conflicts = { open: num(conf[0]?.open), contradictions: num(conf[0]?.contradictions) };
    const E = esc[0] ?? {};
    const escalations = opts.includeEscalations === false ? null : {
        open: num(E.open), last30d: num(E.last30d),
        avgResolutionHours: numOrNull(E.avgResolutionHours) == null ? null : r1(Number(E.avgResolutionHours)),
    };
    const A = ans[0] ?? {};
    const answerQuality = {
        questions30d: num(A.questions30d), avgConfidence: r3(numOrNull(A.avgConfidence)),
        escalationRate: r3(numOrNull(A.escalationRate)), supportedRatioAvg: r3(numOrNull(A.supportedRatioAvg)),
    };
    // Risk always counts open escalations even when details are hidden from the caller.
    const scoreBreakdown = computeScore({ frameworks, policies, answerQuality, conflicts, escalations: { open: num(E.open) } });
    const warnings = await scorecardWarnings(sql, opts.tenantId || 'default');
    const implementation = await implementationMetric(sql, opts.tenantId || 'default');
    return {
        scope, department: dept, generatedAt: new Date().toISOString(),
        overallScore: scoreBreakdown.overall, scoreBreakdown,
        previous: prev ? { createdAt: iso(prev.created_at)!, overallScore: num(prev.overall_score) } : null,
        frameworks, policies, conflicts, escalations, answerQuality,
        topGaps: gaps.map((g) => ({ ref: g.ref, title: g.title, family: g.family, leverage: num(g.leverage), frameworks: g.frameworks ?? [] })),
        mappings: { clausesMapped: num(P.clausesMapped), totalClauses: num(P.totalClauses), proposed: num(P.mappingsProposed) },
        indicativeLabel: INDICATIVE_LABEL,
        implementation,
        warnings,
    };
}

/** Compute + persist a snapshot. For the lead to call from lifecycle publish and a nightly schedule. */
export async function takeSnapshot(sql: Sql, trigger: SnapshotTrigger = 'manual', department?: string | null) {
    if (!TRIGGERS.includes(trigger)) throw new Error(`invalid trigger: ${trigger}`);
    const sc = await computeScorecard(sql, { department });
    const rows = rowsOf(await sql.query(
        `INSERT INTO scorecard_snapshot (scope, trigger, overall_score, data) VALUES ($1, $2, $3, $4::jsonb)
         RETURNING id, created_at`, [sc.scope, trigger, sc.overallScore, JSON.stringify(sc)]));
    return { id: rows[0]?.id as string, createdAt: iso(rows[0]?.created_at), scope: sc.scope, overallScore: sc.overallScore };
}

export async function scorecardHistory(sql: Sql, scope = 'org', limit = 30) {
    const lim = Math.min(Math.max(Number(limit) || 30, 1), 365);
    const rows = rowsOf(await sql.query(
        `SELECT created_at, overall_score, trigger,
                (SELECT COALESCE(jsonb_agg(jsonb_build_object('key', f->>'key', 'percent', (f->>'percent')::real)), '[]'::jsonb)
                 FROM jsonb_array_elements(COALESCE(data->'frameworks', '[]'::jsonb)) f) AS frameworks
         FROM scorecard_snapshot WHERE scope = $1 ORDER BY created_at DESC LIMIT $2`, [scope, lim]));
    return rows.reverse().map((r) => ({ createdAt: iso(r.created_at), overallScore: num(r.overall_score), trigger: r.trigger, frameworks: r.frameworks ?? [] }));
}

// ── CSV ─────────────────────────────────────────────────────────────────────────────────────────
const cell = (v: any) => {
    if (v == null) return '';
    const s = Array.isArray(v) ? v.join('; ') : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const line = (...vs: any[]) => vs.map(cell).join(',');

/** One row per framework, then summary sections (section,metric,value). */
export function scorecardToCsv(sc: Scorecard): string {
    const out = [
        line('PolicyPal Policy Scorecard'),
        line('Scope', sc.department ? `Department: ${sc.department}` : 'Organization'),
        line('Generated', sc.generatedAt),
        line('Overall score', sc.overallScore),
        ...(sc.warnings ?? []).map((w) => line('Warning', w.code, w.message)),
        '',
        line('framework_key', 'framework', 'controls_total', 'controls_direct_policy_coverage', 'direct_policy_coverage_percent', 'trend_vs_last_snapshot', 'indicative_via_crosswalk_needs_validation', 'needs_revalidation', 'note'),
        ...sc.frameworks.map((f) => line(f.key, f.name, f.total, f.covered, f.percent, f.trend, f.indicative, f.needsRevalidation, f.note)),
        '',
        line('section', 'metric', 'value'),
    ];
    const sec = (name: string, obj: Record<string, any> | null) => {
        if (!obj) return;
        for (const [k, v] of Object.entries(obj)) out.push(line(name, k, v));
    };
    sec('score', sc.scoreBreakdown.components);
    sec('policies', sc.policies);
    sec('mappings', sc.mappings);
    sec('conflicts', sc.conflicts);
    sec('escalations', sc.escalations);
    sec('answerQuality', sc.answerQuality);
    sec('implementation', sc.implementation ?? null);
    out.push('', line('gap_rank', 'scf_ref', 'title', 'family', 'crosswalk_leverage', 'frameworks'));
    sc.topGaps.forEach((g, i) => out.push(line(i + 1, g.ref, g.title, g.family, g.leverage, g.frameworks)));
    return out.join('\n') + '\n';
}

/** R3a implementation metric (tenant-scoped). Never throws: null when 016 isn't applied or the driver is a test mock. */
async function implementationMetric(sql: Sql, tenantId: string) {
    try {
        const rows = rowsOf(await sql.query(`
            SELECT ci.status,
                   (ci.status = 'tested' AND lt.result = 'pass' AND (lt.next_due IS NULL OR lt.next_due >= current_date)) AS effective
            FROM control_implementation ci
            LEFT JOIN LATERAL (SELECT t.result, t.next_due FROM control_test t WHERE t.control_id = ci.control_id AND t.tenant_id = ci.tenant_id
                               ORDER BY t.tested_at DESC LIMIT 1) lt ON true
            WHERE ci.tenant_id = $1`, [tenantId]));
        if (!Array.isArray(rows)) return null;
        return implementationRollup(rows.map((r: any) => ({ status: String(r.status), effective: !!r.effective })));
    } catch { return null; }
}
