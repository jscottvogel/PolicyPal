/**
 * Policy coverage (coverage honesty, R1).
 *
 * A mapping COUNTS only when it is approved, its clause is in force today (clauses_as_of(current_date)) and the
 * in-force clause text is unchanged since approval (content_hash = content_hash_at_approval). Approved mappings whose
 * clause text changed are "needs revalidation" and never count.
 *
 *   Direct coverage (headline): a control of the framework is mapped by a counting mapping.
 *   Indicative via crosswalk: covered only through an SCF crosswalk — 'indicative — needs validation'.
 *
 * Frameworks with catalog_complete = false get percent = null (counts only, 'partial catalog').
 */
type Sql = { query: (text: string, params?: any[]) => Promise<any> };
const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.rows ?? []);

export const INDICATIVE_LABEL = 'indicative — needs validation';
export const PARTIAL_CATALOG_NOTE = 'partial catalog';

/**
 * SQL predicate: mapping row alias `m` counts toward coverage (approved + in force + unchanged since approval).
 * Self-contained (no CTE needed), e.g. `WHERE ${countingMapping('m')}`.
 */
export const countingMapping = (m = 'm') => `(${m}.status = 'approved' AND EXISTS (
    SELECT 1 FROM clauses_as_of(current_date) inf
    WHERE inf.clause_id = ${m}.clause_id AND inf.content_hash = ${m}.content_hash_at_approval))`;

/** SQL predicate: approved mapping whose in-force clause text changed since approval. */
export const staleMapping = (m = 'm') => `(${m}.status = 'approved' AND EXISTS (
    SELECT 1 FROM clauses_as_of(current_date) inf
    WHERE inf.clause_id = ${m}.clause_id AND inf.content_hash IS DISTINCT FROM ${m}.content_hash_at_approval)
    AND NOT ${countingMapping(m)})`;

/** SQL expression giving the display status of mapping `m`: proposed | approved | rejected | needs_revalidation. */
export const mappingStatusExpr = (m = 'm') =>
    `CASE WHEN ${m}.status = 'approved' AND NOT ${countingMapping(m)} THEN 'needs_revalidation' ELSE ${m}.status END`;

/** Current in-force content hash of clause `$n` (latest in force today, else latest version). */
export const CURRENT_CLAUSE_HASH_SQL = `
SELECT content_hash FROM (
    (SELECT cv.content_hash, 0 AS pri, cv.effective_from::timestamptz AS at FROM clauses_as_of(current_date) cv WHERE cv.clause_id = $1)
    UNION ALL
    (SELECT cv.content_hash, 1, pv.created_at FROM clause_version cv JOIN policy_version pv ON pv.id = cv.policy_version_id WHERE cv.clause_id = $1)
) x ORDER BY pri, at DESC NULLS LAST LIMIT 1`;

export const COVERAGE_SQL = `
WITH fw AS (SELECT id, catalog_complete FROM control_framework WHERE key = $1),
ctl AS (SELECT c.id, c.ref, c.title, COALESCE(c.family, 'Other') AS family,
               (c.metadata->>'parent') IS NOT NULL AS enhancement
        FROM control c JOIN fw ON c.framework_id = fw.id),
cov AS (
    SELECT ctl.id,
        EXISTS (SELECT 1 FROM clause_control_map m WHERE m.control_id = ctl.id AND ${countingMapping('m')}) AS direct,
        (EXISTS (SELECT 1 FROM control_crosswalk x JOIN clause_control_map m ON m.control_id = x.scf_control_id
                 WHERE x.ext_control_id = ctl.id AND ${countingMapping('m')})
         OR EXISTS (SELECT 1 FROM control_crosswalk x JOIN clause_control_map m ON m.control_id = x.ext_control_id
                    WHERE x.scf_control_id = ctl.id AND ${countingMapping('m')})) AS via_crosswalk,
        EXISTS (SELECT 1 FROM clause_control_map m WHERE m.control_id = ctl.id AND ${staleMapping('m')}) AS stale,
        EXISTS (SELECT 1 FROM clause_control_map m WHERE m.control_id = ctl.id AND m.status = 'proposed') AS proposed
    FROM ctl)
SELECT ctl.ref, ctl.title, ctl.family, ctl.enhancement, cov.direct, (cov.via_crosswalk AND NOT cov.direct) AS indicative,
       cov.direct AS covered, cov.stale, cov.proposed, (SELECT catalog_complete FROM fw) AS catalog_complete
FROM ctl JOIN cov USING (id)`;

export interface CoverageResult {
    frameworkKey: string;
    catalogComplete: boolean;
    total: number;
    /** Direct coverage count (headline). */
    covered: number;
    /** Direct coverage %, null for partial catalogs. */
    percent: number | null;
    indicative: number;
    indicativePercent: number | null;
    indicativeLabel: string;
    needsRevalidation: number;
    proposed: number;
    note: string | null;
    families: { family: string; total: number; covered: number; indicative: number }[];
    gaps: { ref: string; title: string; family: string; indicative: boolean }[];
}

const refKey = (ref: string) => ref.replace(/\d+/g, (d) => d.padStart(4, '0'));
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0);

export function summarizeCoverage(
    frameworkKey: string, rows: any[],
    opts: { includeEnhancements?: boolean; gapLimit?: number; catalogComplete?: boolean } = {},
): CoverageResult {
    const list = opts.includeEnhancements ? rows : rows.filter((r) => !r.enhancement);
    const complete = opts.catalogComplete ?? (rows.length ? !!rows[0].catalog_complete : false);
    const isDirect = (r: any) => !!(r.direct ?? r.covered);
    const fam = new Map<string, { family: string; total: number; covered: number; indicative: number }>();
    for (const r of list) {
        const f = fam.get(r.family) ?? { family: r.family, total: 0, covered: 0, indicative: 0 };
        f.total++; if (isDirect(r)) f.covered++; else if (r.indicative) f.indicative++;
        fam.set(r.family, f);
    }
    const covered = list.filter(isDirect).length;
    const indicative = list.filter((r) => !isDirect(r) && r.indicative).length;
    return {
        frameworkKey,
        catalogComplete: complete,
        total: list.length,
        covered,
        percent: complete ? pct(covered, list.length) : null,
        indicative,
        indicativePercent: complete ? pct(indicative, list.length) : null,
        indicativeLabel: INDICATIVE_LABEL,
        needsRevalidation: list.filter((r) => r.stale).length,
        proposed: list.filter((r) => r.proposed).length,
        note: complete ? null : PARTIAL_CATALOG_NOTE,
        families: [...fam.values()].sort((a, b) => a.family.localeCompare(b.family)),
        gaps: list.filter((r) => !isDirect(r)).sort((a, b) => refKey(a.ref).localeCompare(refKey(b.ref)))
            .slice(0, opts.gapLimit ?? 500).map((r) => ({ ref: r.ref, title: r.title, family: r.family, indicative: !!r.indicative })),
    };
}

export async function computeCoverage(sql: Sql, frameworkKey: string, opts: { includeEnhancements?: boolean; gapLimit?: number } = {}) {
    const rows = rowsOf(await sql.query(COVERAGE_SQL, [frameworkKey]));
    return summarizeCoverage(frameworkKey, rows, opts);
}
