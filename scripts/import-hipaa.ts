/**
 * Load HIPAA (45 CFR Part 164) text from the official eCFR API (public domain) into framework 'hipaa'.
 * Updates crosswalk stub controls (title/description, removes metadata.stub, metadata.source='ecfr').
 * Usage: npx tsx --env-file=.env.local scripts/import-hipaa.ts [file.xml] [--dry-run] [--insert-sections]
 *   file.xml   use a saved eCFR XML instead of fetching
 *   --dry-run  parse + report match rate only
 *   --insert-sections  also insert section-level controls (e.g. '§ 164.308') not in the SCF crosswalk.
 *                      Off by default: extra controls would count as coverage gaps.
 */
import { readFileSync } from 'fs';
import { neon } from '@neondatabase/serverless';
import { fetchHipaa, parseEcfrPart, upsertControlText, normalizeHipaaRef, looseRefKey } from '../amplify/functions/common/governance/control-text';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const sql = neon(process.env.DATABASE_URL!);
const { date, xml } = file ? { date: 'local-file', xml: readFileSync(file, 'utf8') } : await fetchHipaa();
const items = parseEcfrPart(xml);
console.log(`eCFR 45 CFR Part 164 as of ${date}: parsed ${items.length} refs (${items.filter((i) => !i.ref.includes('(')).length} sections)`);
if (args.includes('--dry-run')) {
    const keys = new Set(items.map((i) => looseRefKey(normalizeHipaaRef(i.ref))));
    const db = (await sql.query(`SELECT c.ref FROM control c JOIN control_framework f ON f.id=c.framework_id WHERE f.key='hipaa'`)) as any[];
    const miss = db.filter((d) => !keys.has(looseRefKey(normalizeHipaaRef(d.ref))));
    console.log(`DB ${db.length}, matched ${db.length - miss.length}, unmatched:`, miss.map((m) => m.ref).slice(0, 60));
    process.exit(0);
}
const r = await upsertControlText(sql as any, items, {
    frameworkKey: 'hipaa', frameworkName: 'HIPAA', source: 'ecfr',
    meta: { retrieved: date, citation: '45 CFR Part 164', url: 'https://www.ecfr.gov/current/title-45/part-164', license: 'US Government work (public domain)' },
    ancestorFallback: true,
    // Section-level controls only (e.g. "§ 164.308") — useful as parents in the drawer; skip paragraph noise.
    insertUnmatched: !args.includes('--insert-sections') ? false : (c) => !c.ref.includes('('),
});
await sql.query(`UPDATE control_framework SET version = $1 WHERE key = 'hipaa'`, [`eCFR ${date}`]);
console.log(JSON.stringify({ ...r, unmatchedDb: r.unmatchedDb.slice(0, 50), unmatchedCount: r.unmatchedDb.length }, null, 2));
