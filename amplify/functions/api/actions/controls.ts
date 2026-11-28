import { getSql } from '../../common/db';
import { requireAdmin, type ActionHandler } from '../types';
import { normalizerFor, looseRefKey, upsertControlText, parseCsv, tableToControls, type ControlText } from '../../common/governance/control-text';
import { mappingStatusExpr } from '../../common/governance/coverage';

const q = async (text: string, params: any[] = []): Promise<any[]> => {
    const r: any = await getSql().query(text, params);
    return Array.isArray(r) ? r : r?.rows ?? [];
};

/** Text provenance for the UI badge. */
export const sourceOf = (metadata: any, frameworkSource: string | null): string => {
    if (metadata?.stub) return 'stub';
    return metadata?.source ?? (frameworkSource === 'oscal-catalog' ? 'oscal' : frameworkSource === 'scf-xlsx' ? 'scf' : frameworkSource ?? 'manual');
};

const CONTROL_SQL = `
SELECT c.id, c.ref, c.title, c.description, c.family, c.metadata, f.key AS framework_key, f.name AS framework_name,
       f.version AS framework_version, f.source AS framework_source
FROM control c JOIN control_framework f ON f.id = c.framework_id`;

export const actions: Record<string, ActionHandler> = {
    'controls.get': async (p) => {
        let row: any;
        if (p?.controlId) [row] = await q(`${CONTROL_SQL} WHERE c.id = $1`, [p.controlId]);
        else if (p?.frameworkKey && p?.ref) {
            [row] = await q(`${CONTROL_SQL} WHERE f.key = $1 AND c.ref = $2`, [p.frameworkKey, p.ref]);
            if (!row) {
                const norm = normalizerFor(p.frameworkKey);
                const want = looseRefKey(norm(String(p.ref)));
                const all = await q(`SELECT c.id, c.ref FROM control c JOIN control_framework f ON f.id = c.framework_id WHERE f.key = $1`, [p.frameworkKey]);
                const hit = all.find((r) => looseRefKey(norm(r.ref)) === want);
                if (hit) [row] = await q(`${CONTROL_SQL} WHERE c.id = $1`, [hit.id]);
            }
        } else throw new Error('controlId or frameworkKey+ref required');
        if (!row) throw new Error('Control not found');

        const isScf = row.framework_key === 'scf';
        // Crosswalks via SCF: SCF control -> its external controls; external control -> SCF controls + their siblings.
        const crosswalks = await q(isScf ? `
            SELECT c.id AS "controlId", f.key AS framework, c.ref, c.title, (c.metadata ? 'stub') AS stub, NULL::text AS via
            FROM control_crosswalk x JOIN control c ON c.id = x.ext_control_id JOIN control_framework f ON f.id = c.framework_id
            WHERE x.scf_control_id = $1 ORDER BY f.key, c.ref LIMIT 500` : `
            WITH s AS (SELECT scf_control_id AS id FROM control_crosswalk WHERE ext_control_id = $1)
            SELECT c.id AS "controlId", f.key AS framework, c.ref, c.title, (c.metadata ? 'stub') AS stub, NULL::text AS via
            FROM s JOIN control c ON c.id = s.id JOIN control_framework f ON f.id = c.framework_id
            UNION
            SELECT DISTINCT c.id, f.key, c.ref, c.title, (c.metadata ? 'stub'), sc.ref
            FROM s JOIN control_crosswalk x ON x.scf_control_id = s.id JOIN control sc ON sc.id = s.id
            JOIN control c ON c.id = x.ext_control_id JOIN control_framework f ON f.id = c.framework_id
            WHERE c.id <> $1
            ORDER BY 2, 3 LIMIT 500`, [row.id]);
        const seen = new Set<string>();
        const xw = crosswalks.filter((c) => (seen.has(c.controlId) ? false : (seen.add(c.controlId), true)))
            .map((c) => ({ controlId: c.controlId, framework: c.framework, ref: c.ref, title: c.title, stub: !!c.stub, via: c.via ?? undefined }));

        const mappedClauses = await q(`
            WITH latest AS (
                SELECT DISTINCT ON (cv.clause_id) cv.clause_id, cv.heading, cv.text
                FROM clause_version cv JOIN policy_version pv ON pv.id = cv.policy_version_id
                WHERE cv.clause_id IN (SELECT clause_id FROM clause_control_map WHERE control_id = $1)
                ORDER BY cv.clause_id, (pv.status = 'published') DESC, pv.created_at DESC)
            SELECT m.clause_id AS "clauseId", cl.eid, d.id AS "documentId", d.title AS "docTitle", l.heading, l.text,
                   m.rationale, m.source, ${mappingStatusExpr('m')} AS status, m.method, m.proposed_by AS "proposedBy",
                   m.approved_by AS "approvedBy", m.approved_at AS "approvedAt"
            FROM clause_control_map m JOIN clause cl ON cl.id = m.clause_id JOIN policy_document d ON d.id = cl.document_id
            LEFT JOIN latest l ON l.clause_id = m.clause_id
            WHERE m.control_id = $1 ORDER BY d.title, cl.eid`, [row.id]);

        const md = row.metadata ?? {};
        return {
            control: {
                id: row.id, ref: row.ref, title: row.title, description: row.description, family: row.family,
                source: sourceOf(md, row.framework_source), stub: !!md.stub,
                textFrom: md.textFrom, retrieved: md.retrieved, attribution: md.attribution, licenseNote: md.licenseNote, url: md.url,
            },
            framework: { key: row.framework_key, name: row.framework_name, version: row.framework_version, source: row.framework_source },
            crosswalks: xw,
            mappedClauses,
        };
    },

    'controls.textStatus': async () => {
        const rows = await q(`
            SELECT f.key, f.name, f.version, f.source AS "frameworkSource", count(c.id)::int AS total,
                   count(c.id) FILTER (WHERE NOT (c.metadata ? 'stub') AND coalesce(c.description, '') <> '')::int AS "withText",
                   count(c.id) FILTER (WHERE c.metadata ? 'stub')::int AS stub,
                   mode() WITHIN GROUP (ORDER BY c.metadata->>'source') AS "textSource",
                   max(c.metadata->>'retrieved') AS retrieved
            FROM control_framework f LEFT JOIN control c ON c.framework_id = f.id
            GROUP BY f.id ORDER BY f.key`);
        return rows.map((r) => ({
            ...r,
            source: r.textSource ?? (r.frameworkSource === 'oscal-catalog' ? 'oscal' : r.frameworkSource === 'scf-xlsx' && r.key === 'scf' ? 'scf' : r.stub ? 'stub' : r.frameworkSource),
            licensed: ['iso27001-2022', 'pci-dss-4', 'soc2-tsc'].includes(r.key),
        }));
    },

    'controls.importText': async (p, ctx) => {
        requireAdmin(ctx);
        const key = String(p?.frameworkKey ?? '').trim();
        if (!/^[a-z0-9][a-z0-9.-]{1,60}$/.test(key)) throw new Error('frameworkKey required (lowercase, e.g. iso27001-2022)');
        if (typeof p?.csv === 'string' && p.csv.length > 10_000_000) throw new Error('CSV too large (max 10 MB)');
        const input: any[] = typeof p?.csv === 'string' && p.csv.trim() ? tableToControls(parseCsv(p.csv)) : Array.isArray(p?.rows) ? p.rows : [];
        const rows: ControlText[] = input
            .map((r: any) => ({ ref: String(r?.ref ?? '').trim(), title: String(r?.title ?? '').trim(), text: String(r?.text ?? '').trim(), family: r?.family ? String(r.family).trim() : undefined }))
            .filter((r: ControlText) => r.ref && (r.text || r.title));
        if (!rows.length) throw new Error('rows required: [{ref, title, text, family?}]');
        if (rows.length > 5000) throw new Error('Too many rows (max 5000)');
        for (const r of rows) { if (!r.title) r.title = r.ref; r.text = r.text.slice(0, 20000); }
        const r = await upsertControlText(getSql() as any, rows, {
            frameworkKey: key, source: 'licensed-upload',
            meta: { licenseNote: String(p?.licenseNote ?? '').slice(0, 500) || 'Customer-supplied licensed copy', retrieved: new Date().toISOString().slice(0, 10), uploadedBy: ctx.email ?? ctx.userId },
            insertUnmatched: !!p?.insertUnmatched,
        });
        return { ...r, unmatchedDb: r.unmatchedDb.slice(0, 100), unmatchedCount: r.unmatchedDb.length };
    },
};
