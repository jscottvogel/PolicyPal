/**
 * Clause persistence: clause tree -> policy_document / policy_version / clause / clause_version
 * (+ REFERENCES / SUPERSEDES edges). Neon HTTP driver; dynamic SQL via sql.query(text, params).
 */
import { createHash, randomUUID } from 'crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { generateEmbedding } from './vector-utils';
import { parseMarkdownToClauses, parseMarkdown, pdfTextToMarkdown, extractTitle, normalizeText, type ParsedClause } from './clause-parser';

export type Sql = NeonQueryFunction<false, false>;
export type VersionStatus = 'draft' | 'review' | 'approved' | 'published' | 'retired';

const q = async (sql: Sql, text: string, params: unknown[] = []): Promise<any[]> =>
    (await sql.query(text, params)) as any[];

export const sha256 = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');

export const slugify = (s: string) =>
    s.toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'policy';

const tokens = (s: string) => new Set(normalizeText(s).split(/[^a-z0-9]+/).filter((t) => t.length > 1));
/** Jaccard similarity over word tokens. */
export const jaccard = (a: string, b: string) => {
    const A = tokens(a), B = tokens(b);
    if (!A.size && !B.size) return 1;
    let inter = 0;
    for (const t of A) if (B.has(t)) inter++;
    return inter / (A.size + B.size - inter);
};

const SIMILARITY_MATCH = 0.85;
const SIMILARITY_SUPERSEDES = 0.5;
const INSERT_BATCH = 40;

interface PriorRow {
    clause_id: string;
    eid: string;
    content_hash: string;
    text: string;
    heading: string | null;
    node_type: string;
    embedding: string | null;
    from_self: boolean;
}

export interface PersistVersionClausesInput {
    documentId: string;
    versionId: string;
    clauses: ParsedClause[];
    /** ISO date (YYYY-MM-DD) copied onto clause_version.effective_from; null for undated drafts. */
    effectiveFrom: string | null;
    effectiveTo?: string | null;
    /** Compute Titan embeddings for new/changed clauses (unchanged clauses copy the prior embedding). */
    embed: boolean;
    /** Version whose clauses are candidates for id re-use (typically the previous published version). */
    priorVersionId?: string | null;
}

export interface PersistVersionClausesResult {
    clauseCount: number;
    /** clause ids in document order */
    clauseIds: string[];
    /** eid -> clause id for this version */
    eidToClauseId: Record<string, string>;
    /** clauses re-used from the prior version whose content changed */
    changedClauseIds: string[];
    /** clauses created for this version */
    newClauseIds: string[];
    /** prior-version clauses not carried into this version */
    removedClauseIds: string[];
}

/**
 * Writes the clause tree of one policy version (idempotent: replaces existing
 * clause_version rows of `versionId`). Stable contract (used by W4 lifecycle.saveDraft/publish).
 *
 * Clause identity re-use, in order: (1) same eId as an existing clause of the document,
 * (2) identical contentHash in the prior version, (3) token Jaccard > 0.85 with a prior clause;
 * otherwise a new `clause` row is created. Embeddings are copied when the hash is unchanged,
 * generated (if `embed`) otherwise. `Section 4.2`-style references become REFERENCES edges
 * (source 'parser').
 */
