/**
 * SCF import.
 *   npx tsx --env-file=.env.local scripts/import-scf.ts                      # latest workbook from GitHub (default)
 *   npx tsx --env-file=.env.local scripts/import-scf.ts <path/to/SCF.xlsx>   # local workbook
 *   add --embed to embed SCF controls (Titan v1; needs AWS_PROFILE/AWS_REGION)
 *
 * Source: https://github.com/securecontrolsframework/securecontrolsframework (CC BY-ND 4.0).
 * The workbook is cached in data/scf/ (gitignored) and never committed.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { neon } from '@neondatabase/serverless';
import { loadScf, parseScfWorkbook } from '../amplify/functions/common/governance/scf';

const SCF_REPO = 'securecontrolsframework/securecontrolsframework';

/** Resolve the newest secure-controls-framework-scf-YYYY-N.xlsx in the repo root and cache it locally. */
async function fetchLatestScf(): Promise<string> {
    const res = await fetch(`https://api.github.com/repos/${SCF_REPO}/contents/`, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(`GitHub API ${res.status}`);
    const files = (await res.json() as any[]).filter((f) => /^secure-controls-framework-scf-.*\.xlsx$/i.test(f.name));
    if (!files.length) throw new Error(`No SCF workbook found in ${SCF_REPO}`);
    files.sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
    const f = files[0];
    const version = f.name.match(/scf-(\d{4})-(\d+)/i)?.slice(1).join('.') ?? 'latest';
    const path = `data/scf/scf-${version}.xlsx`;
    if (!existsSync(path)) {
        mkdirSync('data/scf', { recursive: true });
        console.log(`Downloading ${f.name} (${(f.size / 1e6).toFixed(1)} MB) from GitHub...`);
        const bin = await fetch(f.download_url);
        if (!bin.ok) throw new Error(`Download failed: ${bin.status}`);
        writeFileSync(path, Buffer.from(await bin.arrayBuffer()));
    } else console.log(`Using cached ${path}`);
    return path;
}

const args = process.argv.slice(2);
const sql = neon(process.env.DATABASE_URL!);

const path = args.find((a) => !a.startsWith('--')) ?? await fetchLatestScf();
const { controls, extColumns } = await parseScfWorkbook(readFileSync(path));
console.log(`Parsed ${controls.length} SCF controls; crosswalk columns:`, extColumns);
const r = await loadScf(sql as any, controls, { version: path.match(/20\d\d(\.\d+)*/)?.[0] });
console.log('Imported:', r);

if (args.includes('--embed')) {
    const { embedControls } = await import('../amplify/functions/api/actions/governance');
    let total = 0, k = 0;
    do { k = await embedControls(['scf'], 100); total += k; console.log(`embedded ${total}`); } while (k > 0);
}
