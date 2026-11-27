/**
 * Secure Controls Framework (SCF) import: XLSX parsing (exceljs).
 * Source: https://github.com/securecontrolsframework/securecontrolsframework (CC BY-ND, not shipped in repo;
 * scripts/import-scf.ts downloads the latest workbook).
 */
import ExcelJS from 'exceljs';

export interface ScfControl {
    ref: string;
    title: string;
    description: string;
    family: string;
    crosswalk: Record<string, string[]>; // ext framework key -> refs
}

// Header patterns target the primary column in the official SCF workbook (verified on SCF 2026.3):
// e.g. "NIST 800-53 R5.2" (not R4 / 800-53B baselines), "AICPA TSC 2017:2022 (used for SOC 2)" (not AICPA PMF),
// "PCI DSS 4.0.1" (not the SAQ subsets), "EMEA EU GDPR 2016".
export const EXT_FRAMEWORKS: { key: string; name: string; version?: string; test: RegExp }[] = [
    { key: 'nist-800-53r5', name: 'NIST SP 800-53 Rev 5', version: '5.2', test: /^\s*nist\s*(sp\s*)?800-53\s*r(ev)?\s*5/i },
    { key: 'iso27001-2022', name: 'ISO/IEC 27001:2022', version: '2022', test: /^\s*iso\s*\/?\s*(iec\s*)?27001/i },
    { key: 'soc2-tsc', name: 'AICPA SOC 2 Trust Services Criteria', version: '2017', test: /(aicpa\s*tsc|soc\s*2\s*$)/i },
    { key: 'hipaa', name: 'HIPAA', test: /hipaa/i },
    { key: 'pci-dss-4', name: 'PCI DSS v4.0.1', version: '4.0.1', test: /^\s*pci\s*-?\s*dss(\s*v?4(\.\d+)*)?\s*$/i },
    { key: 'gdpr', name: 'EU GDPR', test: /gdpr/i },
];

const cellText = (v: any): string => {
    if (v == null) return '';
    if (typeof v === 'object') {
        if (v.richText) return v.richText.map((r: any) => r.text).join('');
        if (v.text) return String(v.text);
        if (v.result != null) return String(v.result);
    }
    return String(v);
};

/** Normalise an external ref; NIST "AC-02(01)" -> "AC-2(1)". */
export const normalizeExtRef = (key: string, ref: string): string => {
    const r = ref.trim();
    if (key === 'nist-800-53r5') {
        const m = r.toUpperCase().match(/^([A-Z]{2})-0*(\d+)(?:\s*\(0*(\d+)\))?$/);
        if (m) return `${m[1]}-${m[2]}${m[3] ? `(${m[3]})` : ''}`;
    }
    return r;
};

const splitRefs = (s: string) => s.split(/[\n\r;,]+/).map((x) => x.trim()).filter(Boolean);

export interface ScfParseResult { controls: ScfControl[]; extColumns: Record<string, string> }

/** Parse an SCF workbook buffer. Picks the widest sheet with an "SCF #" header (the main
 *  "SCF 20xx.x" sheet; side sheets like "Change Overview" also carry SCF # but no crosswalks). */
