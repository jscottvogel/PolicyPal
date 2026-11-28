/**
 * Import open-source policy templates into policy_template / template_control.
 *
 *   npx tsx --env-file=.env.local scripts/import-templates.ts [--dir tmp/j1/repo] [--source jupiterone|comply]
 *
 * JupiterOne/security-policy-templates (CC BY-SA 4.0) at a pinned commit is the primary source. Reads from a local
 * checkout (--dir) or raw.githubusercontent.com at the pinned SHA. Idempotent (upsert by source_key; template_control
 * rows are replaced per template).
 */
import { neon } from '@neondatabase/serverless';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import {
    assembleTemplate, buildAttribution, frameworkFor, mapRefToFramework, mergeRefs,
    refsFromControlsMapping, refsFromStandardFile, type RawRef,
} from '../amplify/functions/common/templates/template-utils';
import { looseRefKey } from '../amplify/functions/common/governance/control-text';

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const SOURCE = opt('source') ?? 'jupiterone';
const DIR = opt('dir');

const SOURCES = {
    jupiterone: { repo: 'JupiterOne/security-policy-templates', commit: '3b433626dbe1c355777ac9b7ff83805cdfa43dc9', license: 'CC-BY-SA-4.0', author: 'JupiterOne' },
    comply: { repo: 'strongdm/comply', commit: 'master', license: 'Apache-2.0', author: 'strongDM' },
} as const;
const src = (SOURCES as any)[SOURCE];
if (!src) throw new Error(`unknown --source ${SOURCE}`);

async function read(path: string): Promise<string> {
    if (DIR && existsSync(join(DIR, path))) return readFileSync(join(DIR, path), 'utf8');
    const r = await fetch(`https://raw.githubusercontent.com/${src.repo}/${src.commit}/${path}`);
    if (!r.ok) throw new Error(`${r.status} ${path}`);
    return r.text();
}
const readJson = async (p: string) => JSON.parse(await read(p));

const sql = neon(process.env.DATABASE_URL!);

async function frameworkIndexes() {
    const rows = await sql`SELECT f.key, c.id, c.ref FROM control c JOIN control_framework f ON f.id = c.framework_id
                           WHERE f.key IN ('soc2-tsc','hipaa','pci-dss-4','nist-800-53r5')`;
    const idx = new Map<string, Map<string, string>>();
    for (const r of rows as any[]) {
        if (!idx.has(r.key)) idx.set(r.key, new Map());
        idx.get(r.key)!.set(looseRefKey(r.ref), r.id);
    }
    const xw = await sql`SELECT x.ext_control_id, s.id, s.ref FROM control_crosswalk x JOIN control s ON s.id = x.scf_control_id`;
    const cross = new Map<string, string[]>();
    for (const r of xw as any[]) (cross.get(r.ext_control_id) ?? cross.set(r.ext_control_id, []).get(r.ext_control_id)!).push(r.id);
    return { idx, cross };
}

