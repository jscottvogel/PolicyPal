import { getSql } from '../../common/db';
import { generateEmbedding } from '../../common/vector-utils';
import { requireAdmin, type ActionHandler } from '../types';
import { computeCoverage } from '../../common/governance/coverage';
import { buildComponentDefinition, loadCatalog, parseCatalog, NIST_CATALOG_URL, type MappingRow } from '../../common/governance/oscal';

const q = async (text: string, params: any[] = []): Promise<any[]> => {
    const r: any = await getSql().query(text, params);
    return Array.isArray(r) ? r : r?.rows ?? [];
};
const toVec = (v: number[]) => `[${v.join(',')}]`;

/** Latest text of a clause (published preferred, else newest version). */
const CLAUSE_TEXT_SQL = `
SELECT cv.clause_id, cv.heading, cv.text, cv.embedding::text AS embedding, c.eid, d.title AS doc_title
FROM clause_version cv JOIN policy_version pv ON pv.id = cv.policy_version_id
JOIN clause c ON c.id = cv.clause_id JOIN policy_document d ON d.id = c.document_id
WHERE cv.clause_id = $1
ORDER BY (pv.status = 'published') DESC, pv.created_at DESC LIMIT 1`;

/** Lazily embed controls missing embeddings for the given framework keys (SCF by default — small set). */
export async function embedControls(frameworkKeys: string[], limit = 100, filter = ''): Promise<number> {
    const rows = await q(
        `SELECT c.id, c.ref, c.title, c.description, c.family FROM control c JOIN control_framework f ON f.id = c.framework_id
         WHERE f.key = ANY($1) AND c.embedding IS NULL AND NOT (c.metadata ? 'stub') ${filter} ORDER BY c.ref LIMIT $2`,
        [frameworkKeys, limit]);
    let n = 0;
    for (let i = 0; i < rows.length; i += 8) {
        await Promise.all(rows.slice(i, i + 8).map(async (c) => {
            const text = `${c.ref} ${c.title}. ${c.family ?? ''}. ${(c.description ?? '').slice(0, 2000)}`;
            const emb = await generateEmbedding(text);
            await q('UPDATE control SET embedding = $1::vector WHERE id = $2', [toVec(emb), c.id]);
            n++;
        }));
    }
    return n;
}

