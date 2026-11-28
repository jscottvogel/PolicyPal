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
    createReviewRequest, getActiveRequest, activateStage, supersedeOpen, evaluateStage, returnTarget, canDecide,
    decisionHash, loadSetting, type ChainStage, type Decision,
} from './review-routing';
import {
    extractClauseMarkers, formatMarker, markdownToProsemirror, prosemirrorToMarkdown, stripClauseMarkers, type PMNode,
} from './prosemirror';
import { withTx } from '../db';
import { recordVersionEvent, DEFAULT_TENANT } from '../audit';
import { consumeOverride } from './overrides';
import { assertNoticePeriod, earliestEffective, recordChangeNotice, SUMMARY_MIN, plainSummary } from '../hr/hr';
import { UserError } from '../../api/types';

type Sql = any;

export interface Actor { userId: string; isAdmin: boolean; email?: string | null; tenantId?: string | null }

export type Transition = 'submit' | 'approve' | 'reject' | 'publish' | 'retire';
export type Status = 'draft' | 'review' | 'approved' | 'published' | 'retired';

/**
 * `admin: true` = Admins only. submit / reject are role-gated in transition():
 * submit: admin, the document owner or the draft's author; reject: admin or a reviewer of the active stage.
 */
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
    if (t.admin && !actor.isAdmin) throw new UserError(`Forbidden: ${action} requires admin`);
    if (!t.from.includes(status)) throw new UserError(`Invalid transition: cannot ${action} a ${status} version`);
    return t.to;
}

export const todayISO = (d = new Date()) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const idsOf = (a: Pick<Actor, 'userId' | 'email'>) => [a.userId, ...(a.email ? [a.email] : [])].filter(Boolean).map((x) => x.toLowerCase());
/** Is `who` (a stored user id or email) the actor? */
export const isActor = (who: string | null | undefined, a: Pick<Actor, 'userId' | 'email'>) => !!who && idsOf(a).includes(who.toLowerCase());

/** Pure: who may submit a draft (admin, document owner, or the draft's author). */
export function canSubmit(v: { created_by?: string | null; owner_id?: string | null }, a: Actor): boolean {
    return a.isAdmin || isActor(v.owner_id, a) || isActor(v.created_by, a);
}

/**
 * Pure separation-of-duties check: the author or submitter of a version may not approve it
 * or decide its review tasks, unless the tenant explicitly allows self-approval (setting
 * allow_self_approval, default false; flagged on the scorecard when on).
 */
export function assertSeparationOfDuties(v: { created_by?: string | null; submitted_by?: string | null }, a: Actor, allowSelfApproval = false) {
    if (allowSelfApproval) return { selfApproval: isActor(v.created_by, a) || isActor(v.submitted_by, a) };
    if (isActor(v.created_by, a)) throw new UserError('Forbidden: separation of duties - the author of a version cannot approve it or decide its review');
    if (isActor(v.submitted_by, a)) throw new UserError('Forbidden: separation of duties - the submitter of a version cannot approve it or decide its review');
    return { selfApproval: false };
}

/** Pure: effectiveFrom must be a date and not in the past (unless a backdate override applies). */
export function assertEffectiveDate(effectiveFrom: string, today = todayISO(), backdateAllowed = false) {
    if (!ISO_DATE.test(effectiveFrom)) throw new UserError('effectiveFrom must be YYYY-MM-DD');
    if (effectiveFrom < today && !backdateAllowed)
        throw new UserError(`Forbidden: effectiveFrom ${effectiveFrom} is in the past; backdating requires a backdate override approved by a second admin`);
}

const logEvent = (sql: Sql, versionId: string, event: string, actor: string | null, comment?: string | null, tenantId?: string | null) =>
    recordVersionEvent(sql, { versionId, event, actor, comment, tenantId });

async function getVersion(sql: Sql, versionId: string, tenantId?: string | null) {
    const rows = await sql`
        SELECT pv.*, d.frbr_work_uri, d.owner_id FROM policy_version pv JOIN policy_document d ON d.id = pv.document_id
        WHERE pv.id = ${versionId} AND d.tenant_id = ${tenantId || DEFAULT_TENANT}`;
    if (!rows.length) throw new UserError('Version not found');
    return rows[0];
}

