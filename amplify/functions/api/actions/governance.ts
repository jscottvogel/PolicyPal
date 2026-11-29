import { getSql } from '../../common/db';
import { generateEmbedding } from '../../common/vector-utils';
import { requireAdmin, tenantOf, UserError, type ActionHandler, type ActionContext } from '../types';
import { computeCoverage, countingMapping, staleMapping, mappingStatusExpr, CURRENT_CLAUSE_HASH_SQL, INDICATIVE_LABEL } from '../../common/governance/coverage';
import { buildComponentDefinition, loadCatalog, parseCatalog, NIST_CATALOG_URL, type MappingRow } from '../../common/governance/oscal';
import { appendAudit } from '../../common/audit';

const q = async (text: string, params: any[] = []): Promise<any[]> => {
    const r: any = await getSql().query(text, params);
    return Array.isArray(r) ? r : r?.rows ?? [];
};
const toVec = (v: number[]) => `[${v.join(',')}]`;
const who = (ctx: ActionContext) => ctx.email ?? ctx.userId;

/** Load one mapping (for lifecycle actions). */
async function loadMapping(clauseId: string, controlId: string) {
    const [m] = await q(`SELECT clause_id, control_id, status, method, proposed_by, mapped_by FROM clause_control_map
                         WHERE clause_id = $1 AND control_id = $2`, [clauseId, controlId]);
    if (!m) throw new UserError('Mapping not found');
    return m;
}

