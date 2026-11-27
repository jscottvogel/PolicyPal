/**
 * Re-ingests local policy files into Neon through the same code path as the sync Lambda.
 * Usage:
 *   AWS_PROFILE=AdministratorAccess-520477993393 AWS_REGION=us-east-1 \
 *     npx tsx --env-file=.env.local scripts/migrate-s3-index.ts [file ...]
 * Files default to vacation.pdf and "Acceptable Use Policy (AUP).pdf" in the project root;
 * each is stored with source_path `public/<basename>` to match the S3 key used by sync.
 */
import { readFileSync } from 'fs';
import { basename, join } from 'path';
import { getSql } from '../amplify/functions/common/db';
import { ingestFileBuffer } from '../amplify/functions/common/clause-store';

const root = join(import.meta.dirname, '..');
const files = process.argv.slice(2).length ? process.argv.slice(2) : ['vacation.pdf', 'Acceptable Use Policy (AUP).pdf'];
const sql = getSql();

for (const f of files) {
    const path = f.startsWith('/') ? f : join(root, f);
    const r = await ingestFileBuffer(sql, { sourcePath: `public/${basename(path)}`, buffer: new Uint8Array(readFileSync(path)) });
    console.log(`${basename(path)}: ${r.outcome} document=${r.documentId} version=${r.versionId} clauses=${r.clauseCount}`);
}

const [counts] = (await sql.query(`SELECT
    (SELECT count(*) FROM policy_document)::int AS documents,
    (SELECT count(*) FROM policy_version)::int AS versions,
    (SELECT count(*) FROM clause)::int AS clauses,
    (SELECT count(*) FROM clause_version)::int AS clause_versions,
    (SELECT count(*) FROM clause_version WHERE embedding IS NOT NULL)::int AS embedded,
    (SELECT count(*) FROM clause_edge)::int AS edges`)) as any[];
console.log('Neon counts:', counts);