export async function persistVersionClauses(sql: Sql, input: PersistVersionClausesInput): Promise<PersistVersionClausesResult> {
    const { documentId, versionId, clauses, embed } = input;
    const effectiveFrom = input.effectiveFrom ?? null;
    const effectiveTo = input.effectiveTo ?? null;

    const existing = await q(sql, 'SELECT id, eid FROM clause WHERE document_id = $1', [documentId]);
    const clauseByEid = new Map<string, string>(existing.map((r) => [r.eid, r.id]));

    // Candidates: current rows of this version (re-save) + prior version rows.
    const priorRows = await q(sql, `
        SELECT cv.clause_id, coalesce(cv.eid, c.eid) AS eid, cv.content_hash, cv.text, cv.heading, cv.node_type,
               cv.embedding::text AS embedding, (cv.policy_version_id = $1) AS from_self
        FROM clause_version cv JOIN clause c ON c.id = cv.clause_id
        WHERE cv.policy_version_id = $1 OR cv.policy_version_id = $2
        ORDER BY (cv.policy_version_id = $1) DESC, cv.ordinal`, [versionId, input.priorVersionId ?? null]) as PriorRow[];
    const priorByClause = new Map<string, PriorRow>();
    for (const r of priorRows) {
        const cur = priorByClause.get(r.clause_id);
        if (!cur) priorByClause.set(r.clause_id, r);
        else if (!cur.embedding && r.embedding && cur.content_hash === r.content_hash) cur.embedding = r.embedding;
    }
    const priorVersionRows = priorRows.filter((r) => !r.from_self);
    const priorPool = priorVersionRows.length ? priorVersionRows : priorRows;

    // ---- matching
    const assigned: (string | null)[] = clauses.map(() => null);
    const used = new Set<string>();
    clauses.forEach((c, i) => {
        const id = clauseByEid.get(c.eid);
        if (id && !used.has(id)) { assigned[i] = id; used.add(id); }
    });
    clauses.forEach((c, i) => {
        if (assigned[i] || !c.text) return;
        const hit = priorPool.find((r) => !used.has(r.clause_id) && r.content_hash === c.contentHash && r.node_type === c.nodeType);
        if (hit) { assigned[i] = hit.clause_id; used.add(hit.clause_id); }
    });
    clauses.forEach((c, i) => {
        if (assigned[i] || !c.text) return;
        let best: PriorRow | null = null, bestScore = SIMILARITY_MATCH;
        for (const r of priorPool) {
            if (used.has(r.clause_id) || r.node_type !== c.nodeType) continue;
            const s = jaccard(r.text, c.text);
            if (s > bestScore) { best = r; bestScore = s; }
        }
        if (best) { assigned[i] = best.clause_id; used.add(best.clause_id); }
    });

    // ---- new clause rows
    const newIds: string[] = [], newEids: string[] = [];
    clauses.forEach((c, i) => {
        if (assigned[i]) return;
        const id = randomUUID();
        assigned[i] = id;
        let eid = c.eid;
        if (clauseByEid.has(eid)) eid = `${c.eid}~${id.slice(0, 8)}`; // identity key collision (eid owned by another clause)
        clauseByEid.set(eid, id);
        newIds.push(id); newEids.push(eid);
    });
    if (newIds.length) {
        await q(sql, `INSERT INTO clause (id, document_id, eid)
            SELECT id, $1::uuid, eid FROM unnest($2::uuid[], $3::text[]) AS t(id, eid)`, [documentId, newIds, newEids]);
    }

    const ids = assigned as string[];
    const eidToClauseId: Record<string, string> = {};
    clauses.forEach((c, i) => (eidToClauseId[c.eid] = ids[i]));

    // ---- embeddings
    const embeddings: (string | null)[] = clauses.map(() => null);
    const toEmbed: number[] = [];
    clauses.forEach((c, i) => {
        const prior = priorByClause.get(ids[i]);
        if (prior && prior.content_hash === c.contentHash && prior.embedding) embeddings[i] = prior.embedding;
        else if (embed && c.text.trim()) toEmbed.push(i);
    });
    const CONCURRENCY = 8;
    for (let k = 0; k < toEmbed.length; k += CONCURRENCY) {
        await Promise.all(toEmbed.slice(k, k + CONCURRENCY).map(async (i) => {
            const c = clauses[i];
            const input = c.nodeType === 'section' ? c.text : [c.heading, c.text].filter(Boolean).join('\n');
            try {
                const v = await generateEmbedding(input.slice(0, 20000));
                embeddings[i] = `[${v.join(',')}]`;
            } catch (e) {
                console.error(`embedding failed for ${c.eid}`, e);
            }
        }));
    }

    // ---- clause_version rows (replace)
    await q(sql, 'DELETE FROM clause_version WHERE policy_version_id = $1', [versionId]);
    for (let k = 0; k < clauses.length; k += INSERT_BATCH) {
        const slice = clauses.slice(k, k + INSERT_BATCH);
        const idx = slice.map((_, j) => k + j);
        await q(sql, `
            INSERT INTO clause_version (clause_id, policy_version_id, parent_clause_id, ordinal, depth, node_type, num, heading,
                text, mdast, content_hash, modality, effective_from, effective_to, embedding, eid)
            SELECT t.clause_id, $1::uuid, t.parent_id, t.ordinal, t.depth, t.node_type, t.num, t.heading,
                t.text, t.mdast::jsonb, t.content_hash, t.modality::clause_modality, $2::date, $3::date, t.embedding::vector, t.eid
            FROM unnest($4::uuid[], $5::uuid[], $6::int[], $7::int[], $8::text[], $9::text[], $10::text[],
                        $11::text[], $12::text[], $13::text[], $14::text[], $15::text[], $16::text[])
              AS t(clause_id, parent_id, ordinal, depth, node_type, num, heading, text, mdast, content_hash, modality, embedding, eid)`,
            [versionId, effectiveFrom, effectiveTo,
                idx.map((i) => ids[i]),
                slice.map((c) => (c.parentEid ? eidToClauseId[c.parentEid] ?? null : null)),
                slice.map((c) => c.ordinal),
                slice.map((c) => c.depth),
                slice.map((c) => c.nodeType),
                slice.map((c) => c.num),
                slice.map((c) => c.heading),
                slice.map((c) => c.text),
                slice.map((c) => JSON.stringify(c.mdast ?? null)),
                slice.map((c) => c.contentHash),
                slice.map((c) => c.modality),
                idx.map((i) => embeddings[i]),
                slice.map((c) => c.eid)]);
    }

    // ---- REFERENCES edges (parser-sourced; rebuilt for this version's clauses)
    const numToId = new Map<string, string>();
    clauses.forEach((c, i) => { if (c.num && !numToId.has(c.num)) numToId.set(c.num, ids[i]); });
    const src: string[] = [], dst: string[] = [];
    clauses.forEach((c, i) => {
        for (const r of c.references) {
            const target = numToId.get(r.targetNum) ?? numToId.get(r.targetNum.split('.').slice(0, -1).join('.'));
            if (target && target !== ids[i]) { src.push(ids[i]); dst.push(target); }
        }
    });
    await q(sql, `DELETE FROM clause_edge WHERE source = 'parser' AND type = 'REFERENCES' AND src_clause_id = ANY($1::uuid[])`, [ids]);
    if (src.length) {
        await q(sql, `INSERT INTO clause_edge (src_clause_id, dst_clause_id, type, source)
            SELECT s, d, 'REFERENCES', 'parser' FROM unnest($1::uuid[], $2::uuid[]) AS t(s, d)
            ON CONFLICT (src_clause_id, dst_clause_id, type) DO NOTHING`, [src, dst]);
    }

    const changedClauseIds: string[] = [];
    clauses.forEach((c, i) => {
        const prior = priorVersionRows.find((r) => r.clause_id === ids[i]);
        if (prior && prior.content_hash !== c.contentHash) changedClauseIds.push(ids[i]);
    });
    const idSet = new Set(ids);
    const removedClauseIds = [...new Set(priorVersionRows.map((r) => r.clause_id))].filter((id) => !idSet.has(id));

    return { clauseCount: clauses.length, clauseIds: ids, eidToClauseId, changedClauseIds, newClauseIds: newIds, removedClauseIds };
}

