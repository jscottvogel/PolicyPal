/**
 * Policy version lifecycle (AKN <lifecycle>): draft -> review -> approved -> published -> retired.
 * Every transition writes a version_event row.
 */
import { createHash } from 'crypto';
import { parseMarkdownToClauses, parseMarkdown } from '../clause-parser';
import { persistVersionClauses, linkSupersedes } from '../clause-store';
import { generateEmbedding } from '../vector-utils';
import { takeSnapshot } from '../governance/scorecard';
import {
    extractClauseMarkers, formatMarker, markdownToProsemirror, prosemirrorToMarkdown, stripClauseMarkers, type PMNode,
} from './prosemirror';

type Sql = any;

export interface Actor { userId: string; isAdmin: boolean }

export type Transition = 'submit' | 'approve' | 'reject' | 'publish' | 'retire';
export type Status = 'draft' | 'review' | 'approved' | 'published' | 'retired';

export const TRANSITIONS: Record<Transition, { from: Status[]; to: Status; admin: boolean; event: string }> = {
    submit: { from: ['draft'], to: 'review', admin: false, event: 'submitted' },
    approve: { from: ['review'], to: 'approved', admin: true, event: 'approved' },
    reject: { from: ['review'], to: 'draft', admin: false, event: 'rejected' },
    publish: { from: ['approved'], to: 'published', admin: true, event: 'published' },
    retire: { from: ['published', 'approved'], to: 'retired', admin: true, event: 'retired' },
};

/** Throws unless `action` is allowed from `status` for this actor. Returns the target status. */
export function assertTransition(action: Transition, status: Status, actor: Pick<Actor, 'isAdmin'>): Status {
    const t = TRANSITIONS[action];
    if (!t) throw new Error(`Unknown transition ${action}`);
    if (t.admin && !actor.isAdmin) throw new Error(`Forbidden: ${action} requires admin`);
    if (!t.from.includes(status)) throw new Error(`Invalid transition: cannot ${action} a ${status} version`);
    return t.to;
}

export const todayISO = (d = new Date()) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const logEvent = (sql: Sql, versionId: string, event: string, actor: string | null, comment?: string | null) =>
    sql`INSERT INTO version_event (policy_version_id, event, actor, comment) VALUES (${versionId}, ${event}, ${actor}, ${comment ?? null})`;

async function getVersion(sql: Sql, versionId: string) {
    const rows = await sql`
        SELECT pv.*, d.frbr_work_uri FROM policy_version pv JOIN policy_document d ON d.id = pv.document_id
        WHERE pv.id = ${versionId}`;
    if (!rows.length) throw new Error('Version not found');
    return rows[0];
}

/** Markdown (with clause markers) rebuilt from clause_version rows; used when a version has no editor JSON. */
export async function versionMarkdown(sql: Sql, versionId: string): Promise<string> {
    const rows = await sql`
        SELECT cv.clause_id, coalesce(cv.eid, c.eid) AS eid, cv.node_type, cv.depth, cv.heading, cv.text, cv.num
        FROM clause_version cv JOIN clause c ON c.id = cv.clause_id
        WHERE cv.policy_version_id = ${versionId} ORDER BY cv.ordinal`;
    return clausesToMarkdown(rows);
}

export interface ClauseRow { clause_id: string; eid: string; node_type: string; depth: number; heading: string | null; text: string; num?: string | null }

/**
 * Rebuild markdown from clause rows. Sections start at '##' so no unique H1 is
 * produced (the parser would otherwise treat it as the document title).
 * Headings and paragraphs carry clause markers; list items are emitted as lists.
 */
