/**
 * Import PolicyPal-original HR handbook templates (templates/hr/*.md) into policy_template / template_control.
 *
 *   npx tsx --env-file=.env.local scripts/import-hr-templates.ts
 *
 * Idempotent: upsert by source_key ('policypal-hr:<key>'); template_control rows are replaced per template.
 * SCF HRS refs in frontmatter become 'direct' template_control rows, which instantiate turns into PROPOSED mappings.
 */
import { neon } from '@neondatabase/serverless';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseHrTemplate, HR_SOURCE } from '../amplify/functions/common/templates/hr-templates';

async function main() {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL not set (use --env-file=.env.local)');
    const sql = neon(process.env.DATABASE_URL);
    const dir = 'templates/hr';
    const files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
    const scfIdx = new Map<string, string>((await sql`
        SELECT c.id, c.ref FROM control c JOIN control_framework f ON f.id = c.framework_id
        WHERE f.key = 'scf' AND c.ref LIKE 'HRS-%'`).map((r: any) => [r.ref, r.id]));
    let mapped = 0;
    for (const f of files) {
        const t = parseHrTemplate(readFileSync(join(dir, f), 'utf8'));
        const key = `${HR_SOURCE.sourceKeyPrefix}:${t.key}`;
        const refs = t.scf.map((ref) => ({ standard: 'SCF', ref, framework: 'scf', mapped: scfIdx.has(ref), procedures: [] }));
        const sections = Object.entries(t.sections).map(([ref, heading]) => ({ procedureId: ref, heading }));
        const [row] = await sql`
            INSERT INTO policy_template (source_key, source_repo, source_path, source_commit, license, attribution, title, category, summary, markdown, framework_refs, metadata)
            VALUES (${key}, ${HR_SOURCE.repo}, ${join(dir, f)}, ${null}, ${HR_SOURCE.license}, ${HR_SOURCE.attribution}, ${t.title}, 'HR', ${t.summary},
                    ${t.markdown}, ${JSON.stringify(refs)}::jsonb, ${JSON.stringify({ sections, placeholders: t.placeholders, author: 'PolicyPal' })}::jsonb)
            ON CONFLICT (source_key) DO UPDATE SET source_repo = EXCLUDED.source_repo, source_path = EXCLUDED.source_path,
                license = EXCLUDED.license, attribution = EXCLUDED.attribution, title = EXCLUDED.title, category = EXCLUDED.category,
                summary = EXCLUDED.summary, markdown = EXCLUDED.markdown, framework_refs = EXCLUDED.framework_refs,
                metadata = EXCLUDED.metadata, updated_at = now()
            RETURNING id`;
        await sql`DELETE FROM template_control WHERE template_id = ${row.id}`;
        const list = t.scf.filter((r) => scfIdx.has(r));
        for (const ref of list) {
            const secs = t.sections[ref] ? [t.sections[ref]] : [];
            await sql`INSERT INTO template_control (template_id, control_id, via, sections) VALUES (${row.id}, ${scfIdx.get(ref)}, 'direct', ${secs})`;
        }
        mapped += list.length;
        console.log(`${key.padEnd(48)} scf=${t.scf.length} mapped=${list.length} placeholders=${t.placeholders.length}`);
    }
    console.log(`\n${files.length} HR templates imported (${HR_SOURCE.license}); template_control rows: ${mapped}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
