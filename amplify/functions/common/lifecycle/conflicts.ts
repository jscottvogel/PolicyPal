/**
 * Conflict detection (LegalRuleML-style): candidate clause pairs from
 * different clauses that are both in force, semantically similar and with
 * overlapping applicability (or opposite deontic modality on a similar topic),
 * then an LLM NLI check labels contradiction | overlap | neutral.
 */
import { completeJson } from '../llm';

type Sql = any;

export interface Applicability { jurisdictions?: string[]; roles?: string[]; departments?: string[]; minTenureMonths?: number }

/** Two applicability scopes overlap unless some dimension is set on both sides and disjoint. */
export function applicabilityOverlaps(a: Applicability = {}, b: Applicability = {}): boolean {
    for (const k of ['jurisdictions', 'roles', 'departments'] as const) {
        const x = a?.[k] ?? [], y = b?.[k] ?? [];
        if (x.length && y.length && !x.some((v) => y.includes(v))) return false;
    }
    return true;
}

const DEONTIC_OPPOSITES: Record<string, string[]> = {
    obligation: ['prohibition', 'permission'],
    prohibition: ['obligation', 'permission'],
    permission: ['prohibition', 'obligation'],
};
export const oppositeModality = (a?: string | null, b?: string | null) =>
    !!a && !!b && (DEONTIC_OPPOSITES[a] ?? []).includes(b);

interface Candidate {
    a_id: string; b_id: string; a_text: string; b_text: string; a_doc: string; b_doc: string;
    a_mod: string | null; b_mod: string | null; a_app: Applicability; b_app: Applicability; sim: number;
}

interface NliResult { label: 'contradiction' | 'overlap' | 'neutral'; score: number; explanation: string }

const NLI_SYSTEM = `You are a policy compliance analyst performing natural-language inference between two policy clauses.
Label "contradiction" if an employee cannot comply with both at the same time for the same situation,
"overlap" if they regulate the same matter redundantly or with inconsistent detail but no hard conflict,
otherwise "neutral". Return {"label": "...", "score": 0..1 confidence, "explanation": "one sentence"}.`;

export async function nliCheck(a: string, b: string): Promise<NliResult> {
    const r = await completeJson<NliResult>(NLI_SYSTEM, `Clause A (${''}):\n${a}\n\nClause B:\n${b}`, 300);
    const label = (['contradiction', 'overlap', 'neutral'] as const).includes(r.label) ? r.label : 'neutral';
    return { label, score: Number(r.score) || 0, explanation: String(r.explanation ?? '') };
}

export async function findCandidates(sql: Sql, documentId?: string | null): Promise<Candidate[]> {
    const doc = documentId ?? null;
    const rows = (await sql`
        WITH f AS (
            SELECT cv.clause_id, cv.text, cv.heading, cv.modality::text AS modality, cv.applicability, cv.embedding, c.document_id
            FROM clauses_as_of(current_date) cv JOIN clause c ON c.id = cv.clause_id
            WHERE cv.embedding IS NOT NULL AND length(cv.text) > 40
        ),
        sim AS (
            SELECT a.clause_id a_id, b.clause_id b_id,
                   coalesce(a.heading || ': ', '') || a.text a_text, coalesce(b.heading || ': ', '') || b.text b_text,
                   a.document_id a_doc, b.document_id b_doc, a.modality a_mod, b.modality b_mod,
                   a.applicability a_app, b.applicability b_app,
                   1 - (a.embedding <=> b.embedding) AS sim
            FROM f a JOIN f b ON a.clause_id < b.clause_id
            WHERE (${doc}::uuid IS NULL OR a.document_id = ${doc}::uuid OR b.document_id = ${doc}::uuid)
        )
        (SELECT * FROM sim WHERE sim > 0.80 ORDER BY sim DESC LIMIT 50)
        UNION
        (SELECT * FROM sim WHERE sim > 0.65
            AND ((a_mod = 'obligation' AND b_mod IN ('prohibition','permission'))
              OR (a_mod = 'prohibition' AND b_mod IN ('obligation','permission'))
              OR (a_mod = 'permission' AND b_mod IN ('obligation','prohibition')))
            ORDER BY sim DESC LIMIT 25)`) as Candidate[];
    return rows.filter((r) => applicabilityOverlaps(r.a_app, r.b_app));
}

