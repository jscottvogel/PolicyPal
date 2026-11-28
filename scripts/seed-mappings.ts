/**
 * Demo clause -> SCF control mappings for vacation / acceptable-use policies.
 * Polls until clauses exist (W1 ingest), then maps by keyword rules. Idempotent.
 * Usage: npx tsx --env-file=.env.local scripts/seed-mappings.ts [--wait-seconds=600]
 */
import { neon } from '@neondatabase/serverless';

const sql = neon(process.env.DATABASE_URL!);
const q = (t: string, p: any[] = []) => sql.query(t, p) as Promise<any[]>;
const waitSec = Number(process.argv.find((a) => a.startsWith('--wait-seconds='))?.split('=')[1] ?? 600);

// Refs verified against official SCF 2026.3 (github.com/securecontrolsframework).
// [document title regex, clause text regex, SCF ref, rationale]
const RULES: [RegExp, RegExp, string, string][] = [
    [/vacation|leave|pto|time.?off/i, /accru|entitle|eligib|full.?time|employee/i, 'HRS-06', 'Defines terms of employment (leave entitlement).'],
    [/vacation|leave|pto|time.?off/i, /approv|request|manager|supervisor/i, 'HRS-04', 'Assigns manager/HR responsibilities for leave approval.'],
    [/vacation|leave|pto|time.?off/i, /terminat|separat|payout|resign/i, 'HRS-12', 'Leave handling on termination of employment.'],
    [/acceptable|aup|use|it|computer|technology/i, /acceptable|prohibit|must not|shall not|unacceptable|personal use/i, 'HRS-06.1', 'Rules of behavior for technology use.'],
    [/acceptable|aup|use|it|computer|technology/i, /e-?mail|internet|social media|messag|phone/i, 'HRS-06.2', 'Social media & communications restrictions.'],
    [/acceptable|aup|use|it|computer|technology/i, /password|credential|authenticat|mfa|login/i, 'IAC-14', 'Authenticator management obligations.'],
    [/acceptable|aup|use|it|computer|technology/i, /confidential|sensitive|data|information/i, 'DCH-01', 'Data protection obligations for users.'],
    [/acceptable|aup|use|it|computer|technology/i, /laptop|device|endpoint|antivirus|malware|software/i, 'END-01', 'Endpoint security obligations.'],
    [/./, /disciplin|sanction|violation|terminat.*employment|corrective action/i, 'HRS-10', 'Personnel sanctions for non-compliance.'],
    [/./, /training|awareness/i, 'SAT-04', 'Awareness training requirement.'],
    [/./, /incident|report.*(loss|theft|breach|suspicious)/i, 'IRO-01', 'Incident reporting obligation.'],
];

const deadline = Date.now() + waitSec * 1000;
let clauses: any[] = [];
for (;;) {
    clauses = await q(`
        SELECT DISTINCT ON (cv.clause_id) cv.clause_id, d.title, coalesce(cv.heading,'') || ' ' || cv.text AS text
        FROM clause_version cv JOIN policy_version pv ON pv.id = cv.policy_version_id
        JOIN clause c ON c.id = cv.clause_id JOIN policy_document d ON d.id = c.document_id
        WHERE length(cv.text) > 40
        ORDER BY cv.clause_id, (pv.status = 'published') DESC, pv.created_at DESC`);
    const relevant = clauses.filter((c) => /vacation|leave|pto|acceptable|aup/i.test(c.title));
    if (relevant.length || Date.now() > deadline) break;
    console.log(`waiting for clauses (${clauses.length} total, 0 vacation/AUP)...`);
    await new Promise((r) => setTimeout(r, 15000));
}
const controls = new Map((await q(`SELECT c.ref, c.id FROM control c JOIN control_framework f ON f.id=c.framework_id WHERE f.key='scf'`)).map((r) => [r.ref, r.id]));

const MAX_PER_RULE = 3;
let made = 0;
for (const [docRe, textRe, ref, rationale] of RULES) {
    const ctl = controls.get(ref);
    if (!ctl) continue;
    const hits = clauses.filter((c) => /vacation|leave|pto|acceptable|aup|use policy/i.test(c.title) && docRe.test(c.title) && textRe.test(c.text)).slice(0, MAX_PER_RULE);
    for (const h of hits) {
        // Keyword-rule demo mappings are proposals: they only count toward coverage once a human approves them.
        const r = await q(`INSERT INTO clause_control_map (clause_id, control_id, rationale, mapped_by, source, status, method, proposed_by)
                           VALUES ($1,$2,$3,'seed-mappings','manual','proposed','seed','system:seed') ON CONFLICT DO NOTHING RETURNING 1`, [h.clause_id, ctl, rationale]);
        made += r.length;
        if (r.length) console.log(`  ${ref} <- [${h.title}] ${h.text.slice(0, 70).replace(/\s+/g, ' ')}`);
    }
}
const [{ n }] = await q('SELECT count(*)::int n FROM clause_control_map');
console.log(`clauses scanned: ${clauses.length}; new mappings: ${made}; total mappings: ${n}`);
