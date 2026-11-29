/**
 * R3b policy translations (policy_version_translation). English is always the authoritative text.
 * Flow: HR admin generates an AI draft (Spanish) for a published version -> edits it -> approves it.
 * Employees only ever see APPROVED translations, labelled as translations with a link to the English original.
 */
import { createHash } from 'crypto';
import { DEFAULT_TENANT, UserError } from '../../api/types';
import { versionMarkdown, contentHash } from '../lifecycle/workflow';
import { stripClauseMarkers } from '../lifecycle/prosemirror';
import { appendAudit } from '../audit';

type Sql = any;
type Llm = (system: string, user: string, maxTokens?: number, temperature?: number) => Promise<string>;
const T = (t?: string | null) => t || DEFAULT_TENANT;

export const TRANSLATION_LANGS = ['es'] as const;
export const LANG_NAMES: Record<string, string> = { es: 'Spanish (español)' };
export const MAX_TRANSLATION_CHARS = 200_000;
const CHUNK_CHARS = 9_000;

export const assertLang = (l: unknown): string => {
    const s = String(l ?? '').toLowerCase();
    if (!(TRANSLATION_LANGS as readonly string[]).includes(s)) throw new UserError(`unsupported translation language: ${l}`);
    return s;
};

export const TRANSLATE_SYSTEM = (lang: string) => `You translate company HR policy documents from English into ${LANG_NAMES[lang] ?? lang}.
Rules:
- Translate faithfully. Do not add, remove, summarise, soften or strengthen any obligation, right, number, date or deadline.
- Preserve the Markdown structure exactly: the same headings (same # levels), numbering, lists, tables and line breaks.
- Keep placeholders such as {{company}} or [bracketed text], URLs, e-mail addresses, statute names and acronyms unchanged.
- Use a clear, neutral, formal register ("usted").
- Output ONLY the translated Markdown, with no preface or commentary.`;

