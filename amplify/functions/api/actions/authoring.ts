/** AI drafting from controls + tone profile management + tone checks. */
import { getSql } from '../../common/db';
import { requireAdmin, type ActionHandler, type ActionContext } from '../types';
import { createDraft, saveDraft } from '../../common/lifecycle/workflow';
import { reviewerStatus } from '../../common/lifecycle/review-routing';
import { generateDraft, rewriteClause, parseControlTags, matchBlocksToClauses, promptControls, MAX_DRAFT_CONTROLS, DEFAULT_SECTIONS, type DraftControl } from '../../common/authoring/drafter';
import { loadProfile, runToneCheck, latestAssessment, toneSweep, reevaluateVersion } from '../../common/authoring/tone-store';

const actor = (ctx: ActionContext) => ({ userId: ctx.userId, isAdmin: ctx.isAdmin, email: ctx.email ?? null });
const str = (v: unknown, max = 2000) => String(v ?? '').trim().slice(0, max);
const list = (v: unknown, max = 20) => (Array.isArray(v) ? v : String(v ?? '').split('\n')).map((x) => String(x).trim()).filter(Boolean).slice(0, max);

async function loadControls(sql: any, ids: string[], includeLinked: boolean): Promise<DraftControl[]> {
    if (!ids.length) return [];
    const base = await sql`SELECT c.id, c.ref, c.title, c.description, c.family, c.metadata, f.key AS framework
                           FROM control c JOIN control_framework f ON f.id = c.framework_id WHERE c.id = ANY(${ids}::uuid[])`;
    if (!includeLinked || base.length >= MAX_DRAFT_CONTROLS) return base.slice(0, MAX_DRAFT_CONTROLS);
    const linked = await sql`
        SELECT DISTINCT c.id, c.ref, c.title, c.description, c.family, c.metadata, f.key AS framework
        FROM control_crosswalk x
        JOIN control c ON c.id = CASE WHEN x.scf_control_id = ANY(${ids}::uuid[]) THEN x.ext_control_id ELSE x.scf_control_id END
        JOIN control_framework f ON f.id = c.framework_id
        WHERE (x.scf_control_id = ANY(${ids}::uuid[]) OR x.ext_control_id = ANY(${ids}::uuid[])) AND NOT (c.id = ANY(${ids}::uuid[]))
        LIMIT ${MAX_DRAFT_CONTROLS}`;
    return [...base, ...linked].slice(0, MAX_DRAFT_CONTROLS);
}

