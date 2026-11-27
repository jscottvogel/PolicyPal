/**
 * End-to-end check of the Neon wiring: uses the same db module the chat Lambda
 * uses to write an audit row, reads it back, then deletes it.
 * Usage: npm run db:test
 */
import { getSql, logQa } from '../amplify/functions/common/db';

const sql = getSql();
const [info] = await sql`SELECT version() AS version, current_database() AS db`;
console.log('connected:', info.db, '|', String(info.version).split(' on ')[0]);

const id = await logQa({
    question: 'e2e test: how many PTO days?',
    answer: 'e2e test answer [1]',
    citations: [{ text: 'test', path: 'vacation.pdf' }],
    modelId: 'test-model',
    userId: 'e2e-test',
});
console.log('inserted qa_audit_log id:', id);

const [row] = await sql`SELECT question, citations, model_id FROM qa_audit_log WHERE id = ${id}`;
console.log('read back:', JSON.stringify(row));
if (row?.question !== 'e2e test: how many PTO days?') throw new Error('round-trip mismatch');

await sql`DELETE FROM qa_audit_log WHERE id = ${id}`;
console.log('cleanup ok — Neon wiring PASSED');