/** Pure: split markdown into chunks on heading boundaries, each <= max chars (oversized sections split on blank lines). */
export function chunkMarkdown(md: string, max = CHUNK_CHARS): string[] {
    const sections = md.split(/\n(?=#{1,6} )/);
    const out: string[] = [];
    let cur = '';
    const push = (s: string) => {
        if (cur && cur.length + s.length + 1 > max) { out.push(cur); cur = ''; }
        cur = cur ? `${cur}\n${s}` : s;
    };
    for (const s of sections) {
        if (s.length <= max) { push(s); continue; }
        for (const para of s.split(/\n\n/)) push(para.length > max ? para.slice(0, max) : `${para}\n`);
    }
    if (cur) out.push(cur);
    return out.filter((c) => c.trim());
}

/** Pure: crude structural check — heading count must survive translation. */
export function headingCount(md: string) { return (md.match(/^#{1,6} /gm) ?? []).length; }

export const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

async function loadPublishedVersion(sql: Sql, tenantId: string, versionId: string) {
    const [v] = await sql`SELECT pv.id, pv.status, pv.version_label, d.id AS document_id, d.title FROM policy_version pv
                          JOIN policy_document d ON d.id = pv.document_id WHERE pv.id = ${versionId} AND d.tenant_id = ${tenantId}`;
    if (!v) throw new UserError('Version not found');
    if (v.status !== 'published' && v.status !== 'approved') throw new UserError('Only approved or published versions can be translated');
    return v;
}

export async function englishMarkdown(sql: Sql, versionId: string) {
    return stripClauseMarkers(await versionMarkdown(sql, versionId)).replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

/** HR admin: (re)generate an AI draft. Overwrites an existing draft; an approved translation is reset to draft. */
export async function generateDraft(sql: Sql, tenantId: string | null | undefined, p: { versionId: string; lang: string }, actor: string, llm: Llm, modelId?: string) {
    const t = T(tenantId);
    const lang = assertLang(p.lang);
    const v = await loadPublishedVersion(sql, t, p.versionId);
    const en = await englishMarkdown(sql, v.id);
    if (!en.trim()) throw new UserError('This version has no text to translate');
    if (en.length > MAX_TRANSLATION_CHARS) throw new UserError('This policy is too long to translate automatically');
    const parts: string[] = [];
    for (const chunk of chunkMarkdown(en)) parts.push((await llm(TRANSLATE_SYSTEM(lang), chunk, 4000, 0)).trim());
    const md = parts.join('\n\n').trim() + '\n';
    if (!md.trim()) throw new UserError('The translation service returned no text; try again');
    const warnings = headingCount(md) !== headingCount(en) ? ['Heading count differs from the English original; review the structure.'] : [];
    const hash = await contentHash(sql, v.id);
    const [r] = await sql`
        INSERT INTO policy_version_translation (tenant_id, version_id, lang, markdown, source_hash, translated_by, status, model_id, created_by, updated_by)
        VALUES (${t}, ${v.id}, ${lang}, ${md}, ${hash}, 'ai', 'draft', ${modelId ?? null}, ${actor}, ${actor})
        ON CONFLICT (tenant_id, version_id, lang) DO UPDATE SET markdown = EXCLUDED.markdown, source_hash = EXCLUDED.source_hash,
            translated_by = 'ai', status = 'draft', model_id = EXCLUDED.model_id, updated_by = EXCLUDED.updated_by,
            reviewed_by = NULL, reviewed_at = NULL, updated_at = now()
        RETURNING id`;
    await appendAudit(sql, { tenantId: t, actor, action: 'translation.generated', entityType: 'policy_version', entityId: v.id, data: { lang, translationId: r.id, sha: sha(md) } });
    return { id: r.id as string, lang, markdown: md, status: 'draft', warnings };
}

/** HR admin: save a human edit (always back to draft — it must be re-approved). */
export async function saveTranslation(sql: Sql, tenantId: string | null | undefined, p: { versionId: string; lang: string; markdown: string }, actor: string) {
    const t = T(tenantId);
    const lang = assertLang(p.lang);
    const md = String(p.markdown ?? '');
    if (!md.trim()) throw new UserError('markdown is required');
    if (md.length > MAX_TRANSLATION_CHARS) throw new UserError('translation is too long');
    const v = await loadPublishedVersion(sql, t, p.versionId);
    const hash = await contentHash(sql, v.id);
    const [r] = await sql`
        INSERT INTO policy_version_translation (tenant_id, version_id, lang, markdown, source_hash, translated_by, status, created_by, updated_by)
        VALUES (${t}, ${v.id}, ${lang}, ${md}, ${hash}, 'human', 'draft', ${actor}, ${actor})
        ON CONFLICT (tenant_id, version_id, lang) DO UPDATE SET markdown = EXCLUDED.markdown, source_hash = EXCLUDED.source_hash,
            translated_by = 'human', status = 'draft', updated_by = EXCLUDED.updated_by, reviewed_by = NULL, reviewed_at = NULL, updated_at = now()
        RETURNING id`;
    await appendAudit(sql, { tenantId: t, actor, action: 'translation.edited', entityType: 'policy_version', entityId: v.id, data: { lang, translationId: r.id, sha: sha(md) } });
    return { id: r.id as string, status: 'draft' };
}

/** HR admin: approve (publish to employees). Refused if the English text changed since the translation was made. */
export async function approveTranslation(sql: Sql, tenantId: string | null | undefined, p: { versionId: string; lang: string }, actor: string) {
    const t = T(tenantId);
    const lang = assertLang(p.lang);
    const [r] = await sql`SELECT id, source_hash, markdown FROM policy_version_translation WHERE tenant_id = ${t} AND version_id = ${p.versionId} AND lang = ${lang}`;
    if (!r) throw new UserError('Translation not found');
    if (r.source_hash && r.source_hash !== await contentHash(sql, p.versionId)) throw new UserError('The English text changed since this translation was made; regenerate or re-save it first');
    await sql`UPDATE policy_version_translation SET status = 'approved', reviewed_by = ${actor}, reviewed_at = now(), updated_at = now() WHERE id = ${r.id}`;
    await appendAudit(sql, { tenantId: t, actor, action: 'translation.approved', entityType: 'policy_version', entityId: p.versionId, data: { lang, translationId: r.id, sha: sha(r.markdown) } });
    return { id: r.id as string, status: 'approved' };
}

/** HR admin: all translations of a version (any status) + the English source for side-by-side review. */
export async function adminGet(sql: Sql, tenantId: string | null | undefined, versionId: string) {
    const t = T(tenantId);
    const v = await loadPublishedVersion(sql, t, versionId);
    const current = await contentHash(sql, v.id);
    const rows = await sql`SELECT id, lang, markdown, status, translated_by AS "translatedBy", model_id AS "modelId", source_hash,
            created_by AS "createdBy", updated_by AS "updatedBy", reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", updated_at AS "updatedAt"
        FROM policy_version_translation WHERE tenant_id = ${t} AND version_id = ${v.id} ORDER BY lang`;
    return { versionId: v.id, title: v.title, versionLabel: v.version_label, english: await englishMarkdown(sql, v.id),
        translations: rows.map(({ source_hash, ...r }: any) => ({ ...r, stale: !!source_hash && source_hash !== current })) };
}

/** Employee: the APPROVED translation of a version, or null. Never returns drafts. */
export async function approvedTranslation(sql: Sql, tenantId: string | null | undefined, versionId: string, lang: string) {
    const t = T(tenantId);
    const l = assertLang(lang);
    const [r] = await sql`SELECT tr.markdown, tr.lang, tr.translated_by AS "translatedBy", tr.reviewed_at AS "reviewedAt", d.title, pv.version_label AS "versionLabel"
        FROM policy_version_translation tr JOIN policy_version pv ON pv.id = tr.version_id JOIN policy_document d ON d.id = pv.document_id
        WHERE tr.tenant_id = ${t} AND d.tenant_id = ${t} AND tr.version_id = ${versionId} AND tr.lang = ${l} AND tr.status = 'approved'`;
    return r ? { ...r, authoritative: false, notice: 'translation' } : null;
}

/** Which published versions have approved translations (for "Available in Español" badges). */
export async function availableTranslations(sql: Sql, tenantId: string | null | undefined, lang: string) {
    const l = assertLang(lang);
    const rows = await sql`SELECT version_id FROM policy_version_translation WHERE tenant_id = ${T(tenantId)} AND lang = ${l} AND status = 'approved'`;
    return rows.map((r: any) => r.version_id as string);
}
