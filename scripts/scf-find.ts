/** Look up official SCF refs by title keyword. Usage: npx tsx --env-file=.env.local scripts/scf-find.ts "rules of behavior" ... */
import { getSql } from '../amplify/functions/common/db';

const sql = getSql();
for (const term of process.argv.slice(2)) {
    const rows = await sql`SELECT c.ref, c.title FROM control c JOIN control_framework f ON f.id = c.framework_id
                           WHERE f.key = 'scf' AND c.title ILIKE ${'%' + term + '%'} ORDER BY c.ref LIMIT 6`;
    console.log(`${term}: ${rows.map((r: any) => `${r.ref} ${r.title}`).join(' | ') || '(none)'}`);
}
