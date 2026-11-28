/**
 * Hybrid clause retrieval over clauses_as_of(asOf):
 *   keyword (ts_rank_cd) top-30 + pgvector cosine top-30 -> Reciprocal Rank Fusion
 *   -> Cedar ABAC filter -> 1-hop REFERENCES / EXCEPTION_TO expansion.
 */
import { getSql } from './db';
import { generateEmbedding } from './vector-utils';
import { filterAuthorized, type Profile } from './authz';

export interface RetrievedClause {
    clauseVersionId: string;
    clauseId: string;
    documentId: string;
    docTitle: string;
    versionLabel: string;
    effectiveFrom: string | null;
    eid: string;
    num: string | null;
    heading: string | null;
    text: string;
    sourcePath: string | null;
    score: number;
    viaEdge: string | null;        // null for direct hits; "REFERENCES" | "EXCEPTION_TO" for expansions
    viaClauseId?: string | null;   // the hit this neighbour was reached from
    /** Jurisdictions the clause applies to (clause applicability, else document); empty = all. */
    jurisdictions?: string[];
}

export interface RetrieveArgs {
    query: string;
    asOf?: string | null;          // YYYY-MM-DD; defaults to today
    profile: Profile;
    k?: number;
    maxExpansions?: number;
}

export const RRF_K = 60;
const TOP_N = 30;

/** Reciprocal Rank Fusion. Each list is ids ordered best-first. score = Σ 1/(k + rank), rank 1-based. */
export function rrfFuse(lists: string[][], k = RRF_K): { id: string; score: number }[] {
    const scores = new Map<string, number>();
    for (const list of lists) {
        const seen = new Set<string>();
        list.forEach((id, i) => {
            if (seen.has(id)) return;
            seen.add(id);
            scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1));
        });
    }
    return [...scores.entries()]
        .map(([id, score]) => ({ id, score }))
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

/** Turns a natural-language question into an OR-ed websearch query so recall isn't killed by AND. */
export function toKeywordQuery(q: string): string {
    const words = q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    return [...new Set(words.filter((w) => w.length > 1))].join(' or ');
}

export const today = () => new Date().toISOString().slice(0, 10);

const ROW_COLS = `
    cv.id AS clause_version_id, cv.clause_id, c.document_id, c.eid, cv.num, cv.heading, cv.text,
    cv.applicability, to_char(cv.effective_from, 'YYYY-MM-DD') AS effective_from,
    pv.version_label, pd.title AS doc_title, pd.source_path, pd.jurisdictions AS doc_jurisdictions,
    pd.audience AS doc_audience`;

const ROW_JOINS = `
    JOIN clause c ON c.id = cv.clause_id
    JOIN policy_version pv ON pv.id = cv.policy_version_id
    JOIN policy_document pd ON pd.id = c.document_id AND pd.archived_at IS NULL`;

type Row = Record<string, any>;

const toCandidate = (r: Row) => ({
    id: r.clause_version_id as string,
    applicability: r.applicability,
    docJurisdictions: r.doc_jurisdictions,
    docAudience: r.doc_audience,
    row: r,
});

const toResult = (r: Row, score: number, viaEdge: string | null = null, viaClauseId: string | null = null): RetrievedClause => ({
    clauseVersionId: r.clause_version_id,
    clauseId: r.clause_id,
    documentId: r.document_id,
    docTitle: r.doc_title,
    versionLabel: r.version_label,
    effectiveFrom: r.effective_from,
    eid: r.eid,
    num: r.num,
    heading: r.heading,
    text: r.text,
    sourcePath: r.source_path,
    score,
    viaEdge,
    viaClauseId,
    jurisdictions: (Array.isArray(r.applicability?.jurisdictions) && r.applicability.jurisdictions.length ? r.applicability.jurisdictions : r.doc_jurisdictions) ?? [],
});

export async function retrieve({ query, asOf, profile, k = 6, maxExpansions = 2 }: RetrieveArgs): Promise<RetrievedClause[]> {
    const sql = getSql();
    const d = asOf || today();
    const kw = toKeywordQuery(query);

    let embedding: number[] | null = null;
    try { embedding = await generateEmbedding(query); } catch (e) {
        console.warn('[retrieve] embedding failed, keyword-only:', (e as Error).message);
    }

    const kwP = kw
        ? sql.query(
            `SELECT a.id FROM clauses_as_of($1::date) a, websearch_to_tsquery('english', $2) q
             WHERE a.tsv @@ q ORDER BY ts_rank_cd(a.tsv, q, 32) DESC, a.id LIMIT ${TOP_N}`, [d, kw])
        : Promise.resolve([] as Row[]);
    const vecP = embedding
        ? sql.query(
            `SELECT a.id FROM clauses_as_of($1::date) a WHERE a.embedding IS NOT NULL
             ORDER BY a.embedding <=> $2::vector, a.id LIMIT ${TOP_N}`, [d, JSON.stringify(embedding)])
        : Promise.resolve([] as Row[]);
    const [kwRows, vecRows] = (await Promise.all([kwP, vecP])) as Row[][];

    const fused = rrfFuse([kwRows.map((r) => r.id), vecRows.map((r) => r.id)]);
    if (!fused.length) return [];

    const rows = (await sql.query(
        `SELECT ${ROW_COLS} FROM clause_version cv ${ROW_JOINS} WHERE cv.id = ANY($1::uuid[])`,
        [fused.map((f) => f.id)])) as Row[];
    const byId = new Map(rows.map((r) => [r.clause_version_id as string, r]));

    const authorized = filterAuthorized(profile, fused.filter((f) => byId.has(f.id)).map((f) => toCandidate(byId.get(f.id)!)));
    const scoreOf = new Map(fused.map((f) => [f.id, f.score]));
    const hits = authorized.slice(0, k).map((c) => toResult(c.row, scoreOf.get(c.id)!));
    if (!hits.length) return [];

    // 1-hop expansion over REFERENCES / EXCEPTION_TO, both directions; in-force neighbour versions only.
    const hitClauseIds = hits.map((h) => h.clauseId);
    const edges = (await sql.query(
        `SELECT e.src_clause_id, e.dst_clause_id, e.type::text AS type FROM clause_edge e
         WHERE e.type IN ('REFERENCES','EXCEPTION_TO')
           AND (e.src_clause_id = ANY($1::uuid[]) OR e.dst_clause_id = ANY($1::uuid[]))`,
        [hitClauseIds])) as Row[];

    const have = new Set(hitClauseIds);
    const via = new Map<string, { type: string; from: string; score: number }>();
    for (const e of edges) {
        for (const [from, to] of [[e.src_clause_id, e.dst_clause_id], [e.dst_clause_id, e.src_clause_id]]) {
            if (!have.has(from) || have.has(to)) continue;
            const parent = hits.find((h) => h.clauseId === from)!;
            const s = parent.score * 0.5;
            if (!via.has(to) || via.get(to)!.score < s) via.set(to, { type: e.type, from, score: s });
        }
    }
    if (!via.size) return hits;

    const nRows = (await sql.query(
        `SELECT ${ROW_COLS} FROM clauses_as_of($1::date) cv ${ROW_JOINS} WHERE cv.clause_id = ANY($2::uuid[])`,
        [d, [...via.keys()]])) as Row[];
    const neighbours = filterAuthorized(profile, nRows.map(toCandidate))
        .map((c) => { const v = via.get(c.row.clause_id)!; return toResult(c.row, v.score, v.type, v.from); })
        .sort((a, b) => b.score - a.score)
        .slice(0, maxExpansions);

    return [...hits, ...neighbours];
}