export async function detectConflicts(sql: Sql, documentId?: string | null, nli = nliCheck): Promise<{ candidates: number; findings: number; contradictions: number }> {
    const cands = await findCandidates(sql, documentId);
    let findings = 0, contradictions = 0;
    for (const c of cands) {
        let r: NliResult;
        try { r = await nli(c.a_text, c.b_text); } catch (e) { console.warn('NLI failed', e); continue; }
        if (r.label === 'neutral') continue;
        findings++;
        await sql`
            INSERT INTO conflict_finding (clause_a_id, clause_b_id, similarity, label, score, explanation)
            VALUES (${c.a_id}, ${c.b_id}, ${c.sim}, ${r.label}, ${r.score}, ${r.explanation})
            ON CONFLICT (clause_a_id, clause_b_id) DO UPDATE SET
              similarity = EXCLUDED.similarity, label = EXCLUDED.label, score = EXCLUDED.score,
              explanation = EXCLUDED.explanation,
              status = CASE WHEN conflict_finding.status = 'dismissed' THEN 'dismissed' ELSE conflict_finding.status END`;
        if (r.label === 'contradiction') {
            contradictions++;
            await sql`
                INSERT INTO clause_edge (src_clause_id, dst_clause_id, type, confidence, source, note)
                VALUES (${c.a_id}, ${c.b_id}, 'CONFLICTS_WITH', ${r.score}, 'detector', ${r.explanation})
                ON CONFLICT (src_clause_id, dst_clause_id, type) DO UPDATE SET confidence = EXCLUDED.confidence, note = EXCLUDED.note`;
        }
    }
    return { candidates: cands.length, findings, contradictions };
}

export async function listConflicts(sql: Sql, opts: { status?: string; documentId?: string } = {}) {
    const status = opts.status ?? null, doc = opts.documentId ?? null;
    return sql`
        SELECT f.id, f.label, f.score, f.similarity, f.explanation, f.status, f.created_at AS "createdAt",
               f.clause_a_id AS "clauseAId", ca.eid AS "eidA", da.title AS "docA",
               (SELECT text FROM clause_version WHERE clause_id = ca.id ORDER BY effective_from DESC NULLS LAST LIMIT 1) AS "textA",
               f.clause_b_id AS "clauseBId", cb.eid AS "eidB", db.title AS "docB",
               (SELECT text FROM clause_version WHERE clause_id = cb.id ORDER BY effective_from DESC NULLS LAST LIMIT 1) AS "textB"
        FROM conflict_finding f
        JOIN clause ca ON ca.id = f.clause_a_id JOIN policy_document da ON da.id = ca.document_id
        JOIN clause cb ON cb.id = f.clause_b_id JOIN policy_document db ON db.id = cb.document_id
        WHERE (${status}::text IS NULL OR f.status = ${status})
          AND (${doc}::uuid IS NULL OR ca.document_id = ${doc}::uuid OR cb.document_id = ${doc}::uuid)
        ORDER BY (f.label = 'contradiction') DESC, f.score DESC NULLS LAST
        LIMIT 200`;
}

export async function resolveConflict(sql: Sql, id: string, status: 'open' | 'confirmed' | 'dismissed') {
    if (!['open', 'confirmed', 'dismissed'].includes(status)) throw new Error(`Invalid status ${status}`);
    const rows = await sql`UPDATE conflict_finding SET status = ${status} WHERE id = ${id}
        RETURNING id, clause_a_id, clause_b_id, label`;
    if (!rows.length) throw new Error('Conflict not found');
    const f = rows[0];
    if (status === 'dismissed') {
        await sql`DELETE FROM clause_edge WHERE src_clause_id = ${f.clause_a_id} AND dst_clause_id = ${f.clause_b_id}
                  AND type = 'CONFLICTS_WITH' AND source = 'detector'`;
    } else if (status === 'confirmed') {
        await sql`INSERT INTO clause_edge (src_clause_id, dst_clause_id, type, confidence, source)
                  VALUES (${f.clause_a_id}, ${f.clause_b_id}, 'CONFLICTS_WITH', 1.0, 'detector')
                  ON CONFLICT (src_clause_id, dst_clause_id, type) DO UPDATE SET confidence = 1.0`;
    }
    return { id, status };
}