export const actions: Record<string, ActionHandler> = {
    'governance.listFrameworks': async () => {
        const rows = await q(`
            SELECT f.id, f.key, f.name, f.version, f.source, count(c.id)::int AS "controlCount",
                   count(DISTINCT m.control_id)::int AS "mappedControlCount"
            FROM control_framework f LEFT JOIN control c ON c.framework_id = f.id
            LEFT JOIN clause_control_map m ON m.control_id = c.id
            GROUP BY f.id ORDER BY (f.key = 'scf') DESC, f.name`);
        return rows;
    },

    'governance.listControls': async (p) => {
        if (!p?.frameworkKey) throw new Error('frameworkKey required');
        const limit = Math.min(Math.max(Number(p.limit) || 50, 1), 500);
        const offset = Math.max(Number(p.offset) || 0, 0);
        const search = (p.search ?? '').trim();
        const family = (p.family ?? '').trim();
        const status = p.status === 'covered' || p.status === 'gaps' ? p.status : 'all';
        // Same definition as the coverage donut: covered directly, or via an SCF crosswalk (either direction).
        return q(`
            WITH c AS (
              SELECT c.id, c.ref, c.title, c.family, c.description,
                     (c.metadata->>'parent') IS NOT NULL AS enhancement,
                     (SELECT count(*)::int FROM clause_control_map m WHERE m.control_id = c.id) AS direct,
                     (SELECT array_agg(DISTINCT oc.ref ORDER BY oc.ref) FROM control_crosswalk x
                        JOIN control oc ON oc.id = CASE WHEN x.ext_control_id = c.id THEN x.scf_control_id ELSE x.ext_control_id END
                        WHERE (x.ext_control_id = c.id OR x.scf_control_id = c.id)
                          AND EXISTS (SELECT 1 FROM clause_control_map m WHERE m.control_id = oc.id)) AS via
              FROM control c JOIN control_framework f ON f.id = c.framework_id
              WHERE f.key = $1 AND ($2 = '' OR c.ref ILIKE '%' || $2 || '%' OR c.title ILIKE '%' || $2 || '%'
                                    OR c.family ILIKE '%' || $2 || '%' OR c.description ILIKE '%' || $2 || '%')
                AND ($5 = '' OR COALESCE(c.family, 'Other') = $5))
            SELECT c.id, c.ref, c.title, c.family, c.description, c.enhancement,
                   c.direct AS "mappedClauseCount", COALESCE(c.via, '{}') AS "coveredVia",
                   (c.direct > 0 OR c.via IS NOT NULL) AS covered,
                   CASE WHEN c.direct > 0 THEN 'direct' WHEN c.via IS NOT NULL THEN 'crosswalk' ELSE 'none' END AS "coverageType",
                   count(*) OVER ()::int AS "totalCount"
            FROM c
            WHERE ($6 = 'all' OR ($6 = 'covered') = (c.direct > 0 OR c.via IS NOT NULL))
              AND ($7::boolean OR NOT c.enhancement)
            ORDER BY c.family NULLS LAST, regexp_replace(c.ref, '\\d+', '', 'g'),
                     (substring(c.ref from '\\d+'))::int NULLS FIRST, c.ref
            LIMIT $3 OFFSET $4`, [p.frameworkKey, search, limit, offset, family, status, !!p.includeEnhancements]);
    },

    'governance.mapClause': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.clauseId || !p?.controlId) throw new Error('clauseId and controlId required');
        await q(`INSERT INTO clause_control_map (clause_id, control_id, rationale, mapped_by, source)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (clause_id, control_id) DO UPDATE SET rationale = COALESCE(EXCLUDED.rationale, clause_control_map.rationale),
                   mapped_by = EXCLUDED.mapped_by, source = EXCLUDED.source`,
            [p.clauseId, p.controlId, p.rationale ?? null, ctx.email ?? ctx.userId, p.source === 'suggested' ? 'suggested' : 'manual']);
        return {};
    },

    'governance.unmapClause': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.clauseId || !p?.controlId) throw new Error('clauseId and controlId required');
        await q('DELETE FROM clause_control_map WHERE clause_id = $1 AND control_id = $2', [p.clauseId, p.controlId]);
        return {};
    },

    'governance.suggestMappings': async (p) => {
        if (!p?.clauseId) throw new Error('clauseId required');
        const [cl] = await q(CLAUSE_TEXT_SQL, [p.clauseId]);
        if (!cl) throw new Error('Clause not found');
        const limit = Math.min(Number(p.limit) || 8, 25);
        const keys: string[] = p.frameworkKeys?.length ? p.frameworkKeys : ['scf', 'nist-800-53r5'];
        // Lazy: embed any un-embedded SCF controls (seed set is small).
        if (keys.includes('scf')) { try { await embedControls(['scf'], 60); } catch (e) { console.warn('control embed failed', e); } }

        let vec: string | null = cl.embedding ?? null;
        if (!vec) { try { vec = toVec(await generateEmbedding(`${cl.heading ?? ''} ${cl.text}`.slice(0, 8000))); } catch { vec = null; } }
        const exclude = `AND NOT EXISTS (SELECT 1 FROM clause_control_map m WHERE m.clause_id = $2 AND m.control_id = c.id)`;
        let vecRows: any[] = [];
        if (vec) {
            vecRows = await q(`
                SELECT c.id AS "controlId", c.ref, c.title, f.key AS framework, 1 - (c.embedding <=> $1::vector) AS score, 'vector' AS method
                FROM control c JOIN control_framework f ON f.id = c.framework_id
                WHERE f.key = ANY($3) AND c.embedding IS NOT NULL ${exclude}
                ORDER BY c.embedding <=> $1::vector LIMIT $4`, [vec, p.clauseId, keys, limit]);
        }
        // Keyword fallback / complement (ts_rank over control title+description).
        const kwRows = await q(`
            WITH qy AS (SELECT to_tsquery('english', string_agg(quote_literal(lexeme), ' | ')) AS tq
                        FROM unnest(to_tsvector('english', $1)) )
            SELECT c.id AS "controlId", c.ref, c.title, f.key AS framework,
                   ts_rank(to_tsvector('english', coalesce(c.title,'') || ' ' || coalesce(c.description,'')), qy.tq) AS score, 'keyword' AS method
            FROM control c JOIN control_framework f ON f.id = c.framework_id, qy
            WHERE f.key = ANY($3) AND qy.tq IS NOT NULL
              AND to_tsvector('english', coalesce(c.title,'') || ' ' || coalesce(c.description,'')) @@ qy.tq ${exclude}
            ORDER BY score DESC LIMIT $4`, [`${cl.heading ?? ''} ${cl.text}`.slice(0, 4000), p.clauseId, keys, limit]);
        const seen = new Set<string>();
        const out: any[] = [];
        for (const r of [...vecRows, ...kwRows]) {
            if (seen.has(r.controlId)) continue;
            seen.add(r.controlId);
            out.push({ ...r, score: Math.round(Number(r.score) * 1000) / 1000 });
        }
        return out.slice(0, limit);
    },

    'governance.coverage': async (p) => {
        if (!p?.frameworkKey) throw new Error('frameworkKey required');
        return computeCoverage(getSql() as any, p.frameworkKey, { includeEnhancements: !!p.includeEnhancements, gapLimit: p.gapLimit });
    },

    'governance.exportOscal': async (p) => {
        const keys: string[] | null = p?.frameworkKey ? [p.frameworkKey] : null;
        const rows = await q(`
            WITH latest AS (
                SELECT DISTINCT ON (cv.clause_id) cv.clause_id, cv.text, cv.heading
                FROM clause_version cv JOIN policy_version pv ON pv.id = cv.policy_version_id
                ORDER BY cv.clause_id, (pv.status = 'published') DESC, pv.created_at DESC)
            SELECT f.key AS "frameworkKey", f.name AS "frameworkName", f.version AS "frameworkVersion", c.ref AS "controlRef",
                   cl.id AS "clauseId", coalesce(l.heading || ': ', '') || l.text AS "clauseText", cl.eid, d.title AS "documentTitle", m.rationale
            FROM clause_control_map m JOIN control c ON c.id = m.control_id JOIN control_framework f ON f.id = c.framework_id
            JOIN clause cl ON cl.id = m.clause_id JOIN policy_document d ON d.id = cl.document_id
            JOIN latest l ON l.clause_id = cl.id
            WHERE ($1::text[] IS NULL OR f.key = ANY($1))
            ORDER BY f.key, c.ref, d.title, cl.eid`, [keys]);
        const json = buildComponentDefinition(rows as MappingRow[]);
        return { json, implementedRequirements: rows.length };
    },

    'governance.importOscalCatalog': async (p, ctx) => {
        requireAdmin(ctx);
        let doc = p?.json;
        if (typeof doc === 'string') doc = JSON.parse(doc);
        if (!doc) {
            const url = p?.url || NIST_CATALOG_URL;
            if (!/^https:\/\//.test(url)) throw new Error('url must be https');
            const res = await fetch(url);
            if (!res.ok) throw new Error(`Fetch failed: ${res.status}`);
            doc = await res.json();
        }
        const parsed = parseCatalog(doc);
        const frameworkKey = p?.frameworkKey
            || (/800-53/.test(parsed.title) && /rev(ision)?\s*5/i.test(parsed.title) ? 'nist-800-53r5'
                : parsed.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60));
        const r = await loadCatalog(getSql() as any, parsed, frameworkKey, frameworkKey === 'nist-800-53r5' ? 'NIST SP 800-53 Rev 5' : parsed.title);
        return { frameworkKey, controls: r.controls };
    },
};
