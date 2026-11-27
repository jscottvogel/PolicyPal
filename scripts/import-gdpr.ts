/**
 * Load GDPR (Regulation (EU) 2016/679) text from EUR-Lex / Publications Office Cellar into framework 'gdpr'.
 * EU legal texts are reusable with attribution (Commission Decision 2011/833/EU) — see EURLEX_ATTRIBUTION.
 * Usage: npx tsx --env-file=.env.local scripts/import-gdpr.ts [file.html] [--dry-run] [--insert-articles]  (--insert-articles: also insert article-level controls; off by default — they would count as coverage gaps)
 */
import { readFileSync } from 'fs';
import { neon } from '@neondatabase/serverless';
import { fetchGdpr, parseGdprHtml, upsertControlText, normalizeGdprRef, looseRefKey, EURLEX_ATTRIBUTION } from '../amplify/functions/common/governance/control-text';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const sql = neon(process.env.DATABASE_URL!);
const { url, html } = file ? { url: file, html: readFileSync(file, 'utf8') } : await fetchGdpr();
const items = parseGdprHtml(html);
const retrieved = new Date().toISOString().slice(0, 10);
console.log(`GDPR from ${url}: parsed ${items.length} refs (${items.filter((i) => /^Article \d+$/.test(i.ref)).length} articles)`);
if (args.includes('--dry-run')) {
    const keys = new Set(items.map((i) => looseRefKey(normalizeGdprRef(i.ref))));
    const db = (await sql.query(`SELECT c.ref FROM control c JOIN control_framework f ON f.id=c.framework_id WHERE f.key='gdpr'`)) as any[];
    const miss = db.filter((d) => !keys.has(looseRefKey(normalizeGdprRef(d.ref))));
    console.log(`DB ${db.length}, matched ${db.length - miss.length}, unmatched:`, miss.map((m) => m.ref).slice(0, 60));
    process.exit(0);
}
const r = await upsertControlText(sql as any, items, {
    frameworkKey: 'gdpr', frameworkName: 'EU GDPR', source: 'eur-lex',
    meta: { retrieved, celex: '32016R0679', url: 'https://eur-lex.europa.eu/eli/reg/2016/679/oj', attribution: EURLEX_ATTRIBUTION },
    ancestorFallback: true,
    insertUnmatched: !args.includes('--insert-articles') ? false : (c) => /^Article \d+$/.test(c.ref),
});
console.log(JSON.stringify({ ...r, unmatchedDb: r.unmatchedDb.slice(0, 50), unmatchedCount: r.unmatchedDb.length }, null, 2));
