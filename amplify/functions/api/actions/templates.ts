/** Policy template gallery: list / get / recommend / instantiate (open-source templates -> draft policies). */
import { getSql } from '../../common/db';
import { requireAdmin, type ActionHandler, type ActionContext } from '../types';
import { createDraft, saveDraft } from '../../common/lifecycle/workflow';
import { rewriteClause } from '../../common/authoring/drafter';
import { loadProfile } from '../../common/authoring/tone-store';
import { COVERAGE_SQL } from '../../common/governance/coverage';
import {
    appendFooter, chunkMarkdown, fillCompany, listPlaceholders, planClauseMappings, rawRefCounts, templateStats,
    type TemplateControlRow,
} from '../../common/templates/template-utils';

const actor = (ctx: ActionContext) => ({ userId: ctx.userId, isAdmin: ctx.isAdmin, email: ctx.email ?? null });
const str = (v: unknown, max = 2000) => String(v ?? '').trim().slice(0, max);
const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.rows ?? []);
/** Tone tailoring rewrites at most this many chunks (Lambda timeout is 120 s). */
const MAX_TAILOR_CHUNKS = 24;

async function uncoveredScf(sql: any): Promise<Set<string>> {
    const rows = rowsOf(await sql.query(COVERAGE_SQL, ['scf']));
    return new Set(rows.filter((r: any) => !r.covered).map((r: any) => r.ref));
}

async function controlRows(sql: any, ids?: string[]): Promise<Map<string, TemplateControlRow[]>> {
    const rows = ids
        ? await sql`SELECT tc.template_id, tc.control_id, tc.via, c.ref, f.key AS framework FROM template_control tc
                    JOIN control c ON c.id = tc.control_id JOIN control_framework f ON f.id = c.framework_id WHERE tc.template_id = ANY(${ids}::uuid[])`
        : await sql`SELECT tc.template_id, tc.control_id, tc.via, c.ref, f.key AS framework FROM template_control tc
                    JOIN control c ON c.id = tc.control_id JOIN control_framework f ON f.id = c.framework_id`;
    const m = new Map<string, TemplateControlRow[]>();
    for (const r of rows) (m.get(r.template_id) ?? m.set(r.template_id, []).get(r.template_id)!).push({ controlId: r.control_id, ref: r.ref, framework: r.framework, via: r.via });
    return m;
}

async function listWithStats(sql: any) {
    const [tpls, ctl, gaps] = await Promise.all([
        sql`SELECT id, source_key, source_repo, license, title, category, summary, framework_refs, updated_at FROM policy_template ORDER BY category, title`,
        controlRows(sql), uncoveredScf(sql),
    ]);
    return tpls.map((t: any) => {
        const s = templateStats(ctl.get(t.id) ?? [], gaps);
        const { framework_refs, ...rest } = t;
        return { ...rest, ...s, rawRefs: rawRefCounts(framework_refs ?? []) };
    });
}

