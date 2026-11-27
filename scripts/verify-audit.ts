/** Verifies the deployed chat Lambda wrote an audit row for question $Q. */
import { getSql } from '../amplify/functions/common/db';

const sql = getSql();
const rows = await sql`SELECT id, created_at, user_id, model_id, left(answer, 80) AS answer
                       FROM qa_audit_log WHERE question = ${process.env.Q}`;
console.log('neon qa_audit_log rows:', JSON.stringify(rows));
if (rows.length !== 1) { console.error('FAIL: audit row not found'); process.exit(1); }
console.log('PASS: deployed chat Lambda wrote to Neon');