export const actions: Record<string, ActionHandler> = {
    /** Families (with counts) of a framework, for "add a whole family". */
    'authoring.controlFamilies': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.frameworkKey) throw new Error('frameworkKey required');
        return getSql()`SELECT c.family, count(*)::int AS count FROM control c JOIN control_framework f ON f.id = c.framework_id
                        WHERE f.key = ${p.frameworkKey} AND c.family IS NOT NULL GROUP BY c.family ORDER BY c.family`;
    },

    /** Control ids of a family (to add all at once). */
    'authoring.familyControls': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.frameworkKey || !p?.family) throw new Error('frameworkKey and family required');
        return getSql()`SELECT c.id, c.ref, c.title, f.key AS framework FROM control c JOIN control_framework f ON f.id = c.framework_id
                        WHERE f.key = ${p.frameworkKey} AND c.family = ${p.family} ORDER BY c.ref LIMIT ${MAX_DRAFT_CONTROLS}`;
    },

    /** Unmapped SCF controls (coverage gaps), most cross-referenced first. */
    'authoring.gaps': async (p, ctx) => {
        requireAdmin(ctx);
        const limit = Math.min(Number(p?.limit) || 30, 100);
        return getSql()`
            SELECT c.id, c.ref, c.title, c.family, 'scf' AS framework,
                   (SELECT count(*)::int FROM control_crosswalk x WHERE x.scf_control_id = c.id) AS links
            FROM control c JOIN control_framework f ON f.id = c.framework_id
            WHERE f.key = 'scf' AND NOT EXISTS (SELECT 1 FROM clause_control_map m WHERE m.control_id = c.id)
            ORDER BY links DESC, c.ref LIMIT ${limit}`;
    },

    /** Generate a draft (not saved). Returns tagged markdown, control tags and coverage. */
    'authoring.draft': async (p, ctx) => {
        requireAdmin(ctx);
        const title = str(p?.title, 200);
        if (!title) throw new Error('title required');
        const ids: string[] = Array.isArray(p?.controlIds) ? p.controlIds.map(String).slice(0, 200) : [];
        if (!ids.length) throw new Error('Select at least one control');
        const sql: any = getSql();
        const controls = await loadControls(sql, ids, !!p.includeLinked);
        const prof = await loadProfile(sql);
        const out = await generateDraft(controls, {
            title, audience: str(p.audience, 300), organization: str(p.organization, 1000),
            sections: p.sections?.length ? list(p.sections, 15) : DEFAULT_SECTIONS, instructions: str(p.instructions, 1500),
        }, prof?.profile ?? null, prof?.samples ?? []);
        return { ...out, toneProfile: prof ? { id: prof.profile.id, version: prof.profile.version, name: prof.profile.name } : null };
    },

    /** Rewrite one clause of a draft in the active tone (optionally with instructions). */
    'authoring.rewriteClause': async (p, ctx) => {
        requireAdmin(ctx);
        const text = str(p?.text, 4000);
        if (!text) throw new Error('text required');
        const sql: any = getSql();
        const prof = await loadProfile(sql);
        const ids: string[] = Array.isArray(p?.controlIds) ? p.controlIds.map(String).slice(0, 10) : [];
        const pcs = ids.length ? promptControls(await loadControls(sql, ids, false)) : [];
        return { text: await rewriteClause(text, { instructions: str(p.instructions, 800), controls: pcs }, prof?.profile ?? null, prof?.samples ?? []) };
    },

    /**
     * Save a generated draft as a new policy (origin = 'ai'): strips control tags, creates the draft version and
     * maps each tagged clause to its controls (source = 'suggested', so reviewers can see they came from the AI).
     */
    'authoring.saveDraft': async (p, ctx) => {
        requireAdmin(ctx);
        const title = str(p?.title, 200);
        if (!title) throw new Error('title required');
        const tagged = String(p?.markdown ?? '');
        if (!tagged.trim()) throw new Error('markdown required');
        const tagToControl = new Map<string, string>((Array.isArray(p.controls) ? p.controls : []).map((c: any) => [String(c.tag).toUpperCase(), String(c.id)]));
        const { markdown, blocks } = parseControlTags(tagged, new Set(tagToControl.keys()));
        const sql: any = getSql();
        const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'policy';
        const slug = `${base}-${Date.now().toString(36)}`;
        const [d] = await sql`INSERT INTO policy_document (frbr_work_uri, title, slug, department, owner_id)
                              VALUES (${`/akn/us/doc/policy/${slug}`}, ${title}, ${slug}, ${str(p.department, 200) || null}, ${str(p.ownerId, 200) || null}) RETURNING id`;
        const who = actor(ctx);
        const { versionId } = await createDraft(sql, { documentId: d.id, versionLabel: '1.0' }, who);
        const active = (await sql`SELECT id FROM tone_profile WHERE active LIMIT 1`)[0]?.id ?? null;
        await sql`UPDATE policy_version SET origin = 'ai', tone_profile_version_id = ${active},
                  change_summary = ${`AI draft from ${tagToControl.size} control(s)`} WHERE id = ${versionId}`;
        await saveDraft(sql, { versionId, markdown }, who);
        const clauses = await sql`SELECT clause_id, text, heading FROM clause_version WHERE policy_version_id = ${versionId}`;
        const pairs = matchBlocksToClauses(blocks, clauses, tagToControl);
        for (const m of pairs) {
            await sql`INSERT INTO clause_control_map (clause_id, control_id, rationale, mapped_by, source)
                      VALUES (${m.clauseId}, ${m.controlId}, 'AI draft', ${ctx.email ?? ctx.userId}, 'suggested') ON CONFLICT DO NOTHING`;
        }
        await sql`INSERT INTO version_event (policy_version_id, event, actor, comment)
                  VALUES (${versionId}, 'ai_drafted', ${ctx.userId}, ${`${tagToControl.size} control(s); ${pairs.length} mapping(s)`})`;
        return { documentId: d.id, versionId, mappings: pairs.length };
    },

    // ---------------- tone checks ----------------

    'authoring.toneCheck': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.versionId) throw new Error('versionId required');
        const sql: any = getSql();
        const [v] = await sql`SELECT status FROM policy_version WHERE id = ${p.versionId}`;
        if (!v) throw new Error('Version not found');
        if (v.status === 'published') {
            // re-evaluation of live text: below threshold opens a refresh review (unless one is open)
            const out = await reevaluateVersion(sql, p.versionId, { trigger: 'manual', actor: ctx.userId });
            return { id: out.assessmentId, score: out.score, refreshRequestId: out.refreshRequestId };
        }
        return runToneCheck(sql, p.versionId, { trigger: p.trigger === 'precheck' ? 'precheck' : 'manual', actor: ctx.userId });
    },

    /** Latest tone assessment (admins and reviewers). */
    'authoring.getTone': async (p, ctx) => {
        if (!p?.versionId) throw new Error('versionId required');
        const sql: any = getSql();
        if (!ctx.isAdmin && !(await reviewerStatus(sql, { userId: ctx.userId, email: ctx.email })).isReviewer) throw new Error('Forbidden');
        return latestAssessment(sql, p.versionId);
    },

    /** Admin: run the re-evaluation sweep now (small cap so it fits in a request). */
    'authoring.runSweep': async (p, ctx) => {
        requireAdmin(ctx);
        return toneSweep(getSql(), { cap: Math.min(Math.max(Number(p?.cap) || 3, 1), 5) });
    },

    // ---------------- tone profiles ----------------

    'authoring.listProfiles': async (_p, ctx) => {
        requireAdmin(ctx);
        const sql: any = getSql();
        const profiles = await sql`
            SELECT p.id, p.version, p.name, p.dos, p.donts, p.reading_level AS "readingLevel", p.voice, p.strictness, p.active,
                   p.created_by AS "createdBy", p.created_at AS "createdAt", p.activated_at AS "activatedAt",
                   (SELECT count(*)::int FROM tone_assessment a WHERE a.profile_id = p.id) AS assessments,
                   coalesce((SELECT json_agg(json_build_object('id', s.id, 'title', s.title, 'body', s.body, 'source', s.source, 'clauseId', s.clause_id) ORDER BY s.sort, s.created_at)
                             FROM tone_sample s WHERE s.profile_id = p.id), '[]') AS samples
            FROM tone_profile p ORDER BY p.version DESC`;
        const pending = (await sql`
            SELECT count(*)::int AS n FROM policy_version pv
            WHERE pv.status = 'published' AND (pv.effective_to IS NULL OR pv.effective_to > current_date)
              AND pv.tone_profile_version_id IS DISTINCT FROM (SELECT id FROM tone_profile WHERE active LIMIT 1)`)[0].n;
        return { profiles, pendingReevaluation: pending };
    },

    /** Create a new profile version (profiles are immutable once created; edit = new version). */
    'authoring.createProfile': async (p, ctx) => {
        requireAdmin(ctx);
        const name = str(p?.name, 120);
        if (!name) throw new Error('name required');
        const samples = (Array.isArray(p.samples) ? p.samples : []).filter((s: any) => str(s?.body)).slice(0, 10);
        const sql: any = getSql();
        const [{ v }] = await sql`SELECT coalesce(max(version), 0) + 1 AS v FROM tone_profile`;
        const level = Math.min(Math.max(Number(p.readingLevel) || 9, 4), 18);
        const [row] = await sql`INSERT INTO tone_profile (version, name, dos, donts, reading_level, voice, strictness, created_by)
                                VALUES (${v}, ${name}, ${list(p.dos)}::text[], ${list(p.donts)}::text[], ${level},
                                        ${str(p.voice, 60) || 'we/you'}, ${str(p.strictness, 500) || null}, ${ctx.email ?? ctx.userId}) RETURNING id`;
        let i = 0;
        for (const s of samples) {
            await sql`INSERT INTO tone_sample (profile_id, title, body, source, clause_id, sort)
                      VALUES (${row.id}, ${str(s.title, 120) || null}, ${str(s.body, 4000)}, ${s.clauseId ? 'clause' : 'upload'}, ${s.clauseId || null}, ${i++})`;
        }
        if (p.activate) await activate(sql, row.id);
        return { id: row.id, version: v };
    },

    /** Activate a profile version. Published policies checked against another version are re-evaluated by the nightly sweep. */
    'authoring.activateProfile': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.id) throw new Error('id required');
        return activate(getSql(), p.id);
    },

    'authoring.deleteProfile': async (p, ctx) => {
        requireAdmin(ctx);
        const sql: any = getSql();
        const [r] = await sql`SELECT active, (SELECT count(*)::int FROM tone_assessment a WHERE a.profile_id = tone_profile.id) AS n FROM tone_profile WHERE id = ${p?.id}`;
        if (!r) throw new Error('Profile not found');
        if (r.active) throw new Error('Cannot delete the active profile');
        if (r.n) throw new Error('Profile has assessments on record; keep it for audit');
        await sql`DELETE FROM tone_profile WHERE id = ${p.id}`;
        return {};
    },

    /** Find published clauses to use as style samples. */
    'authoring.searchClauses': async (p, ctx) => {
        requireAdmin(ctx);
        const q = str(p?.q, 200);
        if (q.length < 2) return [];
        return getSql()`
            SELECT cv.clause_id AS "clauseId", coalesce(cv.eid, c.eid) AS eid, cv.heading, left(cv.text, 1200) AS text, d.title AS "documentTitle"
            FROM clause_version cv JOIN policy_version pv ON pv.id = cv.policy_version_id JOIN clause c ON c.id = cv.clause_id
            JOIN policy_document d ON d.id = pv.document_id
            WHERE pv.status = 'published' AND cv.node_type <> 'list' AND length(cv.text) > 60
              AND (cv.text ILIKE '%' || ${q} || '%' OR d.title ILIKE '%' || ${q} || '%')
            ORDER BY length(cv.text) DESC LIMIT 20`;
    },
};

async function activate(sql: any, id: string) {
    const [r] = await sql`SELECT id FROM tone_profile WHERE id = ${id}`;
    if (!r) throw new Error('Profile not found');
    await sql`UPDATE tone_profile SET active = false WHERE active AND id <> ${id}`;
    await sql`UPDATE tone_profile SET active = true, activated_at = now() WHERE id = ${id}`;
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM policy_version
                              WHERE status = 'published' AND (effective_to IS NULL OR effective_to > current_date)
                                AND tone_profile_version_id IS DISTINCT FROM ${id}::uuid`;
    return { active: id, queuedForReevaluation: n };
}