export function clausesToMarkdown(rows: ClauseRow[]): string {
    const parts: string[] = [];
    const listDepth: number[] = []; // depths of open 'list' nodes
    let listBuf: string[] = [];
    const flushList = () => { if (listBuf.length) { parts.push(listBuf.join('\n')); listBuf = []; } };
    for (const r of rows) {
        const marker = formatMarker({ clauseId: r.clause_id, eid: r.eid });
        while (listDepth.length && r.depth <= listDepth[listDepth.length - 1]) listDepth.pop();
        if (r.node_type === 'list') { if (!listDepth.length) flushList(); listDepth.push(r.depth); continue; }
        if (r.node_type === 'listItem' && listDepth.length) {
            const pad = '  '.repeat(listDepth.length - 1);
            const num = r.num && !/^\d+$/.test(r.num) ? `${r.num} ` : '';
            listBuf.push(`${pad}- ${num}${r.text.trim()}`);
            continue;
        }
        flushList();
        if (r.node_type === 'section') {
            const lvl = Math.min(6, Math.max(2, (r.depth ?? 0) + 2));
            parts.push(`${marker}\n${'#'.repeat(lvl)} ${r.num ? r.num + ' ' : ''}${r.heading ?? r.text}`);
        } else if (r.text?.trim()) {
            const num = r.num ? `${r.num} ` : '';
            parts.push(r.node_type === 'table' ? r.text.trim().split('\n').join('\n\n') : `${marker}\n${num}${r.text.trim()}`);
        }
    }
    flushList();
    return parts.join('\n\n') + '\n';
}

export async function createDraft(sql: Sql, p: { documentId: string; fromVersionId?: string; versionLabel: string }, actor: Actor) {
    if (!p.documentId || !p.versionLabel) throw new Error('documentId and versionLabel required');
    const docs = await sql`SELECT id, frbr_work_uri FROM policy_document WHERE id = ${p.documentId}`;
    if (!docs.length) throw new Error('Document not found');
    const src = p.fromVersionId
        ? (await sql`SELECT * FROM policy_version WHERE id = ${p.fromVersionId} AND document_id = ${p.documentId}`)[0]
        : (await sql`SELECT * FROM policy_version WHERE document_id = ${p.documentId}
                     ORDER BY (status = 'published') DESC, effective_from DESC NULLS LAST, created_at DESC LIMIT 1`)[0];
    if (p.fromVersionId && !src) throw new Error('fromVersionId not found for this document');

    const uri = `${docs[0].frbr_work_uri}/eng@draft-${p.versionLabel}-${Date.now().toString(36)}`;
    const [v] = await sql`
        INSERT INTO policy_version (document_id, version_label, frbr_expression_uri, status, content_mdast,
                                    content_prosemirror, source_hash, created_by, change_summary)
        VALUES (${p.documentId}, ${p.versionLabel}, ${uri}, 'draft', ${src?.content_mdast ? JSON.stringify(src.content_mdast) : null}::jsonb,
                ${src?.content_prosemirror ? JSON.stringify(src.content_prosemirror) : null}::jsonb, ${src?.source_hash ?? null},
                ${actor.userId}, ${src ? `Draft from ${src.version_label}` : 'New draft'})
        RETURNING id`;

    if (src) {
        await sql`
            INSERT INTO clause_version (clause_id, policy_version_id, parent_clause_id, ordinal, depth, node_type, num,
                                        heading, text, mdast, content_hash, modality, applicability, embedding, eid)
            SELECT clause_id, ${v.id}, parent_clause_id, ordinal, depth, node_type, num,
                   heading, text, mdast, content_hash, modality, applicability, embedding, eid
            FROM clause_version WHERE policy_version_id = ${src.id}`;
        if (!src.content_prosemirror) {
            const pm = markdownToProsemirror(await versionMarkdown(sql, v.id));
            await sql`UPDATE policy_version SET content_prosemirror = ${JSON.stringify(pm)}::jsonb WHERE id = ${v.id}`;
        }
    }
    await logEvent(sql, v.id, 'created', actor.userId, src ? `from ${src.version_label}` : null);
    return { versionId: v.id as string };
}

/**
 * Apply clause markers from the editor to freshly parsed clauses: when a marker
 * precedes a block whose text matches a parsed clause, that clause keeps the
 * marker's eid (looked up from clauseId when possible) so persistVersionClauses
 * re-uses the same persistent clause id.
 */