const allowSelfApproval = async (sql: Sql, tenantId?: string | null) =>
    (await loadSetting(sql, 'allow_self_approval', false, tenantId)) === true;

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
    if (!p.documentId || !p.versionLabel) throw new UserError('documentId and versionLabel required');
    const docs = await sql`SELECT id, frbr_work_uri FROM policy_document WHERE id = ${p.documentId} AND tenant_id = ${actor.tenantId || DEFAULT_TENANT}`;
    if (!docs.length) throw new UserError('Document not found');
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
    await logEvent(sql, v.id, 'created', actor.userId, src ? `from ${src.version_label}` : null, actor.tenantId);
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
    const v = await getVersion(sql, p.versionId, actor.tenantId);
    if (v.status !== 'draft') throw new UserError(`Only draft versions can be edited (status: ${v.status})`);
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
    await logEvent(sql, v.id, 'saved', actor.userId, `${clauses.length} clauses`, actor.tenantId);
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

export interface TransitionInput {
    versionId: string; comment?: string; effectiveFrom?: string;
    /** submit: custom chain stages; requires an approved `chain_override` override (its params.stages win). */
    chainOverride?: unknown; overrideReason?: string;
    /** Deprecated: single-admin override text. Rejected; use a second-admin override request. */
    override?: string;
    /** submit: waive the mandatory AI-draft stages; requires an approved `waive_ai_stages` override. */
    waiveAiStages?: boolean;
    /** Approved override_request ids to consume (approve_over_chain, chain_override, waive_ai_stages, backdate). */
    overrideIds?: string[]; overrideId?: string;
    /** submit/publish: plain-language summary of what changed (shown to employees in the change notice). */
    changeSummary?: string;
}

const overrideIdsOf = (p: { overrideIds?: string[]; overrideId?: string }) =>
    [...(Array.isArray(p.overrideIds) ? p.overrideIds : []), ...(p.overrideId ? [p.overrideId] : [])].filter((x) => typeof x === 'string' && x);

/** Is the actor an assignee (or admin fallback) of an open task in the active stage? */
async function isActiveReviewer(sql: Sql, requestId: string, stage: number, actor: Actor) {
    const tasks = await sql`SELECT assignees FROM review_task WHERE request_id = ${requestId} AND stage = ${stage} AND status = 'open'`;
    return tasks.some((t: any) => canDecide(t.assignees ?? [], { userId: actor.userId, email: actor.email, isAdmin: false }) === 'assignee');
}

export async function transition(
    sql: Sql, action: Transition, p: TransitionInput, actor: Actor,
    opts: { embed?: (t: string) => Promise<number[]> } = {},
) {
    const tenant = actor.tenantId || DEFAULT_TENANT;
    if (action === 'publish') {
        // Fill embeddings (Bedrock calls) before opening the transaction; publish() re-checks.
        const v0 = await getVersion(sql, p.versionId, tenant);
        if (v0.status === 'approved' && actor.isAdmin) await fillEmbeddings(sql, v0.id, opts.embed).catch(() => undefined);
    }
    const out = await withTx(sql, (tx) => transitionTx(tx, action, p, actor, tenant, opts));
    if (action === 'publish') await takeSnapshot(sql as any, 'publish', tenant).catch((e: unknown) => console.error('scorecard snapshot failed', e));
    return out;
}

