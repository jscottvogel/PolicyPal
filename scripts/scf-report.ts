/** Summarise SCF/framework state in Neon. Usage: npx tsx --env-file=.env.local scripts/scf-report.ts */
import { getSql } from '../amplify/functions/common/db';

const sql = getSql();
console.table(await sql`
  SELECT f.key, f.version, f.source, count(c.id)::int AS controls,
         count(*) FILTER (WHERE c.metadata ? 'stub')::int AS stubs,
         count(c.embedding)::int AS embedded
  FROM control_framework f LEFT JOIN control c ON c.framework_id = f.id
  GROUP BY f.key, f.version, f.source ORDER BY f.key`);
console.table(await sql`
  SELECT e.key AS framework, count(*)::int AS crosswalks
  FROM control_crosswalk x JOIN control c ON c.id = x.ext_control_id JOIN control_framework e ON e.id = c.framework_id
  GROUP BY e.key ORDER BY e.key`);
console.log('leftover seed-only controls (not in official SCF):',
  (await sql`SELECT c.ref FROM control c JOIN control_framework f ON f.id = c.framework_id
             WHERE f.key = 'scf' AND c.metadata ? 'seed' ORDER BY c.ref`).map((r: any) => r.ref).join(', ') || 'none');
console.table(await sql`
  SELECT c.ref, c.title, string_agg(DISTINCT e.ref, ', ') AS nist
  FROM control c JOIN control_framework f ON f.id = c.framework_id AND f.key = 'scf'
  LEFT JOIN control_crosswalk x ON x.scf_control_id = c.id
  LEFT JOIN control e ON e.id = x.ext_control_id AND e.framework_id = (SELECT id FROM control_framework WHERE key = 'nist-800-53r5')
  WHERE c.ref IN ('GOV-01', 'HRS-05.1', 'HRS-05', 'SAT-01')
  GROUP BY c.ref, c.title ORDER BY c.ref`);
console.table(await sql`
  SELECT c.ref, c.title, count(m.clause_id)::int AS mapped_clauses
  FROM clause_control_map m JOIN control c ON c.id = m.control_id GROUP BY c.ref, c.title`);
