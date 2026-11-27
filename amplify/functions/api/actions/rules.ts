import { getSql } from '../../common/db';
import { requireAdmin, type ActionHandler } from '../types';
import { evaluateRules, validateCondition, type DecisionRule } from '../../common/lifecycle/rules-engine';

const loadRules = async (enabledOnly: boolean): Promise<DecisionRule[]> => {
    const sql = getSql();
    const rows = await sql`
        SELECT r.id, r.name, r.description, r.condition, r.outcome, r.enabled, r.created_at AS "createdAt",
               r.clause_id AS "clauseId", c.eid, d.title AS "documentTitle", d.id AS "documentId"
        FROM decision_rule r
        LEFT JOIN clause c ON c.id = r.clause_id
        LEFT JOIN policy_document d ON d.id = c.document_id
        WHERE (${!enabledOnly} OR r.enabled)
        ORDER BY r.name`;
    return rows as DecisionRule[];
};

export const actions: Record<string, ActionHandler> = {
    'rules.list': async () => loadRules(false),

    'rules.upsert': async (p, ctx) => {
        requireAdmin(ctx);
        if (!p?.name) throw new Error('name required');
        validateCondition(p.condition);
        if (!p.outcome?.decision) throw new Error('outcome.decision required');
        const sql = getSql();
        const rows = p.id
            ? await sql`UPDATE decision_rule SET name = ${p.name}, description = ${p.description ?? null},
                    condition = ${JSON.stringify(p.condition)}::jsonb, outcome = ${JSON.stringify(p.outcome)}::jsonb,
                    enabled = ${p.enabled ?? true}, clause_id = ${p.clauseId ?? null}
                WHERE id = ${p.id} RETURNING id`
            : await sql`INSERT INTO decision_rule (name, description, condition, outcome, enabled, clause_id)
                VALUES (${p.name}, ${p.description ?? null}, ${JSON.stringify(p.condition)}::jsonb,
                        ${JSON.stringify(p.outcome)}::jsonb, ${p.enabled ?? true}, ${p.clauseId ?? null})
                ON CONFLICT (name) DO UPDATE SET description = EXCLUDED.description, condition = EXCLUDED.condition,
                    outcome = EXCLUDED.outcome, enabled = EXCLUDED.enabled, clause_id = EXCLUDED.clause_id
                RETURNING id`;
        if (!rows.length) throw new Error('Rule not found');
        return { id: rows[0].id };
    },

    'rules.delete': async (p, ctx) => {
        requireAdmin(ctx);
        await getSql()`DELETE FROM decision_rule WHERE id = ${p.id}`;
        return {};
    },

    'rules.evaluate': async (p) => evaluateRules(await loadRules(true), p?.facts ?? {}),
};