async function transitionTx(
    sql: Sql, action: Transition, p: TransitionInput, actor: Actor, tenant: string,
    opts: { embed?: (t: string) => Promise<number[]> },
) {
    const v = await getVersion(sql, p.versionId, tenant);
    if (sql.inTransaction) await sql`SELECT 1 FROM policy_version WHERE id = ${v.id} FOR UPDATE`;
    const to = assertTransition(action, v.status, actor);
    const oids = overrideIdsOf(p);
    let comment = p.comment ?? null;
    let reviewRequestId: string | undefined;
    const data: Record<string, unknown> = {};

    if (action === 'submit') {
        if (!canSubmit(v, actor)) throw new UserError('Forbidden: only an admin, the document owner or the draft author can submit');
        const n = (await sql`SELECT count(*)::int n FROM clause_version WHERE policy_version_id = ${v.id}`)[0].n;
        if (!n) throw new UserError('Cannot submit an empty version');
        if (p.effectiveFrom) assertEffectiveDate(p.effectiveFrom);
        let chainOverride: unknown;
        let overrideReason: string | undefined;
        if (p.chainOverride !== undefined && p.chainOverride !== null) {
            const o = await consumeOverride(sql, { ids: oids, kind: 'chain_override', versionId: v.id, documentId: v.document_id }, actor);
            chainOverride = o.params?.stages ?? p.chainOverride;
            overrideReason = `${o.reason} (requested by ${o.requested_by}, approved by ${o.decided_by})`;
            data.chainOverride = o.id;
        }
        if (p.waiveAiStages) {
            const o = await consumeOverride(sql, { ids: oids, kind: 'waive_ai_stages', versionId: v.id, documentId: v.document_id }, actor);
            overrideReason = overrideReason ?? `${o.reason} (requested by ${o.requested_by}, approved by ${o.decided_by})`;
            data.waiveAiStages = o.id;
        }
        await sql`UPDATE policy_version SET status = 'review', submitted_by = ${actor.userId}, submitted_at = now(),
                  change_summary = coalesce(${p.changeSummary?.trim() || null}, change_summary) WHERE id = ${v.id}`;
        try {
            const rr = await createReviewRequest(sql, v.id, actor.userId, {
                chainOverride, overrideReason, effectiveFrom: p.effectiveFrom, isAdmin: actor.isAdmin,
                waiveAiStages: !!p.waiveAiStages, overrideApproved: true, tenantId: tenant,
            });
            reviewRequestId = rr.id;
            comment = `${comment ? comment + ' ' : ''}[${rr.tier}; ${rr.chain.length} stage(s)${chainOverride ? `; chain override: ${overrideReason}` : ''}]`;
        } catch (e) {
            if (!sql.inTransaction) await sql`UPDATE policy_version SET status = 'draft', submitted_by = NULL, submitted_at = NULL WHERE id = ${v.id}`;
            throw e;
        }
    } else if (action === 'approve') {
        const sod = assertSeparationOfDuties(v, actor, await allowSelfApproval(sql, tenant));
        if (p.override?.trim() && !oids.length) throw new UserError('Forbidden: approving over an open review requires an override approved by a second admin (overrides.request kind approve_over_chain; pass overrideId)');
        const rr = await getActiveRequest(sql, v.id);
        if (rr) {
            if (!oids.length) {
                const chain = rr.chain as ChainStage[];
                throw new UserError(`Review in progress (stage ${rr.current_stage + 1} of ${chain.length}: ${chain[rr.current_stage]?.name}); approval happens after the final stage, or with an approve_over_chain override approved by a second admin`);
            }
            const o = await consumeOverride(sql, { ids: oids, kind: 'approve_over_chain', versionId: v.id, requestId: rr.id }, actor);
            await supersedeOpen(sql, rr.id);
            await sql`UPDATE review_request SET status = 'overridden', closed_at = now(), override_reason = ${o.reason} WHERE id = ${rr.id}`;
            comment = `[override ${o.id.slice(0, 8)}: requested by ${o.requested_by}, approved by ${o.decided_by}] ${o.reason}${comment ? ' — ' + comment : ''}`;
            data.override = o.id;
        }
        if (sod.selfApproval) { comment = `[self-approval: allowed by setting] ${comment ?? ''}`.trim(); data.selfApproval = true; }
        const hash = await contentHash(sql, v.id);
        await sql`UPDATE policy_version SET status = 'approved', approved_by = ${actor.userId}, approved_at = now(),
                  approval_hash = ${hash} WHERE id = ${v.id}`;
        data.approvalHash = hash;
    } else if (action === 'reject') {
        const rr = await getActiveRequest(sql, v.id);
        const allowed = actor.isAdmin || (rr ? await isActiveReviewer(sql, rr.id, rr.current_stage, actor) : false);
        if (!allowed) throw new UserError('Forbidden: only an admin or a reviewer of the active stage can reject');
        if (rr) {
            await supersedeOpen(sql, rr.id);
            await sql`UPDATE review_request SET status = 'cancelled', closed_at = now() WHERE id = ${rr.id}`;
        }
        await sql`UPDATE policy_version SET status = 'draft', approved_by = NULL, approved_at = NULL, approval_hash = NULL WHERE id = ${v.id}`;
    } else if (action === 'publish') {
        const eff = p.effectiveFrom ?? todayISO();
        let backdate = false;
        if (ISO_DATE.test(eff) && eff < todayISO()) {
            const o = await consumeOverride(sql, { ids: oids, kind: 'backdate', versionId: v.id }, actor);
            if (o.params?.effectiveFrom && o.params.effectiveFrom !== eff) throw new UserError(`Backdate override is for ${o.params.effectiveFrom}, not ${eff}`);
            backdate = true;
            comment = `[backdated to ${eff}: override ${o.id.slice(0, 8)} approved by ${o.decided_by}] ${comment ?? ''}`.trim();
            data.backdate = o.id;
        }
        assertEffectiveDate(eff, todayISO(), backdate);
        // Change notice (R2): updates to a published policy need a summary and must respect the notice period.
        const prior = await priorPublished(sql, v);
        const noticeDays = Math.max(0, Number(await loadSetting(sql, 'notice_period_days', 0, tenant)) || 0);
        let waiver: string | null = null;
        if (prior && noticeDays > 0 && !backdate && eff < earliestEffective(todayISO(), noticeDays)) {
            const o = await consumeOverride(sql, { ids: oids, kind: 'notice_waiver', versionId: v.id }, actor);
            if (o.params?.effectiveFrom && o.params.effectiveFrom !== eff) throw new UserError(`Notice waiver is for ${o.params.effectiveFrom}, not ${eff}`);
            waiver = o.id;
            comment = `[notice period waived: override ${o.id.slice(0, 8)} approved by ${o.decided_by}] ${comment ?? ''}`.trim();
            data.noticeWaiver = o.id;
        }
        if (prior) assertNoticePeriod(eff, todayISO(), noticeDays, backdate || !!waiver);
        const summary = (p.changeSummary?.trim() || plainSummary(v.change_summary) || (prior ? '' : 'New policy published.'));
        if (summary.length < SUMMARY_MIN) throw new UserError(`A plain-language change summary (at least ${SUMMARY_MIN} characters) is required to publish an update to a policy`);
        await publish(sql, v, eff, opts.embed);
        await sql`UPDATE policy_version SET change_summary = ${summary} WHERE id = ${v.id}`;
        await recordChangeNotice(sql, { tenantId: tenant, documentId: v.document_id, versionId: v.id, priorVersionId: prior?.id ?? null, summary,
            effectiveFrom: eff, noticeDays, waiverOverride: waiver, publishedBy: actor.userId, title: await docTitle(sql, v.document_id) });
        data.effectiveFrom = eff;
    } else if (action === 'retire') {
        const end = p.effectiveFrom ?? todayISO();
        if (!ISO_DATE.test(end)) throw new UserError('effectiveFrom must be YYYY-MM-DD');
        await sql`UPDATE policy_version SET status = 'retired', effective_to = coalesce(effective_to, ${end}::date) WHERE id = ${v.id}`;
        await sql`UPDATE clause_version SET effective_to = ${end}::date
                  WHERE policy_version_id = ${v.id} AND (effective_to IS NULL OR effective_to > ${end}::date)`;
    }
    await recordVersionEvent(sql, { versionId: v.id, event: TRANSITIONS[action].event, actor: actor.userId, comment, tenantId: tenant, data });
    return reviewRequestId ? { status: to, reviewRequestId } : { status: to };
}