/** Separation of duties: the approver/rejecter must not be the proposer (compares user id and email). */
export function assertNotProposer(m: { proposed_by?: string | null; mapped_by?: string | null }, ctx: ActionContext) {
    const proposer = m.proposed_by ?? m.mapped_by ?? null;
    if (proposer && (proposer === ctx.userId || (ctx.email && proposer === ctx.email))) {
        throw new UserError('Forbidden: a mapping cannot be approved or rejected by the person who proposed it');
    }
}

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
            SELECT f.id, f.key, f.name, f.version, f.source, f.catalog_complete AS "catalogComplete", count(DISTINCT c.id)::int AS "controlCount",
                   count(DISTINCT m.control_id) FILTER (WHERE ${countingMapping('m')})::int AS "mappedControlCount",
                   count(DISTINCT m.control_id) FILTER (WHERE m.status = 'proposed')::int AS "proposedControlCount"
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
        // Same definition as the coverage donut: DIRECT = approved+current mapping on this control; crosswalk-only
        // coverage is 'indicative — needs validation' and is NOT counted as covered.
        const rows = await q(`
            WITH c AS (
              SELECT c.id, c.ref, c.title, c.family, c.description,
                     (c.metadata->>'parent') IS NOT NULL AS enhancement,
                     (SELECT count(*)::int FROM clause_control_map m WHERE m.control_id = c.id AND ${countingMapping('m')}) AS direct,
                     (SELECT count(*)::int FROM clause_control_map m WHERE m.control_id = c.id AND m.status = 'proposed') AS proposed,
                     (SELECT count(*)::int FROM clause_control_map m WHERE m.control_id = c.id AND ${staleMapping('m')}) AS stale,
                     (SELECT array_agg(DISTINCT oc.ref ORDER BY oc.ref) FROM control_crosswalk x
                        JOIN control oc ON oc.id = CASE WHEN x.ext_control_id = c.id THEN x.scf_control_id ELSE x.ext_control_id END
                        WHERE (x.ext_control_id = c.id OR x.scf_control_id = c.id)
                          AND EXISTS (SELECT 1 FROM clause_control_map m WHERE m.control_id = oc.id AND ${countingMapping('m')})) AS via
              FROM control c JOIN control_framework f ON f.id = c.framework_id
              WHERE f.key = $1 AND ($2 = '' OR c.ref ILIKE '%' || $2 || '%' OR c.title ILIKE '%' || $2 || '%'
                                    OR c.family ILIKE '%' || $2 || '%' OR c.description ILIKE '%' || $2 || '%')
                AND ($5 = '' OR COALESCE(c.family, 'Other') = $5))
            SELECT c.id, c.ref, c.title, c.family, c.description, c.enhancement,
                   c.direct AS "mappedClauseCount", c.proposed AS "proposedCount", c.stale AS "needsRevalidationCount",
                   COALESCE(c.via, '{}') AS "coveredVia",
                   (c.direct > 0) AS covered,
                   CASE WHEN c.direct > 0 THEN 'direct' WHEN c.via IS NOT NULL THEN 'indicative' ELSE 'none' END AS "coverageType",
                   count(*) OVER ()::int AS "totalCount"
            FROM c
            WHERE ($6 = 'all' OR ($6 = 'covered') = (c.direct > 0))
              AND ($7::boolean OR NOT c.enhancement)
            ORDER BY c.family NULLS LAST, regexp_replace(c.ref, '\\d+', '', 'g'),
                     (substring(c.ref from '\\d+'))::int NULLS FIRST, c.ref
            LIMIT $3 OFFSET $4`, [p.frameworkKey, search, limit, offset, family, status, !!p.includeEnhancements]);
        return rows.map((r) => (r.coverageType === 'indicative' ? { ...r, indicativeLabel: INDICATIVE_LABEL } : r));
    },

    /** Create/update a mapping. Always (re)enters the review queue as status 'proposed'. */
    'governance.mapClause': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.clauseId || !p?.controlId) throw new Error('clauseId and controlId required');
        const fromSuggestion = p.source === 'suggested' || p.method === 'ai';
        const method = fromSuggestion ? 'ai' : 'manual';
        const confidence = Number.isFinite(Number(p.confidence)) && p.confidence != null ? Number(p.confidence) : null;
        await q(`INSERT INTO clause_control_map (clause_id, control_id, rationale, mapped_by, source, status, method, proposed_by, confidence)
                 VALUES ($1, $2, $3, $4, $5, 'proposed', $6, $7, $8)
                 ON CONFLICT (clause_id, control_id) DO UPDATE SET rationale = COALESCE(EXCLUDED.rationale, clause_control_map.rationale),
                   mapped_by = EXCLUDED.mapped_by, source = EXCLUDED.source, status = 'proposed', method = EXCLUDED.method,
                   proposed_by = EXCLUDED.proposed_by, confidence = EXCLUDED.confidence,
                   approved_by = NULL, approved_at = NULL, content_hash_at_approval = NULL`,
            [p.clauseId, p.controlId, p.rationale ?? null, who(ctx), fromSuggestion ? 'suggested' : 'manual', method, ctx.userId, confidence]);
        await appendAudit(getSql(), { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'mapping.created', entityType: 'mapping',
            entityId: `${p.clauseId}:${p.controlId}`, data: { clauseId: p.clauseId, controlId: p.controlId, method, rationale: p.rationale ?? null } });
        return { status: 'proposed', method };
    },

    'governance.unmapClause': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.clauseId || !p?.controlId) throw new Error('clauseId and controlId required');
        const del = await q('DELETE FROM clause_control_map WHERE clause_id = $1 AND control_id = $2 RETURNING status, method, proposed_by', [p.clauseId, p.controlId]);
        if (del.length) {
            await appendAudit(getSql(), { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'mapping.deleted', entityType: 'mapping',
                entityId: `${p.clauseId}:${p.controlId}`, data: { clauseId: p.clauseId, controlId: p.controlId, previous: del[0] } });
        }
        return {};
    },

    /** Review queue: proposed mappings (oldest first), with clause + control context. */
    'governance.listProposedMappings': async (p, ctx) => {
        requireAdmin(ctx);
        const limit = Math.min(Math.max(Number(p?.limit) || 50, 1), 200);
        const offset = Math.max(Number(p?.offset) || 0, 0);
        const statuses = p?.status === 'needs_revalidation' ? null : ['proposed'];
        return q(`
            WITH latest AS (
                SELECT DISTINCT ON (cv.clause_id) cv.clause_id, cv.heading, cv.text
                FROM clause_version cv JOIN policy_version pv ON pv.id = cv.policy_version_id
                ORDER BY cv.clause_id, (pv.status = 'published') DESC, pv.created_at DESC)
            SELECT m.clause_id AS "clauseId", m.control_id AS "controlId", ${mappingStatusExpr('m')} AS status, m.method,
                   m.proposed_by AS "proposedBy", m.created_at AS "createdAt", m.confidence, m.rationale,
                   c.ref AS "controlRef", c.title AS "controlTitle", f.key AS "frameworkKey",
                   d.id AS "documentId", d.title AS "docTitle", cl.eid, l.heading, l.text,
                   (m.proposed_by IS NOT NULL AND (m.proposed_by = $3 OR m.proposed_by = $4)) AS "ownProposal",
                   count(*) OVER ()::int AS "totalCount"
            FROM clause_control_map m JOIN control c ON c.id = m.control_id JOIN control_framework f ON f.id = c.framework_id
            JOIN clause cl ON cl.id = m.clause_id JOIN policy_document d ON d.id = cl.document_id
            LEFT JOIN latest l ON l.clause_id = m.clause_id
            WHERE ${statuses ? `m.status = 'proposed'` : staleMapping('m')}
            ORDER BY m.created_at, d.title, cl.eid
            LIMIT $1 OFFSET $2`, [limit, offset, ctx.userId, ctx.email ?? '']);
    },

    /** Approve a proposed (or needs-revalidation) mapping. Approver must differ from proposer. */
    'governance.approveMapping': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.clauseId || !p?.controlId) throw new UserError('clauseId and controlId required');
        const m = await loadMapping(p.clauseId, p.controlId);
        assertNotProposer(m, ctx);
        const [h] = await q(CURRENT_CLAUSE_HASH_SQL, [p.clauseId]);
        if (!h?.content_hash) throw new UserError('Clause has no versions to approve against');
        const [row] = await q(`UPDATE clause_control_map SET status = 'approved', approved_by = $3, approved_at = now(),
                                  content_hash_at_approval = $4
                               WHERE clause_id = $1 AND control_id = $2 RETURNING approved_at`,
            [p.clauseId, p.controlId, ctx.userId, h.content_hash]);
        await appendAudit(getSql(), { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'mapping.approved', entityType: 'mapping',
            entityId: `${p.clauseId}:${p.controlId}`,
            data: { clauseId: p.clauseId, controlId: p.controlId, previousStatus: m.status, method: m.method, proposedBy: m.proposed_by, contentHash: h.content_hash, comment: p.comment ?? null } });
        return { status: 'approved', approvedBy: ctx.userId, approvedAt: row?.approved_at ?? null, contentHashAtApproval: h.content_hash };
    },

    /** Reject a mapping (kept for history; never counts). Rejecter must differ from proposer. */
    'governance.rejectMapping': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.clauseId || !p?.controlId) throw new UserError('clauseId and controlId required');
        const m = await loadMapping(p.clauseId, p.controlId);
        assertNotProposer(m, ctx);
        await q(`UPDATE clause_control_map SET status = 'rejected', approved_by = NULL, approved_at = NULL, content_hash_at_approval = NULL
                 WHERE clause_id = $1 AND control_id = $2`, [p.clauseId, p.controlId]);
        await appendAudit(getSql(), { tenantId: tenantOf(ctx), actor: ctx.userId, action: 'mapping.rejected', entityType: 'mapping',
            entityId: `${p.clauseId}:${p.controlId}`,
            data: { clauseId: p.clauseId, controlId: p.controlId, previousStatus: m.status, method: m.method, proposedBy: m.proposed_by, reason: p.reason ?? null } });
        return { status: 'rejected' };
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

    /** OSCAL component-definition of DOCUMENTED POLICY coverage: approved + in-force + unchanged mappings only. */
    'governance.exportOscal': async (p, ctx) => {
        const keys: string[] | null = p?.frameworkKey ? [p.frameworkKey] : null;
        const rows = await q(`
            WITH inforce AS (
                SELECT DISTINCT ON (cv.clause_id) cv.clause_id, cv.text, cv.heading
                FROM clauses_as_of(current_date) cv
                ORDER BY cv.clause_id, cv.effective_from DESC NULLS LAST)
            SELECT f.key AS "frameworkKey", f.name AS "frameworkName", f.version AS "frameworkVersion", c.ref AS "controlRef",
                   cl.id AS "clauseId", coalesce(l.heading || ': ', '') || l.text AS "clauseText", cl.eid, d.title AS "documentTitle", m.rationale,
                   m.approved_by AS "approvedBy", m.approved_at AS "approvedAt", t.attribution AS "templateAttribution",
                   lt.tested_at AS "testedAt", lt.next_due AS "testNextDue"
            FROM clause_control_map m JOIN control c ON c.id = m.control_id JOIN control_framework f ON f.id = c.framework_id
            JOIN clause cl ON cl.id = m.clause_id JOIN policy_document d ON d.id = cl.document_id
            JOIN inforce l ON l.clause_id = cl.id
            LEFT JOIN policy_template t ON t.id = d.template_id
            LEFT JOIN control_implementation ci ON ci.control_id = c.id AND ci.tenant_id = $2 AND ci.status = 'tested'
            LEFT JOIN LATERAL (SELECT ct.tested_at, ct.next_due, ct.result FROM control_test ct
                               WHERE ct.control_id = ci.control_id AND ct.tenant_id = ci.tenant_id
                               ORDER BY ct.tested_at DESC LIMIT 1) lt0 ON true
            LEFT JOIN LATERAL (SELECT lt0.tested_at, lt0.next_due
                               WHERE lt0.result = 'pass' AND (lt0.next_due IS NULL OR lt0.next_due >= current_date)) lt ON true
            WHERE ($1::text[] IS NULL OR f.key = ANY($1)) AND ${countingMapping('m')}
            ORDER BY f.key, c.ref, d.title, cl.eid`, [keys, tenantOf(ctx)]);
        const json = buildComponentDefinition(rows as MappingRow[]);
        return { json, implementedRequirements: rows.length, basis: 'policy-documented' };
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