export const actions: Record<string, ActionHandler> = {
    'templates.list': async () => ({ templates: await listWithStats(getSql()) }),

    'templates.recommend': async (p) => {
        const n = Math.min(Math.max(Number(p?.limit) || 3, 1), 20);
        const all = await listWithStats(getSql());
        return { templates: all.filter((t: any) => t.gapsClosed > 0).sort((a: any, b: any) => b.gapsClosed - a.gapsClosed || b.scfCovered - a.scfCovered).slice(0, n) };
    },

    'templates.get': async (p) => {
        const sql: any = getSql();
        const [t] = await sql`SELECT * FROM policy_template WHERE id = ${str(p?.templateId, 64)}`;
        if (!t) throw new Error('template not found');
        const [ctl, gaps] = await Promise.all([controlRows(sql, [t.id]), uncoveredScf(sql)]);
        const rows = ctl.get(t.id) ?? [];
        const controls = await sql`SELECT c.id, c.ref, c.title, f.key AS framework, tc.via FROM template_control tc
            JOIN control c ON c.id = tc.control_id JOIN control_framework f ON f.id = c.framework_id
            WHERE tc.template_id = ${t.id} ORDER BY f.key, c.ref`;
        return {
            template: { ...t, ...templateStats(rows, gaps), rawRefs: rawRefCounts(t.framework_refs ?? []), placeholders: listPlaceholders(t.markdown) },
            controls: controls.map((c: any) => ({ ...c, gap: c.framework === 'scf' && gaps.has(c.ref) })),
        };
    },

    /** Create a draft policy from a template. Tone-tailored drafts are AI-rewritten, so they are stored as origin 'ai'. */
    'templates.instantiate': async (p, ctx) => {
        requireAdmin(ctx);
        const sql: any = getSql();
        const [t] = await sql`SELECT * FROM policy_template WHERE id = ${str(p?.templateId, 64)}`;
        if (!t) throw new Error('template not found');
        const company = str(p?.companyName, 120);
        if (!company) throw new Error('companyName required');
        const tailor = !!p?.tailorTone;
        const title = str(p?.title, 200) || `${t.title} Policy`.replace(/Policy Policy$/, 'Policy');

        let body = fillCompany(t.markdown, company);
        let rewritten = 0;
        let toneProfileId: string | null = null;
        if (tailor) {
            const prof = await loadProfile(sql);
            if (!prof?.profile) throw new Error('No active tone profile — set one up under Tone before tailoring.');
            toneProfileId = (prof.profile as any).id ?? null;
            const chunks = chunkMarkdown(body, 2500);
            const out: string[] = [];
            for (let i = 0; i < chunks.length; i += 4) {
                const batch = chunks.slice(i, i + 4);
                const res = await Promise.all(batch.map((c, j) => (i + j < MAX_TAILOR_CHUNKS
                    ? rewriteClause(c, { instructions: 'Rewrite this policy section in our house tone. Keep the Markdown headings, lists, numbering and every requirement; do not add or drop obligations.' }, prof.profile, prof.samples ?? [])
                        .then((x) => { rewritten++; return x; }).catch(() => c)
                    : Promise.resolve(c))));
                out.push(...res);
            }
            body = out.join('\n\n');
        }
        const attribution = { license: t.license, attribution: t.attribution, sourceRepo: t.source_repo, sourcePath: t.source_path, sourceCommit: t.source_commit, tailored: tailor };
        const markdown = appendFooter(body, attribution);
        const meta = { sourceKey: t.source_key, sourceRepo: t.source_repo, sourcePath: t.source_path, sourceCommit: t.source_commit, license: t.license, attribution: t.attribution, companyName: company, tailored: tailor, rewrittenChunks: rewritten };

        const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'policy';
        const slug = `${base}-${Date.now().toString(36)}`;
        const [d] = await sql`INSERT INTO policy_document (frbr_work_uri, title, slug, department, owner_id, template_id)
                              VALUES (${`/akn/us/doc/policy/${slug}`}, ${title}, ${slug}, ${str(p.department, 200) || null}, ${str(p.ownerId, 200) || null}, ${t.id}) RETURNING id`;
        const who = actor(ctx);
        const { versionId } = await createDraft(sql, { documentId: d.id, versionLabel: '1.0' }, who);
        if (tailor && !toneProfileId) toneProfileId = (await sql`SELECT id FROM tone_profile WHERE active LIMIT 1`)[0]?.id ?? null;
        await sql`UPDATE policy_version SET origin = ${tailor ? 'ai' : 'template'}, tone_profile_version_id = ${toneProfileId},
                  template_id = ${t.id}, template_meta = ${JSON.stringify(meta)}::jsonb,
                  change_summary = ${`From template "${t.title}"${tailor ? ' (tone-tailored)' : ''}`} WHERE id = ${versionId}`;
        await saveDraft(sql, { versionId, markdown }, who);

        const clauses = await sql`SELECT clause_id, heading FROM clause_version WHERE policy_version_id = ${versionId} ORDER BY ordinal`;
        const direct = await sql`SELECT control_id, sections FROM template_control WHERE template_id = ${t.id} AND via = 'direct'`;
        const pairs = planClauseMappings(clauses.map((c: any) => ({ clauseId: c.clause_id, heading: c.heading })),
            direct.map((c: any) => ({ controlId: c.control_id, sections: c.sections ?? [] })));
        if (pairs.length) {
            // Template-derived mappings are proposals only (never count until a human approves them).
            await sql.query(`INSERT INTO clause_control_map (clause_id, control_id, rationale, mapped_by, source, status, method, proposed_by)
                SELECT u.cl, u.ct, $2, $3, 'suggested', 'proposed', 'template', 'system:template'
                FROM jsonb_to_recordset($1::jsonb) AS u(cl uuid, ct uuid) ON CONFLICT DO NOTHING`,
                [JSON.stringify(pairs.map((x) => ({ cl: x.clauseId, ct: x.controlId }))), `Template: ${t.title}`, ctx.email ?? ctx.userId]);
        }
        await sql`INSERT INTO version_event (policy_version_id, event, actor, comment)
                  VALUES (${versionId}, 'template_instantiated', ${ctx.userId}, ${`${t.source_key}; ${pairs.length} mapping(s)${tailor ? `; tone-tailored ${rewritten} chunk(s)` : ''}`})`;
        return { documentId: d.id, versionId, mappings: pairs.length, origin: tailor ? 'ai' : 'template', placeholders: listPlaceholders(markdown) };
    },
};