/**
 * Record a reviewer decision on a task of the current stage and advance the chain.
 * - approve: when the stage meets its quorum, the next stage is activated; after the
 *   final stage the version is approved (approval_hash) and, if auto_publish (default
 *   off), published on the request's effective date (scorecard snapshot taken).
 * - changes / reject: the review goes back ONE stage; from stage 1 back to draft.
 * The version's author and submitter can never decide (unless allow_self_approval).
 * Runs in one transaction.
 */
export async function decideReview(
    sql: Sql, p: { taskId: string; decision: Decision; comment?: string; clauseId?: string | null }, actor: Actor,
    opts: { embed?: (t: string) => Promise<number[]>; autoPublish?: boolean } = {},
) {
    const tenant = actor.tenantId || DEFAULT_TENANT;
    const out = await withTx(sql, (tx) => decideReviewTx(tx, p, actor, tenant, opts));
    if (out.status === 'published') await takeSnapshot(sql as any, 'publish', tenant).catch((e: unknown) => console.error('scorecard snapshot failed', e));
    return out;
}

async function decideReviewTx(
    sql: Sql, p: { taskId: string; decision: Decision; comment?: string; clauseId?: string | null }, actor: Actor, tenant: string,
    opts: { embed?: (t: string) => Promise<number[]>; autoPublish?: boolean },
): Promise<{ outcome: string; stage: number; status: string; publishError?: string }> {
    if (!['approve', 'changes', 'reject'].includes(p.decision)) throw new UserError('decision must be approve, changes or reject');
    const [t] = await sql`SELECT t.*, rr.status AS request_status, rr.current_stage, rr.chain, rr.version_id, rr.effective_from::text AS req_effective_from,
                                 rr.kind AS request_kind, pv.created_by AS version_created_by, pv.submitted_by AS version_submitted_by
                          FROM review_task t JOIN review_request rr ON rr.id = t.request_id
                          JOIN policy_version pv ON pv.id = rr.version_id JOIN policy_document d ON d.id = pv.document_id
                          WHERE t.id = ${p.taskId} AND d.tenant_id = ${tenant}`;
    if (!t) throw new UserError('Review task not found');
    if (sql.inTransaction) await sql`SELECT 1 FROM review_request WHERE id = ${t.request_id} FOR UPDATE`;
    if (t.request_status !== 'open') throw new UserError('Review request is closed');
    if (t.status !== 'open' || t.stage !== t.current_stage) throw new UserError('This review task is no longer open');
    if (p.decision !== 'approve' && !p.comment?.trim()) throw new UserError('A comment is required to request changes or reject');
    const how = canDecide(t.assignees ?? [], { userId: actor.userId, email: actor.email, isAdmin: actor.isAdmin });
    if (!how) throw new UserError('Forbidden: you are not a reviewer for this stage');
    // Refresh reviews re-confirm published text; the original author is still not allowed to self-confirm.
    const sod = assertSeparationOfDuties({ created_by: t.version_created_by, submitted_by: t.version_submitted_by }, actor, await allowSelfApproval(sql, tenant));

    const chain = t.chain as ChainStage[];
    const stage = chain[t.stage];
    const status = p.decision === 'approve' ? 'approved' : p.decision === 'changes' ? 'changes' : 'rejected';
    const content = await contentHash(sql, t.version_id);
    const hash = decisionHash([t.id, status, content, actor.userId, p.comment ?? '']);
    const comment = p.comment?.trim() || null;
    await sql`UPDATE review_task SET status = ${status}, decided_by = ${actor.userId}, decided_at = now(), comment = ${comment},
              clause_id = ${p.clauseId || null}, hash = ${hash} WHERE id = ${t.id}`;
    if (comment) {
        await sql`INSERT INTO review_comment (request_id, task_id, clause_id, author, body)
                  VALUES (${t.request_id}, ${t.id}, ${p.clauseId || null}, ${actor.userId}, ${comment})`;
    }
    const tag = `[${stage?.name ?? `stage ${t.stage + 1}`} / ${t.label}${how === 'admin' && (t.assignees ?? []).length ? ' / admin-override' : ''}${sod.selfApproval ? ' / self-approval' : ''}]`;
    const log = (event: string, c: string | null, data?: Record<string, unknown>) =>
        recordVersionEvent(sql, { versionId: t.version_id, event, actor: actor.userId, comment: c, tenantId: tenant, data });
    await log(`review_${p.decision}`, `${tag} ${comment ?? ''} #${hash.slice(0, 12)}`.trim(),
        { taskId: t.id, requestId: t.request_id, stage: t.stage, decision: p.decision, decisionHash: hash, contentHash: content, how });

    const statuses = (await sql`SELECT status FROM review_task WHERE request_id = ${t.request_id} AND stage = ${t.stage}`).map((r: any) => r.status);
    const outcome = evaluateStage(statuses, stage?.quorum ?? 'all');

    if (outcome === 'returned') {
        await supersedeOpen(sql, t.request_id, t.stage);
        const back = returnTarget(t.stage);
        if (back < 0) {
            await sql`UPDATE review_request SET status = 'returned', closed_at = now() WHERE id = ${t.request_id}`;
            if (t.request_kind === 'refresh') {
                // Published text stays in force; the owner drafts a new version using the suggestions.
                await log('refresh_changes_requested', `${tag} ${comment ?? ''}`.trim());
                return { outcome: 'refresh_returned', stage: -1, status: 'published' };
            }
            await sql`UPDATE policy_version SET status = 'draft', approved_by = NULL, approved_at = NULL, approval_hash = NULL WHERE id = ${t.version_id}`;
            await log('rejected', `${tag} returned to author: ${comment ?? ''}`.trim());
            return { outcome: 'returned_to_draft', stage: -1, status: 'draft' };
        }
        await activateStage(sql, t.request_id, chain, back);
        await log('review_returned', `${tag} back to stage ${back + 1} (${chain[back].name})`);
        return { outcome: 'returned', stage: back, status: 'review' };
    }
    if (outcome === 'pending') return { outcome: 'pending', stage: t.stage, status: 'review' };

    await supersedeOpen(sql, t.request_id, t.stage); // quorum 'any' — close remaining slots
    if (t.stage + 1 < chain.length) {
        await activateStage(sql, t.request_id, chain, t.stage + 1);
        await log('review_advanced', `stage ${t.stage + 2} (${chain[t.stage + 1].name})`);
        return { outcome: 'advanced', stage: t.stage + 1, status: 'review' };
    }

    if (t.request_kind === 'refresh') {
        await sql`UPDATE review_request SET status = 'approved', closed_at = now() WHERE id = ${t.request_id}`;
        await log('reviewed', '[tone refresh review complete; text confirmed]');
        return { outcome: 'refresh_confirmed', stage: t.stage, status: 'published' };
    }

    // Final stage complete: approve, then (optionally) publish on the effective date.
    await sql`UPDATE policy_version SET status = 'approved', approved_by = ${actor.userId}, approved_at = now(), approval_hash = ${content} WHERE id = ${t.version_id}`;
    await sql`UPDATE review_request SET status = 'approved', closed_at = now() WHERE id = ${t.request_id}`;
    await log('approved', `[review chain complete: ${chain.length} stage(s)] #${content.slice(0, 12)}`, { approvalHash: content });

    const autoPublish = opts.autoPublish ?? (await loadSetting(sql, 'auto_publish', false, tenant)) === true;
    if (!autoPublish) return { outcome: 'approved', stage: t.stage, status: 'approved' };
    // Never backdate: if the requested date has passed while in review, publish effective today.
    // Never waive the change-notice period either: shift to the earliest date it allows.
    const today = todayISO();
    const v0 = await getVersion(sql, t.version_id, tenant);
    const prior = await priorPublished(sql, v0);
    const noticeDays = Math.max(0, Number(await loadSetting(sql, 'notice_period_days', 0, tenant)) || 0);
    const floor = prior ? earliestEffective(today, noticeDays) : today;
    const eff = t.req_effective_from && t.req_effective_from > floor ? t.req_effective_from : floor;
    const note = t.req_effective_from && t.req_effective_from < floor ? ` (requested ${t.req_effective_from} ${t.req_effective_from < today ? 'had passed' : `was inside the ${noticeDays}-day notice period`})` : '';
    try {
        const v = v0;
        if (sql.inTransaction) await sql`SAVEPOINT auto_publish`;
        try {
            await publish(sql, v, eff, opts.embed);
            const summary = plainSummary(v.change_summary) || (prior ? `Updated to version ${v.version_label}. See the redline for details.` : 'New policy published.');
            await sql`UPDATE policy_version SET change_summary = ${summary} WHERE id = ${v.id}`;
            await recordChangeNotice(sql, { tenantId: tenant, documentId: v.document_id, versionId: v.id, priorVersionId: prior?.id ?? null, summary,
                effectiveFrom: eff, noticeDays, publishedBy: actor.userId, title: await docTitle(sql, v.document_id) });
        } catch (e) {
            if (sql.inTransaction) await sql`ROLLBACK TO SAVEPOINT auto_publish`;
            throw e;
        }
        await log('published', `[auto-publish after review, effective ${eff}${note}]`, { effectiveFrom: eff });
        return { outcome: 'published', stage: t.stage, status: 'published' };
    } catch (e: any) {
        await log('publish_failed', e?.message ?? String(e));
        return { outcome: 'approved', stage: t.stage, status: 'approved', publishError: e?.message ?? String(e) };
    }
}

async function priorPublished(sql: Sql, v: any): Promise<{ id: string } | null> {
    const r = await sql`SELECT id FROM policy_version WHERE document_id = ${v.document_id} AND status = 'published' AND id <> ${v.id}
                        ORDER BY effective_from DESC NULLS LAST LIMIT 1`;
    return r[0] ?? null;
}

async function docTitle(sql: Sql, documentId: string): Promise<string> {
    const r = await sql`SELECT title FROM policy_document WHERE id = ${documentId}`;
    return r[0]?.title ?? 'Policy';
}

async function publish(sql: Sql, v: any, effectiveFrom: string, embed?: (t: string) => Promise<number[]>) {
    if (!ISO_DATE.test(effectiveFrom)) throw new UserError('effectiveFrom must be YYYY-MM-DD');
    const hash = await contentHash(sql, v.id);
    // Fail closed: a version can only be published against a recorded approval of this exact content.
    if (!v.approval_hash) throw new UserError('Version has no approval record; re-submit for review');
    if (v.approval_hash !== hash) throw new UserError('Content changed since approval; re-submit for review');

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