export function applyMarkerEids<T extends { eid: string; heading?: string | null; text: string; num?: string | null; parentEid?: string | null }>(
    clauses: T[], markers: { marker: { clauseId?: string; eid?: string }; text: string; heading: boolean }[],
    eidByClauseId: Map<string, string> = new Map(),
): T[] {
    const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
    const withNum = (c: T, s: string | null | undefined) => norm(c.num ? `${c.num} ${s ?? ''}` : s);
    const used = new Set<number>();
    const taken = new Set<string>();
    const assigned = clauses.map(() => null as string | null);
    markers.forEach((m) => {
        const eid = (m.marker.clauseId && eidByClauseId.get(m.marker.clauseId)) || m.marker.eid;
        if (!eid || taken.has(eid)) return;
        const t = norm(m.text);
        const idx = clauses.findIndex((c, i) => !used.has(i) &&
            (m.heading
                ? norm(c.heading) === t || withNum(c, c.heading) === t
                : (norm(c.text) === t || withNum(c, c.text) === t || t.endsWith(norm(c.text)) && norm(c.text).length > 20 || (t.length > 20 && norm(c.text).includes(t)))));
        if (idx < 0) return;
        used.add(idx); taken.add(eid); assigned[idx] = eid;
    });
    // ensure no collision: parsed clauses whose auto-eid equals an assigned override get suffixed
    const rename = new Map<string, string>();
    const out = clauses.map((c, i) => {
        let eid = c.eid;
        if (assigned[i]) eid = assigned[i]!;
        else if (taken.has(c.eid)) { let k = 2; while (taken.has(`${c.eid}_${k}`)) k++; eid = `${c.eid}_${k}`; taken.add(eid); }
        else taken.add(c.eid);
        if (eid !== c.eid) rename.set(c.eid, eid);
        return eid === c.eid ? c : { ...c, eid };
    });
    // keep the tree consistent: children point at their parent's new eid
    return out.map((c) => (c.parentEid && rename.has(c.parentEid) ? { ...c, parentEid: rename.get(c.parentEid)! } : c));
}

export async function saveDraft(sql: Sql, p: { versionId: string; prosemirror?: PMNode; markdown?: string }, actor: Actor) {
    const v = await getVersion(sql, p.versionId);
    if (v.status !== 'draft') throw new Error(`Only draft versions can be edited (status: ${v.status})`);
    const markdown = p.markdown ?? (p.prosemirror ? prosemirrorToMarkdown(p.prosemirror) : null);
    if (!markdown) throw new Error('markdown or prosemirror required');
    const prosemirror = p.prosemirror ?? markdownToProsemirror(markdown);

    const markers = extractClauseMarkers(markdown);
    const ids = markers.map((m) => m.marker.clauseId).filter((x): x is string => !!x);
    const eidRows = ids.length ? await sql`SELECT id, eid FROM clause WHERE document_id = ${v.document_id} AND id = ANY(${ids}::uuid[])` : [];
    const eidByClauseId = new Map<string, string>(eidRows.map((r: any) => [r.id, r.eid]));
    const clean = stripClauseMarkers(markdown);
    const clauses = applyMarkerEids(parseMarkdownToClauses(clean), markers, eidByClauseId);

    const prior = (await sql`SELECT id FROM policy_version WHERE document_id = ${v.document_id} AND status = 'published'
                             AND id <> ${v.id} ORDER BY effective_from DESC NULLS LAST LIMIT 1`)[0];
    await persistVersionClauses(sql, {
        documentId: v.document_id, versionId: v.id, clauses, effectiveFrom: null, embed: false,
        priorVersionId: prior?.id ?? null,
    });
    await sql`UPDATE policy_version SET content_prosemirror = ${JSON.stringify(prosemirror)}::jsonb,
              content_mdast = ${JSON.stringify(parseMarkdown(clean))}::jsonb,
              source_hash = ${createHash('sha256').update(markdown).digest('hex')} WHERE id = ${v.id}`;
    await logEvent(sql, v.id, 'saved', actor.userId, `${clauses.length} clauses`);
    return { clauseCount: clauses.length };
}