export interface CreateDocumentInput {
    title: string;
    slug?: string;
    sourcePath?: string | null;
    department?: string | null;
    jurisdictions?: string[];
    owner?: string | null;
    versionLabel: string;
    status: VersionStatus;
    effectiveFrom?: string | null;
    sourceHash?: string | null;
    mdast?: unknown;
    createdBy?: string | null;
}

export const workUri = (slug: string) => `/akn/us/doc/policy/policypal/${slug}`;
export const expressionUri = (work: string, effectiveFrom: string | null | undefined, versionLabel: string) =>
    `${work}/eng@${effectiveFrom ?? 'draft'}!v${versionLabel}`;

async function insertVersion(sql: Sql, documentId: string, work: string, input: Omit<CreateDocumentInput, 'title'>) {
    const rows = await q(sql, `
        INSERT INTO policy_version (document_id, version_label, frbr_expression_uri, status, effective_from,
            content_mdast, source_hash, created_by)
        VALUES ($1, $2, $3, $4::version_status, $5::date, $6::jsonb, $7, $8) RETURNING id`,
        [documentId, input.versionLabel, expressionUri(work, input.effectiveFrom, input.versionLabel), input.status,
            input.effectiveFrom ?? null, input.mdast === undefined ? null : JSON.stringify(input.mdast), input.sourceHash ?? null,
            input.createdBy ?? null]);
    const versionId = rows[0].id as string;
    const events = ['created', ...(input.status === 'published' ? ['published'] : [])];
    await q(sql, `INSERT INTO version_event (policy_version_id, event, actor, comment)
        SELECT $1, e, $2, $3 FROM unnest($4::text[]) AS e`, [versionId, input.createdBy ?? 'system', 'ingested', events]);
    return versionId;
}

/** Creates a policy_document (AKN Work) and its first policy_version (Expression). */
export async function createDocumentWithVersion(sql: Sql, input: CreateDocumentInput): Promise<{ documentId: string; versionId: string }> {
    const slug = input.slug ?? slugify(input.title);
    const work = workUri(slug);
    const rows = await q(sql, `
        INSERT INTO policy_document (frbr_work_uri, title, slug, owner, department, jurisdictions, source_path)
        VALUES ($1, $2, $3, $4, $5, $6::text[], $7) RETURNING id`,
        [work, input.title, slug, input.owner ?? null, input.department ?? null, input.jurisdictions ?? [], input.sourcePath ?? null]);
    const documentId = rows[0].id as string;
    const versionId = await insertVersion(sql, documentId, work, { ...input, slug });
    return { documentId, versionId };
}