const firstParagraph = (md: string) => (md.split(/\n\n+/).find((p) => p.trim() && !/^[#>|`-]/.test(p.trim())) ?? '')
    .replace(/\s+/g, ' ').trim().slice(0, 400);

interface Tpl { key: string; path: string; title: string; category: string; markdown: string; refs: any[]; sections: { procedureId: string; heading: string }[]; procedureRefs: RawRef[] }

async function loadJupiterOne(): Promise<Tpl[]> {
    const cfg = await readJson('templates/config.json');
    const procById = new Map<string, any>(cfg.procedures.map((p: any) => [p.id, p]));
    const files = [
        'templates/standards/soc2/soc2-security.json', 'templates/standards/soc2/soc2-availability.json',
        'templates/standards/soc2/soc2-confidentiality.json', 'templates/standards/hipaa/2013.json',
        'templates/standards/pci-dss/pci-dss.json', 'templates/standards/nist-csf/v1.1.json', 'templates/standards/nist-csf/v2.0.0.json',
    ];
    let raw: RawRef[] = [];
    for (const f of files) { try { raw.push(...refsFromStandardFile(await readJson(f))); } catch (e) { console.warn('skip', f, (e as Error).message); } }
    for (const f of ['templates/standards/fedramp/v5/fedramp-high.json']) {
        try { raw.push(...refsFromStandardFile(await readJson(f)).map((r) => ({ ...r, standard: 'NIST 800-53r5' }))); } catch (e) { console.warn('skip', f, (e as Error).message); }
    }
    try { raw.push(...refsFromControlsMapping(await readJson('templates/standards/controls-mapping.json'))); } catch (e) { console.warn('skip controls-mapping', (e as Error).message); }
    raw = mergeRefs(raw);

    const out: Tpl[] = [];
    for (const p of cfg.policies) {
        if (p.id === 'ref' || !p.file) continue;
        const policyMd = await read(`templates/${p.file}.tmpl`).catch(() => read(`templates/${p.file}`));
        const procs = [];
        for (const id of p.procedures ?? []) {
            const pr = procById.get(id); if (!pr?.file) continue;
            const md = await read(`templates/${pr.file}.tmpl`).catch(() => read(`templates/${pr.file}`)).catch(() => '');
            procs.push({ id, name: pr.name, markdown: md, provider: pr.provider });
        }
        const { markdown, sections } = assembleTemplate({ title: p.name, policyMarkdown: policyMd, procedures: procs });
        const procSet = new Set<string>(p.procedures ?? []);
        const procedureRefs = raw.filter((r) => r.procedures.some((x) => procSet.has(x)))
            .map((r) => ({ ...r, procedures: r.procedures.filter((x) => procSet.has(x)) }));
        const category = cfg.domains?.find((d: any) => d.policies?.includes(p.id))?.name ?? 'General';
        out.push({ key: `jupiterone:${p.id}`, path: `templates/${p.file}.tmpl`, title: p.name, category, markdown, refs: [], sections, procedureRefs });
    }
    return out;
}

async function loadComply(): Promise<Tpl[]> {
    const listing = JSON.parse(execSync(`env -u GITHUB_TOKEN -u GH_TOKEN gh api repos/${src.repo}/contents/themes/comply-soc2/policies`, { encoding: 'utf8' }));
    const out: Tpl[] = [];
    for (const f of listing.filter((x: any) => x.name.endsWith('.md'))) {
        const txt = await read(f.path);
        const fm = txt.match(/^---\n([\s\S]*?)\n---\n?/);
        const title = fm?.[1].match(/^name:\s*(.+)$/m)?.[1].trim() ?? f.name.replace(/\.md$/, '');
        const body = (fm ? txt.slice(fm[0].length) : txt).replace(/\{\{\s*\.?Name\s*\}\}/g, '{{company}}');
        const satisfies = [...(fm?.[1].matchAll(/^\s*-\s*(CC\d+\.\d+|A\d\.\d|C\d\.\d|PI\d\.\d|P\d\.\d)\s*$/gm) ?? [])].map((m) => m[1]);
        out.push({ key: `comply:${f.name.replace(/\.md$/, '')}`, path: f.path, title, category: 'SOC 2', markdown: body.trim() + '\n', refs: [], sections: [],
            procedureRefs: satisfies.map((ref) => ({ standard: 'SOC 2', ref, procedures: [] })) });
    }
    return out;
}

async function main() {
    const { idx, cross } = await frameworkIndexes();
    const tpls = SOURCE === 'comply' ? await loadComply() : await loadJupiterOne();
    const stats: Record<string, { total: number; mapped: number }> = {};
    let direct = 0, scfTotal = 0;
    for (const t of tpls) {
        const controls = new Map<string, { via: 'direct' | 'crosswalk'; sections: Set<string> }>();
        const headingOf = new Map(t.sections.map((s) => [s.procedureId, s.heading]));
        const refs = t.procedureRefs.map((r) => {
            const fk = frameworkFor(r.standard);
            const id = fk ? mapRefToFramework(fk, r.ref, idx.get(fk) ?? new Map()) : null;
            // PCI DSS 3.2.1 refs are NOT matched to PCI DSS 4.0 by number (requirements were renumbered/rewritten
            // between versions); they are kept raw and flagged unmapped.
            const isPci3 = /^PCI/i.test(r.standard) && !/(v|dss\s*)4/i.test(r.standard);
            const secs = r.procedures.map((p) => headingOf.get(p)).filter(Boolean) as string[];
            if (id) {
                const e = controls.get(id) ?? { via: 'direct' as const, sections: new Set<string>() };
                e.via = 'direct'; secs.forEach((s) => e.sections.add(s)); controls.set(id, e);
                for (const scf of cross.get(id) ?? []) {
                    const s = controls.get(scf) ?? { via: 'crosswalk' as const, sections: new Set<string>() };
                    secs.forEach((x) => s.sections.add(x)); controls.set(scf, s);
                }
            }
            const st = (stats[r.standard] ??= { total: 0, mapped: 0 }); st.total++; if (id) st.mapped++;
            return { standard: r.standard, ref: r.ref, framework: fk, mapped: !!id, procedures: r.procedures,
                ...(isPci3 ? { note: 'PCI DSS 3.2.1 ref; not matched to PCI DSS 4.0 (no cross-version matching)' } : {}) };
        });
        const attribution = buildAttribution({ title: t.title, author: src.author, repo: src.repo, path: t.path, commit: src.commit, license: src.license });
        const summary = firstParagraph(t.markdown.replace(/\{\{company\}\}/g, 'the Company'));
        const [row] = await sql`
            INSERT INTO policy_template (source_key, source_repo, source_path, source_commit, license, attribution, title, category, summary, markdown, framework_refs, metadata)
            VALUES (${t.key}, ${src.repo}, ${t.path}, ${src.commit}, ${src.license}, ${attribution}, ${t.title}, ${t.category}, ${summary}, ${t.markdown},
                    ${JSON.stringify(refs)}::jsonb, ${JSON.stringify({ sections: t.sections, author: src.author })}::jsonb)
            ON CONFLICT (source_key) DO UPDATE SET source_repo = EXCLUDED.source_repo, source_path = EXCLUDED.source_path,
                source_commit = EXCLUDED.source_commit, license = EXCLUDED.license, attribution = EXCLUDED.attribution, title = EXCLUDED.title,
                category = EXCLUDED.category, summary = EXCLUDED.summary, markdown = EXCLUDED.markdown, framework_refs = EXCLUDED.framework_refs,
                metadata = EXCLUDED.metadata, updated_at = now()
            RETURNING id`;
        await sql`DELETE FROM template_control WHERE template_id = ${row.id}`;
        const list = [...controls.entries()];
        if (list.length) {
            await sql.query(
                `INSERT INTO template_control (template_id, control_id, via, sections)
                 SELECT $1, u.c, u.v, ARRAY(SELECT jsonb_array_elements_text(u.s)) FROM jsonb_to_recordset($2::jsonb) AS u(c uuid, v text, s jsonb)`,
                [row.id, JSON.stringify(list.map(([c, e]) => ({ c, v: e.via, s: [...e.sections] })))]);
        }
        const d = list.filter(([, e]) => e.via === 'direct').length;
        direct += d; scfTotal += list.length - d;
        console.log(`${t.key.padEnd(34)} refs=${String(refs.length).padStart(4)} direct=${String(d).padStart(4)} crosswalk-only=${list.length - d}`);
    }
    const [scf] = await sql`SELECT count(DISTINCT tc.control_id)::int AS n FROM template_control tc JOIN control c ON c.id = tc.control_id
                            JOIN control_framework f ON f.id = c.framework_id WHERE f.key = 'scf'`;
    console.log(`\n${tpls.length} templates imported from ${src.repo}@${src.commit.slice(0, 7)} (${src.license})`);
    for (const [s, v] of Object.entries(stats)) console.log(`  ${s.padEnd(16)} ${v.mapped}/${v.total} refs mapped (${v.total ? Math.round(100 * v.mapped / v.total) : 0}%)`);
    console.log(`  template_control rows: direct=${direct} crosswalk=${scfTotal}; distinct SCF controls covered: ${scf.n}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