/** Canonical content hash of a version's clauses (used as approval_hash). */
export async function contentHash(sql: Sql, versionId: string): Promise<string> {
    const rows = await sql`SELECT coalesce(cv.eid, c.eid) AS eid, cv.heading, cv.text FROM clause_version cv JOIN clause c ON c.id = cv.clause_id
                           WHERE cv.policy_version_id = ${versionId} ORDER BY cv.ordinal`;
    const h = createHash('sha256');
    for (const r of rows) h.update(`${r.eid}\u0000${r.heading ?? ''}\u0000${r.text}\u0001`);
    return h.digest('hex');
}

const toVec = (v: number[]) => `[${v.join(',')}]`;

/** Fill missing embeddings: copy from earlier versions with identical content, else call Bedrock. */
export async function fillEmbeddings(sql: Sql, versionId: string, embed = generateEmbedding): Promise<number> {
    await sql`UPDATE clause_version cv SET embedding = p.embedding
              FROM clause_version p
              WHERE cv.policy_version_id = ${versionId} AND cv.embedding IS NULL
                AND p.clause_id = cv.clause_id AND p.content_hash = cv.content_hash AND p.embedding IS NOT NULL
                AND p.id <> cv.id`;
    const rows = await sql`SELECT id, heading, text FROM clause_version WHERE policy_version_id = ${versionId} AND embedding IS NULL`;
    for (const r of rows) {
        const vec = await embed(`${r.heading ? r.heading + '\n' : ''}${r.text}`.slice(0, 20000));
        await sql`UPDATE clause_version SET embedding = ${toVec(vec)}::vector WHERE id = ${r.id}`;
    }
    return rows.length;
}

export async function transition(
    sql: Sql, action: Transition, p: { versionId: string; comment?: string; effectiveFrom?: string }, actor: Actor,
    opts: { embed?: (t: string) => Promise<number[]> } = {},
) {
    const v = await getVersion(sql, p.versionId);
    const to = assertTransition(action, v.status, actor);
    let comment = p.comment ?? null;

    if (action === 'submit') {
        const n = (await sql`SELECT count(*)::int n FROM clause_version WHERE policy_version_id = ${v.id}`)[0].n;
        if (!n) throw new Error('Cannot submit an empty version');
        await sql`UPDATE policy_version SET status = 'review', submitted_by = ${actor.userId}, submitted_at = now() WHERE id = ${v.id}`;
    } else if (action === 'approve') {
        if (v.submitted_by && v.submitted_by === actor.userId) {
            // Separation of duties: allowed (single-admin orgs) but recorded.
            comment = `[self-approval] ${comment ?? ''}`.trim();
        }
        const hash = await contentHash(sql, v.id);
        await sql`UPDATE policy_version SET status = 'approved', approved_by = ${actor.userId}, approved_at = now(),
                  approval_hash = ${hash} WHERE id = ${v.id}`;
    } else if (action === 'reject') {
        await sql`UPDATE policy_version SET status = 'draft', approved_by = NULL, approved_at = NULL, approval_hash = NULL WHERE id = ${v.id}`;
    } else if (action === 'publish') {
        await publish(sql, v, p.effectiveFrom ?? todayISO(), opts.embed);
        await takeSnapshot(sql as any, 'publish').catch((e) => console.error('scorecard snapshot failed', e));
    } else if (action === 'retire') {
        const end = p.effectiveFrom ?? todayISO();
        await sql`UPDATE policy_version SET status = 'retired', effective_to = coalesce(effective_to, ${end}::date) WHERE id = ${v.id}`;
        await sql`UPDATE clause_version SET effective_to = ${end}::date
                  WHERE policy_version_id = ${v.id} AND (effective_to IS NULL OR effective_to > ${end}::date)`;
    }
    await logEvent(sql, v.id, TRANSITIONS[action].event, actor.userId, comment);
    return { status: to };
}

