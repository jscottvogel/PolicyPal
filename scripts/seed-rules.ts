/**
 * Seeds example JSONLogic decision rules, linking each to the best matching
 * in-force clause (full-text search) when one exists.
 * Usage: npx tsx --env-file=.env.local scripts/seed-rules.ts
 */
import { getSql } from '../amplify/functions/common/db';
import { evaluateRules, type DecisionRule } from '../amplify/functions/common/lifecycle/rules-engine';

const sql = getSql();

const findClause = async (query: string): Promise<{ id: string; eid: string; title: string } | null> => {
    const rows = await sql`
        SELECT cv.clause_id AS id, c.eid, d.title,
               ts_rank_cd(cv.tsv, websearch_to_tsquery('english', ${query})) AS rank
        FROM clause_version cv
        JOIN clause c ON c.id = cv.clause_id JOIN policy_document d ON d.id = c.document_id
        JOIN policy_version pv ON pv.id = cv.policy_version_id
        WHERE cv.tsv @@ websearch_to_tsquery('english', ${query})
        ORDER BY (pv.status = 'published') DESC, rank DESC LIMIT 1`;
    return (rows[0] as any) ?? null;
};

const seeds: (Omit<DecisionRule, 'clauseId'> & { search: string })[] = [
    {
        name: 'ca-daily-overtime',
        description: 'California: non-exempt employees working more than 8 hours in a workday are owed overtime (1.5x).',
        condition: { and: [{ '==': [{ var: 'jurisdiction' }, 'US-CA'] }, { '>': [{ var: 'hoursWorked' }, 8] }] },
        outcome: { decision: 'overtime_eligible', message: 'Hours beyond 8 in a workday are paid at 1.5x (CA Labor Code 510).' },
        search: 'overtime',
    },
    {
        name: 'pto-accrual-tier-1',
        description: 'PTO accrual for tenure under 2 years.',
        condition: { '<': [{ var: 'tenureYears' }, 2] },
        outcome: { decision: 'pto_tier_1', message: 'Accrues 10 days of PTO per year.' },
        search: 'vacation OR PTO OR "paid time off"',
    },
    {
        name: 'pto-accrual-tier-2',
        description: 'PTO accrual for tenure 2 to under 5 years.',
        condition: { and: [{ '>=': [{ var: 'tenureYears' }, 2] }, { '<': [{ var: 'tenureYears' }, 5] }] },
        outcome: { decision: 'pto_tier_2', message: 'Accrues 15 days of PTO per year.' },
        search: 'vacation OR PTO OR "paid time off"',
    },
    {
        name: 'pto-accrual-tier-3',
        description: 'PTO accrual for tenure of 5+ years.',
        condition: { '>=': [{ var: 'tenureYears' }, 5] },
        outcome: { decision: 'pto_tier_3', message: 'Accrues 20 days of PTO per year.' },
        search: 'vacation OR PTO OR "paid time off"',
    },
    {
        name: 'remote-work-approval',
        description: 'Remote work beyond 2 days/week or from outside the home jurisdiction requires manager approval.',
        condition: { or: [{ '>': [{ var: 'remoteDaysPerWeek' }, 2] }, { '!=': [{ var: 'workLocation' }, { var: 'jurisdiction' }] }] },
        outcome: { decision: 'manager_approval_required', message: 'Submit a remote-work request for manager approval.' },
        search: 'remote OR telework OR "work from home"',
    },
];

for (const s of seeds) {
    const clause = await findClause(s.search);
    await sql`
        INSERT INTO decision_rule (name, description, condition, outcome, clause_id)
        VALUES (${s.name}, ${s.description ?? null}, ${JSON.stringify(s.condition)}::jsonb,
                ${JSON.stringify(s.outcome)}::jsonb, ${clause?.id ?? null})
        ON CONFLICT (name) DO UPDATE SET description = EXCLUDED.description, condition = EXCLUDED.condition,
            outcome = EXCLUDED.outcome, clause_id = coalesce(EXCLUDED.clause_id, decision_rule.clause_id)`;
    console.log(`seeded ${s.name.padEnd(24)} -> ${clause ? `${clause.title} #${clause.eid}` : '(no linked clause)'}`);
}

const all = (await sql`SELECT name, condition, outcome, enabled, clause_id AS "clauseId" FROM decision_rule`) as DecisionRule[];
const facts = { jurisdiction: 'US-CA', workLocation: 'US-CA', hoursWorked: 9.5, tenureYears: 3, remoteDaysPerWeek: 3 };
console.log('sample evaluate', facts, '->', evaluateRules(all, facts).map((f) => f.decision));
