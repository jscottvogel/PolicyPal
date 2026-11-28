import type { ActionHandler, ActionContext } from '../types';
import { requireAdmin, requireAuth, UserError } from '../types';
import { getSql } from '../../common/db';
import { ingestMarkdown } from '../../common/clause-store';
import { toAkomaNtoso } from '../../common/akn-export';
import { canViewVersion, requireViewVersion } from '../access';

const q = async (text: string, params: unknown[] = []): Promise<any[]> => (await getSql().query(text, params)) as any[];
const need = (v: unknown, name: string) => {
    if (v === undefined || v === null || v === '') throw new UserError(`${name} is required`);
    return v as string;
};
const d = (v: any) => (v ? (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)) : null);

/** Clause tree columns; `$where` selects rows of `cv` (clause_version or clauses_as_of()). */
const treeSql = (from: string, where: string) => `
    SELECT cv.clause_id, cv.id AS clause_version_id, cv.parent_clause_id, coalesce(cv.eid, c.eid) AS eid, cv.num, cv.heading,
           cv.text, cv.node_type, cv.depth, cv.ordinal, cv.modality, cv.applicability, cv.policy_version_id,
           cv.effective_from, cv.effective_to,
           coalesce((SELECT json_agg(json_build_object('framework', f.key, 'ref', ct.ref) ORDER BY f.key, ct.ref)
                     FROM clause_control_map m JOIN control ct ON ct.id = m.control_id
                     JOIN control_framework f ON f.id = ct.framework_id WHERE m.clause_id = cv.clause_id), '[]'::json) AS controls,
           coalesce((SELECT json_agg(json_build_object('type', e.type, 'dstClauseId', e.dst_clause_id, 'dstEid', dc.eid))
                     FROM clause_edge e JOIN clause dc ON dc.id = e.dst_clause_id WHERE e.src_clause_id = cv.clause_id), '[]'::json) AS edges
    FROM ${from} cv JOIN clause c ON c.id = cv.clause_id
    WHERE ${where}
    ORDER BY cv.ordinal`;

const mapTree = (r: any) => ({
    clauseId: r.clause_id,
    clauseVersionId: r.clause_version_id,
    parentClauseId: r.parent_clause_id,
    eid: r.eid,
    num: r.num,
    heading: r.heading,
    text: r.text,
    nodeType: r.node_type,
    depth: r.depth,
    ordinal: r.ordinal,
    modality: r.modality,
    applicability: r.applicability ?? {},
    controls: r.controls ?? [],
    edges: r.edges ?? [],
    versionId: r.policy_version_id,
    effectiveFrom: d(r.effective_from),
    effectiveTo: d(r.effective_to),
});

const mapVersion = (v: any) => ({
    id: v.id,
    documentId: v.document_id,
    versionLabel: v.version_label,
    status: v.status,
    effectiveFrom: d(v.effective_from),
    effectiveTo: d(v.effective_to),
    frbrExpressionUri: v.frbr_expression_uri,
    sourceHash: v.source_hash,
    changeSummary: v.change_summary,
    createdBy: v.created_by,
    createdAt: v.created_at,
    submittedBy: v.submitted_by,
    submittedAt: v.submitted_at,
    approvedBy: v.approved_by,
    approvedAt: v.approved_at,
    clauseCount: v.clause_count !== undefined ? Number(v.clause_count) : undefined,
    origin: v.origin ?? 'human',
    toneProfileVersionId: v.tone_profile_version_id ?? null,
});

const mapDocument = (doc: any) => ({
    id: doc.id,
    title: doc.title,
    slug: doc.slug,
    frbrWorkUri: doc.frbr_work_uri,
    owner: doc.owner,
    department: doc.department,
    jurisdictions: doc.jurisdictions ?? [],
    audience: doc.audience ?? {},
    sourcePath: doc.source_path,
    createdAt: doc.created_at,
    updatedAt: doc.updated_at,
});

/** "Current" version: published & in force today, else latest published, else latest. */
const CURRENT_VERSION_LATERAL = `
    LEFT JOIN LATERAL (
        SELECT pv.* FROM policy_version pv WHERE pv.document_id = d.id
        ORDER BY (pv.status = 'published' AND (pv.effective_from IS NULL OR pv.effective_from <= current_date)
                  AND (pv.effective_to IS NULL OR pv.effective_to > current_date)) DESC,
                 (pv.status = 'published') DESC, pv.created_at DESC
        LIMIT 1) cur ON true`;

/** Non-admins only ever see published versions as "current"; archived documents are hidden from them. */
const currentLateral = (ctx: ActionContext) => ctx.isAdmin ? CURRENT_VERSION_LATERAL : `
    JOIN LATERAL (
        SELECT pv.* FROM policy_version pv WHERE pv.document_id = d.id AND pv.status = 'published'
        ORDER BY ((pv.effective_from IS NULL OR pv.effective_from <= current_date)
                  AND (pv.effective_to IS NULL OR pv.effective_to > current_date)) DESC, pv.created_at DESC
        LIMIT 1) cur ON true`;