export interface IngestMarkdownInput {
    title: string;
    markdown: string;
    versionLabel?: string;
    status: VersionStatus;
    effectiveFrom?: string | null;
    sourcePath?: string | null;
    slug?: string;
    department?: string | null;
    jurisdictions?: string[];
    /** defaults to sha256(markdown); pass the file hash for file ingests */
    sourceHash?: string;
    /** default: true when status is published */
    embed?: boolean;
    createdBy?: string | null;
}

export interface IngestResult {
    documentId: string;
    versionId: string;
    clauseCount: number;
    outcome: 'created' | 'new_version' | 'unchanged';
}

/**
 * Ingests Markdown as a document version. If a document with the same source_path (or slug)
 * exists and its latest source_hash differs, a new version is created; publishing closes the
 * prior published version (effective_to = effectiveFrom) and links superseded clauses.
 */
export async function ingestMarkdown(sql: Sql, input: IngestMarkdownInput): Promise<IngestResult> {
    const sourceHash = input.sourceHash ?? sha256(input.markdown);
    const slug = input.slug ?? slugify(input.title);
    const embed = input.embed ?? input.status === 'published';
    const clauses = parseMarkdownToClauses(input.markdown);
    const mdast = parseMarkdown(input.markdown);
    const effectiveFrom = input.effectiveFrom ?? (input.status === 'published' ? new Date().toISOString().slice(0, 10) : null);

    const docs = input.sourcePath
        ? await q(sql, 'SELECT id, frbr_work_uri, slug FROM policy_document WHERE source_path = $1 OR slug = $2 ORDER BY (source_path = $1) DESC LIMIT 1', [input.sourcePath, slug])
        : await q(sql, 'SELECT id, frbr_work_uri, slug FROM policy_document WHERE slug = $1', [slug]);

    if (!docs.length) {
        const { documentId, versionId } = await createDocumentWithVersion(sql, {
            title: input.title, slug, sourcePath: input.sourcePath, department: input.department, jurisdictions: input.jurisdictions,
            versionLabel: input.versionLabel ?? '1.0', status: input.status, effectiveFrom, sourceHash, mdast, createdBy: input.createdBy,
        });
        const r = await persistVersionClauses(sql, { documentId, versionId, clauses, effectiveFrom, embed });
        return { documentId, versionId, clauseCount: r.clauseCount, outcome: 'created' };
    }

    const doc = docs[0];
    const versions = await q(sql, `SELECT id, version_label, status, source_hash, effective_from FROM policy_version
        WHERE document_id = $1 ORDER BY created_at DESC`, [doc.id]);
    const latest = versions[0];
    if (latest && latest.source_hash === sourceHash) {
        const cnt = await q(sql, 'SELECT count(*)::int AS n FROM clause_version WHERE policy_version_id = $1', [latest.id]);
        return { documentId: doc.id, versionId: latest.id, clauseCount: cnt[0].n, outcome: 'unchanged' };
    }
    const prior = versions.find((v) => v.status === 'published') ?? latest ?? null;

    const labels = new Set(versions.map((v) => v.version_label));
    let label = input.versionLabel ?? `${versions.length + 1}.0`;
    for (let n = 2; labels.has(label); n++) label = `${input.versionLabel ?? versions.length + 1}${input.versionLabel ? `-${n}` : `.${n - 1}`}`;

    if (input.status === 'published') {
        await q(sql, `UPDATE clause_version cv SET effective_to = $2::date FROM policy_version pv
            WHERE pv.id = cv.policy_version_id AND pv.document_id = $1 AND pv.status = 'published' AND cv.effective_to IS NULL`, [doc.id, effectiveFrom]);
        await q(sql, `UPDATE policy_version SET effective_to = $2::date
            WHERE document_id = $1 AND status = 'published' AND effective_to IS NULL`, [doc.id, effectiveFrom]);
    }
    const versionId = await insertVersion(sql, doc.id, doc.frbr_work_uri, {
        versionLabel: label, status: input.status, effectiveFrom, sourceHash, mdast, createdBy: input.createdBy,
    });
    await q(sql, 'UPDATE policy_document SET updated_at = now(), title = $2 WHERE id = $1', [doc.id, input.title]);
    const r = await persistVersionClauses(sql, { documentId: doc.id, versionId, clauses, effectiveFrom, embed, priorVersionId: prior?.id ?? null });
    if (input.status === 'published' && prior) await linkSupersedes(sql, prior.id, versionId, r);
    return { documentId: doc.id, versionId, clauseCount: r.clauseCount, outcome: 'new_version' };
}

