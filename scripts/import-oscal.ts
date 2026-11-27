/**
 * Import the NIST SP 800-53 Rev 5 OSCAL catalog into control_framework 'nist-800-53r5'.
 * Usage: npx tsx --env-file=.env.local scripts/import-oscal.ts [url|file.json] [--embed]
 *   --embed  embed NIST base controls (no enhancements) with Titan v1 (needs AWS_PROFILE/AWS_REGION)
 */
import { readFileSync } from 'fs';
import { neon } from '@neondatabase/serverless';
import { loadCatalog, parseCatalog, NIST_CATALOG_URL } from '../amplify/functions/common/governance/oscal';

const args = process.argv.slice(2);
const src = args.find((a) => !a.startsWith('--')) ?? NIST_CATALOG_URL;
const sql = neon(process.env.DATABASE_URL!);

console.log(`Loading ${src} ...`);
const json = /^https?:/.test(src) ? await (await fetch(src)).json() : JSON.parse(readFileSync(src, 'utf8'));
const parsed = parseCatalog(json);
const base = parsed.controls.filter((c) => !c.metadata.enhancement).length;
console.log(`Parsed "${parsed.title}" v${parsed.version}: ${parsed.controls.length} controls (${base} base, ${parsed.controls.length - base} enhancements)`);
const r = await loadCatalog(sql as any, parsed, 'nist-800-53r5', 'NIST SP 800-53 Rev 5');
const [{ n }] = (await sql.query(`SELECT count(*)::int n FROM control c JOIN control_framework f ON f.id=c.framework_id WHERE f.key='nist-800-53r5'`)) as any[];
console.log(`Loaded ${r.controls} controls; framework now has ${n} rows`);

if (args.includes('--embed')) {
    const { embedControls } = await import('../amplify/functions/api/actions/governance');
    let total = 0, k = 0;
    do {
        k = await embedControls(['nist-800-53r5'], 100, `AND (c.metadata->>'parent') IS NULL`);
        total += k; console.log(`embedded ${total}`);
    } while (k > 0);
}