const docFilter = (ctx: ActionContext) => (ctx.isAdmin ? 'true' : 'd.archived_at IS NULL');

export const actions: Record<string, ActionHandler> = {
    'library.listDocuments': async (_p, ctx) => {
        requireAuth(ctx);
        const rows = await q(`
            SELECT d.*, cur.id AS cur_id, cur.version_label AS cur_label, cur.status AS cur_status, cur.effective_from AS cur_from,
                   (SELECT count(*) FROM policy_version pv WHERE pv.document_id = d.id
                      AND (${ctx.isAdmin} OR pv.status = 'published'))::int AS version_count,
                   (SELECT count(*) FROM clause_version cv WHERE cv.policy_version_id = cur.id)::int AS clause_count
            FROM policy_document d ${currentLateral(ctx)}
            WHERE ${docFilter(ctx)}
            ORDER BY d.title`);
        return rows.map((r) => ({
            id: r.id, title: r.title, slug: r.slug, department: r.department, jurisdictions: r.jurisdictions ?? [],
            sourcePath: r.source_path, archivedAt: r.archived_at ?? null,
            currentVersion: r.cur_id ? { id: r.cur_id, versionLabel: r.cur_label, status: r.cur_status, effectiveFrom: d(r.cur_from) } : null,
            versionCount: r.version_count, clauseCount: r.clause_count,
        }));
    },

    'library.getDocument': async ({ documentId }, ctx) => {
        requireAuth(ctx);
        need(documentId, 'documentId');
        const docs = await q(`SELECT * FROM policy_document d WHERE id = $1 AND ${docFilter(ctx)}`, [documentId]);
        if (!docs.length) throw new UserError('Document not found');
        const all = await q(`
            SELECT pv.*, (SELECT count(*) FROM clause_version cv WHERE cv.policy_version_id = pv.id)::int AS clause_count
            FROM policy_version pv WHERE pv.document_id = $1 ORDER BY pv.created_at DESC`, [documentId]);
        const sql = getSql();
        const versions = [];
        for (const v of all) if (ctx.isAdmin || v.status === 'published' || (await canViewVersion(sql, ctx, v.id))) versions.push(v);
        if (!versions.length && !ctx.isAdmin) throw new UserError('Document not found');
        return { document: mapDocument(docs[0]), versions: versions.map(mapVersion) };
    },

    'library.getVersionTree': async ({ versionId }, ctx) => {
        requireAuth(ctx);
        need(versionId, 'versionId');
        await requireViewVersion(getSql(), ctx, versionId);
        const v = await q('SELECT * FROM policy_version WHERE id = $1', [versionId]);
        if (!v.length) throw new UserError('Version not found');
        const rows = await q(treeSql('clause_version', 'cv.policy_version_id = $1'), [versionId]);
        return { version: mapVersion(v[0]), clauses: rows.map(mapTree) };
    },

    'library.getClauseHistory': async ({ clauseId }, ctx) => {
        requireAuth(ctx);
        need(clauseId, 'clauseId');
        const all = await q(`
            SELECT cv.id, pv.id AS version_id, pv.version_label, pv.status, coalesce(cv.effective_from, pv.effective_from) AS effective_from,
                   coalesce(cv.effective_to, pv.effective_to) AS effective_to, cv.text, cv.heading, cv.num, cv.content_hash, cv.modality,
                   coalesce(cv.eid, c.eid) AS eid
            FROM clause_version cv JOIN policy_version pv ON pv.id = cv.policy_version_id JOIN clause c ON c.id = cv.clause_id
            WHERE cv.clause_id = $1 ORDER BY pv.created_at DESC`, [clauseId]);
        const sql = getSql();
        const seen = new Map<string, boolean>();
        const rows = [];
        for (const r of all) {
            if (!seen.has(r.version_id)) seen.set(r.version_id, ctx.isAdmin || r.status === 'published' || (await canViewVersion(sql, ctx, r.version_id)));
            if (seen.get(r.version_id)) rows.push(r);
        }
        return rows.map((r) => ({
            clauseVersionId: r.id, versionId: r.version_id, versionLabel: r.version_label, status: r.status,
            effectiveFrom: d(r.effective_from), effectiveTo: d(r.effective_to), text: r.text, heading: r.heading, num: r.num,
            eid: r.eid, modality: r.modality, contentHash: r.content_hash,
        }));
    },

    /** clauses_as_of() only returns published clauses, so no extra filtering is needed beyond auth. */
    'library.clausesAsOf': async ({ documentId, asOf }, ctx) => {
        requireAuth(ctx);
        need(documentId, 'documentId');
        const date = asOf ? String(asOf).slice(0, 10) : new Date().toISOString().slice(0, 10);
        const rows = await q(treeSql('clauses_as_of($2::date)', 'c.document_id = $1'), [documentId, date]);
        return rows.map(mapTree);
    },

    'library.exportAkn': async ({ versionId }, ctx) => {
        requireAuth(ctx);
        need(versionId, 'versionId');
        await requireViewVersion(getSql(), ctx, versionId);
        const v = await q('SELECT * FROM policy_version WHERE id = $1', [versionId]);
        if (!v.length) throw new UserError('Version not found');
        const doc = (await q('SELECT * FROM policy_document WHERE id = $1', [v[0].document_id]))[0];
        const events = await q('SELECT event, actor, created_at FROM version_event WHERE policy_version_id = $1 ORDER BY created_at', [versionId]);
        const clauses = (await q(treeSql('clause_version', 'cv.policy_version_id = $1'), [versionId])).map(mapTree);
        const xml = toAkomaNtoso(
            { title: doc.title, slug: doc.slug, frbrWorkUri: doc.frbr_work_uri, createdAt: doc.created_at },
            { versionLabel: v[0].version_label, frbrExpressionUri: v[0].frbr_expression_uri, status: v[0].status,
              effectiveFrom: d(v[0].effective_from), effectiveTo: d(v[0].effective_to), createdAt: v[0].created_at, events },
            clauses);
        return { xml };
    },

    'library.importMarkdown': async (payload, ctx) => {
        requireAdmin(ctx);
        const title = need(payload?.title, 'title');
        const markdown = need(payload?.markdown, 'markdown');
        const r = await ingestMarkdown(getSql(), {
            title, markdown, versionLabel: payload.versionLabel || undefined, status: 'draft',
            effectiveFrom: payload.effectiveFrom ?? null, department: payload.department ?? null,
            jurisdictions: Array.isArray(payload.jurisdictions) ? payload.jurisdictions : [],
            embed: false, createdBy: ctx.email ?? ctx.userId,
        });
        return { documentId: r.documentId, versionId: r.versionId, clauseCount: r.clauseCount, outcome: r.outcome };
    },

    /** Admin soft-archive (never deletes; versions and approval history are kept). Pass archived=false to restore. */
    'library.archiveDocument': async (p, ctx) => {
        requireAdmin(ctx);
        need(p?.documentId, 'documentId');
        const archive = p.archived !== false;
        const rows = await q(`UPDATE policy_document SET archived_at = CASE WHEN $2 THEN coalesce(archived_at, now()) ELSE NULL END,
                                archived_by = CASE WHEN $2 THEN $3 ELSE NULL END WHERE id = $1 RETURNING id, archived_at`,
            [p.documentId, archive, ctx.email ?? ctx.userId]);
        if (!rows.length) throw new UserError('Document not found');
        return { id: rows[0].id, archivedAt: rows[0].archived_at };
    },

    'library.graph': async ({ documentId } = {}, ctx) => {
        requireAuth(ctx);
        // Nodes: clauses of each document's current version (non-empty text) + any edge endpoints.
        const base = await q(`
            SELECT cv.clause_id AS id, cv.num, cv.heading, cv.text, cv.node_type, d.title AS doc_title, d.id AS document_id
            FROM policy_document d ${currentLateral(ctx)}
            JOIN clause_version cv ON cv.policy_version_id = cur.id
            WHERE ($1::uuid IS NULL OR d.id = $1::uuid) AND cv.node_type <> 'list' AND ${docFilter(ctx)}
            ORDER BY d.title, cv.ordinal LIMIT 1500`, [documentId ?? null]);
        const ids = base.map((r) => r.id);
        const edges = await q(`
            SELECT src_clause_id AS source, dst_clause_id AS target, type, confidence
            FROM clause_edge WHERE src_clause_id = ANY($1::uuid[]) OR dst_clause_id = ANY($1::uuid[])`, [ids]);
        const known = new Set(ids);
        const missing = [...new Set(edges.flatMap((e) => [e.source, e.target]))].filter((id) => !known.has(id));
        const extra = missing.length ? await q(`
            SELECT DISTINCT ON (c.id) c.id, cv.num, cv.heading, cv.text, cv.node_type, d.title AS doc_title, d.id AS document_id
            FROM clause c JOIN policy_document d ON d.id = c.document_id
            JOIN clause_version cv ON cv.clause_id = c.id JOIN policy_version pv ON pv.id = cv.policy_version_id
            WHERE c.id = ANY($1::uuid[]) AND ($2::boolean OR (pv.status = 'published' AND d.archived_at IS NULL))
            ORDER BY c.id, pv.created_at DESC`, [missing, ctx.isAdmin]) : [];
        const label = (r: any) => {
            const t = r.heading || r.text || '';
            const s = t.length > 60 ? t.slice(0, 57) + '…' : t;
            return r.num ? `${r.num} ${s}` : s;
        };
        const nodes = [...base, ...extra];
        const nodeIds = new Set(nodes.map((r) => r.id));
        return {
            nodes: nodes.map((r) => ({ id: r.id, label: label(r), docTitle: r.doc_title, documentId: r.document_id, nodeType: r.node_type })),
            edges: edges.filter((e) => ctx.isAdmin || (nodeIds.has(e.source) && nodeIds.has(e.target)))
                .map((e) => ({ source: e.source, target: e.target, type: e.type, confidence: e.confidence })),
        };
    },
};