export async function parseScfWorkbook(buf: ArrayBuffer | Buffer): Promise<ScfParseResult> {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as any);
    const sheets = [...wb.worksheets].sort((a, b) => b.columnCount - a.columnCount);
    for (const ws of sheets) {
        let headerRow = 0;
        let headers: string[] = [];
        for (let r = 1; r <= Math.min(10, ws.rowCount); r++) {
            const vals = (ws.getRow(r).values as any[]).map(cellText);
            if (vals.some((v) => /^\s*SCF\s*#\s*$/i.test(v))) { headerRow = r; headers = vals; break; }
        }
        if (!headerRow) continue;
        const find = (re: RegExp) => headers.findIndex((h) => re.test(h));
        const idCol = find(/^\s*SCF\s*#\s*$/i);
        const domainCol = find(/^\s*SCF\s*Domain\s*$/i);
        const titleCol = find(/^\s*SCF\s*Control\s*$/i);
        const descCol = find(/control\s*description/i);
        const ext: Record<string, number[]> = {};
        const extColumns: Record<string, string> = {};
        headers.forEach((h, i) => {
            if (!h || i === idCol) return;
            const fw = EXT_FRAMEWORKS.find((f) => f.test.test(h));
            if (!fw) return;
            // Prefer the primary column per framework (e.g. "NIST 800-53 R5" not "...(moderate)"); keep all as union.
            (ext[fw.key] ??= []).push(i);
            extColumns[fw.key] = extColumns[fw.key] ? `${extColumns[fw.key]} | ${h}` : h;
        });
        const controls: ScfControl[] = [];
        for (let r = headerRow + 1; r <= ws.rowCount; r++) {
            const vals = (ws.getRow(r).values as any[]).map(cellText);
            const ref = vals[idCol]?.trim();
            if (!ref || !/^[A-Z]{3}-\d+/.test(ref)) continue;
            const crosswalk: Record<string, string[]> = {};
            for (const [k, cols] of Object.entries(ext)) {
                const refs = new Set(cols.flatMap((c) => splitRefs(vals[c] ?? '')).map((x) => normalizeExtRef(k, x)));
                if (refs.size) crosswalk[k] = [...refs];
            }
            controls.push({
                ref,
                title: (titleCol >= 0 ? vals[titleCol] : '').trim() || ref,
                description: (descCol >= 0 ? vals[descCol] : '').trim(),
                family: (domainCol >= 0 ? vals[domainCol] : '').trim() || ref.slice(0, 3),
                crosswalk,
            });
        }
        return { controls, extColumns };
    }
    throw new Error('No worksheet with an "SCF #" header found');
}

type Sql = { query: (text: string, params?: any[]) => Promise<any> };
const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.rows ?? []);

async function upsertFramework(sql: Sql, key: string, name: string, version: string | null, source: string) {
    const r = rowsOf(await sql.query(
        `INSERT INTO control_framework (key, name, version, source) VALUES ($1,$2,$3,$4)
         ON CONFLICT (key) DO UPDATE SET name = COALESCE(control_framework.name, EXCLUDED.name)
         RETURNING id`, [key, name, version, source]));
    return r[0].id as string;
}

/** Load SCF controls + crosswalks. Missing external controls are created as stubs (metadata.stub=true). */
export async function loadScf(sql: Sql, controls: ScfControl[], opts: { version?: string; frameworkKey?: string } = {}) {
    const scfId = await upsertFramework(sql, opts.frameworkKey ?? 'scf', 'Secure Controls Framework', opts.version ?? null, 'scf-xlsx');
    // Authoritative import: record version, rebuild crosswalks from the workbook (clause mappings are kept).
    await sql.query(`UPDATE control_framework SET version = COALESCE($2, version), source = 'scf-xlsx' WHERE id = $1`, [scfId, opts.version ?? null]);
    await sql.query(`DELETE FROM control_crosswalk WHERE scf_control_id IN (SELECT id FROM control WHERE framework_id = $1)`, [scfId]);
    const B = 250;
    for (let i = 0; i < controls.length; i += B) {
        const b = controls.slice(i, i + B);
        await sql.query(
            `INSERT INTO control (framework_id, ref, title, description, family, metadata)
             SELECT $1, r, t, d, f, '{}'::jsonb FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS x(r,t,d,f)
             ON CONFLICT (framework_id, ref) DO UPDATE SET title = EXCLUDED.title,
               description = COALESCE(NULLIF(EXCLUDED.description, ''), control.description),
               family = EXCLUDED.family,
               metadata = control.metadata - 'seed'`,
            [scfId, b.map((c) => c.ref), b.map((c) => c.title), b.map((c) => c.description), b.map((c) => c.family)]);
    }
    let crosswalks = 0;
    const frameworks: Record<string, number> = { scf: controls.length };
    for (const fw of EXT_FRAMEWORKS) {
        const pairs = controls.flatMap((c) => (c.crosswalk[fw.key] ?? []).map((e) => [c.ref, e] as const));
        if (!pairs.length) continue;
        const extId = await upsertFramework(sql, fw.key, fw.name, fw.version ?? null, 'scf-xlsx');
        const extRefs = [...new Set(pairs.map((p) => p[1]))];
        frameworks[fw.key] = extRefs.length;
        await sql.query(
            `INSERT INTO control (framework_id, ref, title, family, metadata)
             SELECT $1, r, r, NULL, '{"stub":true}'::jsonb FROM unnest($2::text[]) r
             ON CONFLICT (framework_id, ref) DO NOTHING`, [extId, extRefs]);
        for (let i = 0; i < pairs.length; i += 1000) {
            const p = pairs.slice(i, i + 1000);
            const res = rowsOf(await sql.query(
                `INSERT INTO control_crosswalk (scf_control_id, ext_control_id)
                 SELECT s.id, e.id FROM unnest($3::text[], $4::text[]) AS x(sr, er)
                 JOIN control s ON s.framework_id = $1 AND s.ref = x.sr
                 JOIN control e ON e.framework_id = $2 AND e.ref = x.er
                 ON CONFLICT DO NOTHING RETURNING 1`, [scfId, extId, p.map((x) => x[0]), p.map((x) => x[1])]));
            crosswalks += res.length;
        }
    }
    return { controls: controls.length, crosswalks, frameworks };
}
