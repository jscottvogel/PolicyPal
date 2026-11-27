/**
 * Framework coverage: a control is covered if a clause maps to it directly, or a clause maps
 * to a crosswalked control (SCF <-> external, either direction).
 */
type Sql = { query: (text: string, params?: any[]) => Promise<any> };
const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.rows ?? []);

export const COVERAGE_SQL = `
WITH fw AS (SELECT id FROM control_framework WHERE key = $1),
ctl AS (SELECT c.id, c.ref, c.title, COALESCE(c.family, 'Other') AS family,
               (c.metadata->>'parent') IS NOT NULL AS enhancement
        FROM control c JOIN fw ON c.framework_id = fw.id),
cov AS (
    SELECT ctl.id, (
        EXISTS (SELECT 1 FROM clause_control_map m WHERE m.control_id = ctl.id)
        OR EXISTS (SELECT 1 FROM control_crosswalk x JOIN clause_control_map m ON m.control_id = x.scf_control_id
                   WHERE x.ext_control_id = ctl.id)
        OR EXISTS (SELECT 1 FROM control_crosswalk x JOIN clause_control_map m ON m.control_id = x.ext_control_id
                   WHERE x.scf_control_id = ctl.id)
    ) AS covered
    FROM ctl)
SELECT ctl.ref, ctl.title, ctl.family, ctl.enhancement, cov.covered
FROM ctl JOIN cov USING (id)`;

export interface CoverageResult {
    frameworkKey: string;
    total: number;
    covered: number;
    percent: number;
    families: { family: string; total: number; covered: number }[];
    gaps: { ref: string; title: string; family: string }[];
}

const refKey = (ref: string) => ref.replace(/\d+/g, (d) => d.padStart(4, '0'));

export function summarizeCoverage(frameworkKey: string, rows: any[], opts: { includeEnhancements?: boolean; gapLimit?: number } = {}): CoverageResult {
    const list = opts.includeEnhancements ? rows : rows.filter((r) => !r.enhancement);
    const fam = new Map<string, { family: string; total: number; covered: number }>();
    for (const r of list) {
        const f = fam.get(r.family) ?? { family: r.family, total: 0, covered: 0 };
        f.total++; if (r.covered) f.covered++;
        fam.set(r.family, f);
    }
    const covered = list.filter((r) => r.covered).length;
    return {
        frameworkKey,
        total: list.length,
        covered,
        percent: list.length ? Math.round((covered / list.length) * 1000) / 10 : 0,
        families: [...fam.values()].sort((a, b) => a.family.localeCompare(b.family)),
        gaps: list.filter((r) => !r.covered).sort((a, b) => refKey(a.ref).localeCompare(refKey(b.ref)))
            .slice(0, opts.gapLimit ?? 500).map((r) => ({ ref: r.ref, title: r.title, family: r.family })),
    };
}

export async function computeCoverage(sql: Sql, frameworkKey: string, opts: { includeEnhancements?: boolean; gapLimit?: number } = {}) {
    const rows = rowsOf(await sql.query(COVERAGE_SQL, [frameworkKey]));
    return summarizeCoverage(frameworkKey, rows, opts);
}