/**
 * SUPERSEDES edges (new -> old) for clauses that did not keep their identity but are
 * moderately similar (Jaccard 0.5..0.85) to a removed prior clause.
 */
export async function linkSupersedes(sql: Sql, priorVersionId: string, versionId: string, r: PersistVersionClausesResult) {
    if (!r.newClauseIds.length || !r.removedClauseIds.length) return 0;
    const rows = await q(sql, `SELECT clause_id, text, node_type, policy_version_id FROM clause_version
        WHERE (policy_version_id = $1 AND clause_id = ANY($2::uuid[])) OR (policy_version_id = $3 AND clause_id = ANY($4::uuid[]))`,
        [priorVersionId, r.removedClauseIds, versionId, r.newClauseIds]);
    const olds = rows.filter((x) => x.policy_version_id === priorVersionId && x.text);
    const news = rows.filter((x) => x.policy_version_id === versionId && x.text);
    const src: string[] = [], dst: string[] = [], conf: number[] = [];
    for (const n of news) {
        let best: any = null, score = SIMILARITY_SUPERSEDES;
        for (const o of olds) {
            if (o.node_type !== n.node_type) continue;
            const s = jaccard(o.text, n.text);
            if (s >= score) { best = o; score = s; }
        }
        if (best) { src.push(n.clause_id); dst.push(best.clause_id); conf.push(score); }
    }
    if (src.length) {
        await q(sql, `INSERT INTO clause_edge (src_clause_id, dst_clause_id, type, confidence, source, note)
            SELECT s, d, 'SUPERSEDES', c, 'parser', 'version ' || $4 FROM unnest($1::uuid[], $2::uuid[], $3::real[]) AS t(s, d, c)
            ON CONFLICT (src_clause_id, dst_clause_id, type) DO NOTHING`, [src, dst, conf, versionId]);
    }
    return src.length;
}

const titleFromPath = (path: string) => {
    const base = path.split('/').pop()!.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').trim();
    return base.replace(/\b\w/g, (m) => m.toUpperCase());
};

/**
 * Ingests a source file (PDF or text/markdown) as a new version — published by default (CLI migration
 * scripts); the S3 sync passes status 'draft' with no effective date so it goes through review.
 * Unchanged files (same sha256 as the latest version) are skipped.
 */
export async function ingestFileBuffer(sql: Sql, opts: { sourcePath: string; buffer: Uint8Array; effectiveFrom?: string | null; embed?: boolean;
    status?: 'draft' | 'published'; createdBy?: string })
    : Promise<IngestResult & { skipped: boolean }> {
    const sourceHash = sha256(opts.buffer);
    const existing = await q(sql, `SELECT pv.id, pv.document_id, (SELECT count(*)::int FROM clause_version WHERE policy_version_id = pv.id) AS n
        FROM policy_document d JOIN policy_version pv ON pv.document_id = d.id
        WHERE d.source_path = $1 ORDER BY pv.created_at DESC LIMIT 1 `, [opts.sourcePath]);
    if (existing.length && (await q(sql, 'SELECT source_hash FROM policy_version WHERE id = $1', [existing[0].id]))[0].source_hash === sourceHash) {
        return { documentId: existing[0].document_id, versionId: existing[0].id, clauseCount: existing[0].n, outcome: 'unchanged', skipped: true };
    }
    const { isPdf, extractPdfText } = await import('./pdf-extractor');
    const isMd = /\.(md|markdown)$/i.test(opts.sourcePath);
    let text: string;
    if (isPdf(opts.buffer)) text = await extractPdfText(opts.buffer);
    else text = new TextDecoder().decode(opts.buffer);
    const markdown = isMd ? text : pdfTextToMarkdown(text);
    const title = extractTitle(markdown) ?? titleFromPath(opts.sourcePath);
    const status = opts.status ?? 'published';
    const res = await ingestMarkdown(sql, {
        title, markdown, status,
        effectiveFrom: status === 'draft' ? (opts.effectiveFrom ?? null) : (opts.effectiveFrom ?? new Date().toISOString().slice(0, 10)),
        sourcePath: opts.sourcePath, slug: slugify(opts.sourcePath.split('/').pop()!), sourceHash, embed: opts.embed ?? true,
        createdBy: opts.createdBy ?? 'sync',
    });
    return { ...res, skipped: res.outcome === 'unchanged' };
}
