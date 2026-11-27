/**
 * Import LICENSED control text (ISO/IEC 27001, PCI DSS, AICPA TSC, or any framework) from a CSV or XLSX
 * file exported from the customer's own licensed copy.
 *
 * ⚠ ISO, PCI SSC and AICPA texts are copyrighted. PolicyPal never fetches them; only load text you are
 *   licensed to use internally. The license note is stored on each control (metadata.licenseNote).
 *
 * Columns are detected from the header row (first 10 rows scanned):
 *   ref    : Ref | ID | Control | Control ID | Requirement | Criteria | Clause | Section ...
 *   title  : Title | Name | Control Name | Heading ...
 *   text   : Text | Description | Requirement text | Statement | Guidance ...
 *   family : Family | Domain | Category | Group | Theme (optional)
 *
 * Usage: npx tsx --env-file=.env.local scripts/import-control-text.ts <frameworkKey> <file.csv|file.xlsx>
 *          [--license "Licensed copy ISO/IEC 27001:2022, Acme Corp, #12345"] [--insert] [--dry-run]
 *   --insert   also insert rows whose ref is not yet a control (default: update existing controls only)
 */
import { readFileSync } from 'fs';
import { neon } from '@neondatabase/serverless';
import { parseCsv, parseXlsxTable, tableToControls, upsertControlText } from '../amplify/functions/common/governance/control-text';

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const pos = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--license');
const [frameworkKey, file] = pos;
if (!frameworkKey || !file) { console.error('Usage: import-control-text.ts <frameworkKey> <file.csv|xlsx> [--license note] [--insert] [--dry-run]'); process.exit(1); }
const items = /\.xlsx$/i.test(file) ? await parseXlsxTable(readFileSync(file)) : tableToControls(parseCsv(readFileSync(file, 'utf8')));
console.log(`Parsed ${items.length} rows from ${file}; sample:`, items.slice(0, 3));
if (args.includes('--dry-run')) process.exit(0);
const sql = neon(process.env.DATABASE_URL!);
const r = await upsertControlText(sql as any, items, {
    frameworkKey, source: 'licensed-upload',
    meta: { licenseNote: flag('--license') ?? 'Customer-supplied licensed copy', retrieved: new Date().toISOString().slice(0, 10), file: file.split('/').pop() },
    insertUnmatched: args.includes('--insert'),
});
console.log(JSON.stringify({ ...r, unmatchedDb: r.unmatchedDb.slice(0, 50), unmatchedCount: r.unmatchedDb.length }, null, 2));
