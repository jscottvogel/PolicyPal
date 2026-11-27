/**
 * Applies amplify/db/migrations/*.sql in order, once each, over the DIRECT
 * (unpooled) Neon connection. Usage: npm run db:migrate
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Client } from '@neondatabase/serverless';

const url = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL_UNPOOLED / DATABASE_URL not set (load .env.local)');

const dir = join(import.meta.dirname, '..', 'amplify', 'db', 'migrations');
const client = new Client(url);
await client.connect();
try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await client.query('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.name));
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
        if (applied.has(file)) { console.log(`skip    ${file}`); continue; }
        await client.query('BEGIN');
        try {
            await client.query(readFileSync(join(dir, file), 'utf8'));
            await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
            await client.query('COMMIT');
            console.log(`applied ${file}`);
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        }
    }
} finally {
    await client.end();
}
