/** Deterministic decision rules (JSONLogic) linked to policy clauses. */
import jsonLogic from 'json-logic-js';

export interface DecisionRule {
    id?: string;
    name: string;
    description?: string | null;
    condition: any;
    outcome: { decision: string; message?: string };
    enabled?: boolean;
    clauseId?: string | null;
    eid?: string | null;
    documentTitle?: string | null;
    documentId?: string | null;
}

export interface FiredRule {
    rule: string;
    ruleId?: string;
    decision: string;
    message: string;
    clauseId: string | null;
    eid: string | null;
    documentTitle: string | null;
    documentId: string | null;
}

export function evaluateRules(rules: DecisionRule[], facts: Record<string, unknown>): FiredRule[] {
    const fired: FiredRule[] = [];
    for (const r of rules) {
        if (r.enabled === false) continue;
        let ok = false;
        try { ok = !!jsonLogic.apply(r.condition, facts); } catch { ok = false; }
        if (!ok) continue;
        fired.push({
            rule: r.name, ruleId: r.id, decision: r.outcome?.decision ?? 'match',
            message: String(r.outcome?.message ?? ''), clauseId: r.clauseId ?? null, eid: r.eid ?? null,
            documentTitle: r.documentTitle ?? null, documentId: r.documentId ?? null,
        });
    }
    return fired;
}

export function validateCondition(condition: unknown): void {
    if (condition === null || typeof condition !== 'object') throw new Error('condition must be a JSONLogic object');
    try { jsonLogic.apply(condition as any, {}); } catch (e) {
        throw new Error(`Invalid JSONLogic: ${(e as Error).message}`);
    }
}