async function publish(sql: Sql, v: any, effectiveFrom: string, embed?: (t: string) => Promise<number[]>) {
    if (!ISO_DATE.test(effectiveFrom)) throw new Error('effectiveFrom must be YYYY-MM-DD');
    const hash = await contentHash(sql, v.id);
    if (v.approval_hash && v.approval_hash !== hash) throw new Error('Content changed since approval; re-submit for review');

    const prior = (await sql`
        SELECT id, effective_from::text AS effective_from FROM policy_version
        WHERE document_id = ${v.document_id} AND status = 'published' AND id <> ${v.id}
          AND (effective_to IS NULL OR effective_to > ${effectiveFrom}::date)
        ORDER BY effective_from DESC NULLS LAST LIMIT 1`)[0];
    if (prior?.effective_from && prior.effective_from >= effectiveFrom) {
        throw new Error(`effectiveFrom must be after the current version's effective date (${prior.effective_from})`);
    }

    await fillEmbeddings(sql, v.id, embed);

    if (prior) {
        await sql`UPDATE policy_version SET effective_to = ${effectiveFrom}::date WHERE id = ${prior.id}`;
        await sql`UPDATE clause_version SET effective_to = ${effectiveFrom}::date
                  WHERE policy_version_id = ${prior.id} AND (effective_to IS NULL OR effective_to > ${effectiveFrom}::date)`;
    }
    const uri = `${v.frbr_work_uri}/eng@${effectiveFrom}`;
    const clash = (await sql`SELECT 1 FROM policy_version WHERE frbr_expression_uri = ${uri} AND id <> ${v.id}`).length;
    await sql`UPDATE policy_version SET status = 'published', effective_from = ${effectiveFrom}::date, effective_to = NULL,
              frbr_expression_uri = ${clash ? v.frbr_expression_uri : uri} WHERE id = ${v.id}`;
    await sql`UPDATE clause_version SET effective_from = ${effectiveFrom}::date, effective_to = NULL WHERE policy_version_id = ${v.id}`;

    if (prior) await addSupersedesEdges(sql, prior.id, v.id);
}

/**
 * Clause ids persist across versions, so in-place edits are tracked by clause
 * history. SUPERSEDES is only recorded when a clause new in this version
 * replaces a clause removed from the prior version (matched by similarity).
 */
async function addSupersedesEdges(sql: Sql, priorId: string, newId: string) {
    await sql`
        WITH added AS (
            SELECT clause_id, embedding FROM clause_version WHERE policy_version_id = ${newId} AND embedding IS NOT NULL
              AND clause_id NOT IN (SELECT clause_id FROM clause_version WHERE policy_version_id = ${priorId})),
        removed AS (
            SELECT clause_id, embedding FROM clause_version WHERE policy_version_id = ${priorId} AND embedding IS NOT NULL
              AND clause_id NOT IN (SELECT clause_id FROM clause_version WHERE policy_version_id = ${newId})),
        best AS (
            SELECT DISTINCT ON (a.clause_id) a.clause_id AS src, r.clause_id AS dst, 1 - (a.embedding <=> r.embedding) AS sim
            FROM added a CROSS JOIN removed r ORDER BY a.clause_id, a.embedding <=> r.embedding)
        INSERT INTO clause_edge (src_clause_id, dst_clause_id, type, confidence, source, note)
        SELECT src, dst, 'SUPERSEDES', sim, 'lifecycle', 'replaced on publish' FROM best WHERE sim > 0.85
        ON CONFLICT (src_clause_id, dst_clause_id, type) DO NOTHING`;
    // lexical fallback (W1 helper) for clauses lacking embeddings
    const ids = await sql`
        SELECT array(SELECT clause_id FROM clause_version WHERE policy_version_id = ${newId}
                     EXCEPT SELECT clause_id FROM clause_version WHERE policy_version_id = ${priorId}) AS added,
               array(SELECT clause_id FROM clause_version WHERE policy_version_id = ${priorId}
                     EXCEPT SELECT clause_id FROM clause_version WHERE policy_version_id = ${newId}) AS removed`;
    await linkSupersedes(sql, priorId, newId, {
        clauseCount: 0, clauseIds: [], eidToClauseId: {}, changedClauseIds: [],
        newClauseIds: ids[0].added ?? [], removedClauseIds: ids[0].removed ?? [],
    });
}

export async function listEvents(sql: Sql, versionId: string) {
    return sql`SELECT id, event, actor, comment, created_at AS "createdAt" FROM version_event
               WHERE policy_version_id = ${versionId} ORDER BY created_at, id`;
}
