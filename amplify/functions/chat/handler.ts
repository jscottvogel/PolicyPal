import type { Schema } from '../../data/resource';
import { getSql } from '../common/db';
import { complete, modelId } from '../common/llm';
import { retrieve, today, type RetrievedClause } from '../common/retrieval';
import { verifyAnswer, type Verification } from '../common/verifier';
import { createTicket, ensureProfile, type EscalationReason } from '../common/escalation';
import { groupsFromIdentity } from '../api/types';

/**
 * Chat pipeline (PLATFORM_CONTRACT §Chat):
 * profile -> hybrid retrieval over clauses_as_of(asOf) with Cedar ABAC + 1-hop expansion
 * -> Bedrock answer with [n] citations -> NLI verification -> escalation -> qa_audit_log.
 * `forceRefresh` is accepted for backwards compatibility and ignored (no S3 index anymore).
 */

export const CONFIDENCE_THRESHOLD = 0.6;

const FALLBACK_NO_CONTEXT = "I couldn't find a policy clause that applies to your question. I've forwarded it to HR, who will follow up with you.";
const FALLBACK_LOW_CONFIDENCE = "I'm not confident enough in the policy text to answer this reliably, so I've escalated your question to HR. They will follow up with you.";

const SYSTEM_PROMPT = (context: string, asOf: string) => `You are PolicyPal, a helpful assistant for company policies.
Answer the user's question using ONLY the provided policy clauses (in force on ${asOf}).

CITATION RULES:
- You MUST use square bracket citations like [1], [2] at the end of every sentence that uses information from a clause.
- Do NOT use source names like "According to the Vacation Policy" or "Source 1 says". Just state the fact and append the marker [1].
- If the answer isn't in the clauses, say "I couldn't find that information in the policies" and suggest checking with HR.
- If multiple clauses support a point, use [1][2].
- Clauses marked "(related via ...)" are linked exceptions/references; mention them when they change the answer.

Example Response:
Employees are entitled to 20 days of PTO per year [1]. This must be requested 2 weeks in advance [2].

Clauses:
${context}
`;

export function formatContext(clauses: RetrievedClause[]): string {
    return clauses.map((c, i) => {
        const label = [c.docTitle, c.versionLabel && `v${c.versionLabel}`, c.num, c.heading].filter(Boolean).join(' — ');
        const via = c.viaEdge ? ` (related via ${c.viaEdge})` : '';
        return `[${i + 1}] ${label}${via}:\n${c.text}`;
    }).join('\n\n---\n\n');
}

export interface ChatCitation {
    text: string; path: string; clauseId: string; clauseVersionId: string; eid: string; num: string | null;
    heading: string | null; docTitle: string; versionLabel: string; effectiveFrom: string | null; score: number; viaEdge: string | null;
}

export const toCitation = (c: RetrievedClause): ChatCitation => ({
    text: c.text.length > 300 ? `${c.text.slice(0, 300)}...` : c.text,
    path: c.docTitle,
    clauseId: c.clauseId,
    clauseVersionId: c.clauseVersionId,
    eid: c.eid,
    num: c.num,
    heading: c.heading,
    docTitle: c.docTitle,
    versionLabel: c.versionLabel,
    effectiveFrom: c.effectiveFrom,
    score: Math.round(c.score * 10000) / 10000,
    viaEdge: c.viaEdge,
});

/** Keep only referenced citations and renumber markers 1..n in order of first index. */
export function remapCitations<T>(answer: string, sources: T[]): { answer: string; citations: T[]; map: Record<number, number> } {
    const markers = Array.from(answer.matchAll(/\[(\d+)\]/g)).map((m) => parseInt(m[1], 10));
    const used = Array.from(new Set(markers)).filter((n) => sources[n - 1] !== undefined).sort((a, b) => a - b);
    const map: Record<number, number> = {};
    const citations: T[] = [];
    used.forEach((oldIdx, i) => { map[oldIdx] = i + 1; citations.push(sources[oldIdx - 1]); });
    const out = answer.replace(/\[(\d+)\]/g, (m, p1) => (map[+p1] ? `[${map[+p1]}]` : m));
    return { answer: out, citations, map };
}

export function escalationReason(clauses: number, v: Verification | null): EscalationReason | null {
    if (!clauses) return 'no_context';
    if (!v) return 'low_confidence';
    if (v.contradiction) return 'contradiction';
    if (v.confidence < CONFIDENCE_THRESHOLD) return 'low_confidence';
    return null;
}

async function writeAudit(e: {
    question: string; answer: string; citations: unknown[]; userId: string | null; asOf: string;
    clauseVersionIds: string[]; verification: unknown; confidence: number | null; escalated: boolean;
}): Promise<string | null> {
    try {
        const rows = await getSql()`
            INSERT INTO qa_audit_log (question, answer, citations, model_id, user_id, as_of,
                                      clause_version_ids, verification, confidence, escalated)
            VALUES (${e.question}, ${e.answer}, ${JSON.stringify(e.citations)}::jsonb, ${modelId()}, ${e.userId},
                    ${e.asOf}::date, ${e.clauseVersionIds}::uuid[], ${JSON.stringify(e.verification ?? null)}::jsonb,
                    ${e.confidence}, ${e.escalated})
            RETURNING id`;
        return rows[0].id as string;
    } catch (err) {
        console.error('Failed to write qa_audit_log:', err);
        return null;
    }
}

export const handler: Schema['chat']['functionHandler'] = async (event) => {
    const { message, asOf: asOfArg } = event.arguments;
    const asOf = asOfArg && /^\d{4}-\d{2}-\d{2}$/.test(asOfArg) ? asOfArg : today();
    if (!message) {
        return { answer: event.arguments.forceRefresh ? 'Nothing to refresh: policies are served live from the database.' : 'Please provide a message.', citations: [], asOf };
    }

    const identity: any = (event as any).identity ?? {};
    const userId: string | null = identity.sub ?? identity.username ?? null;
    const groups: string[] = groupsFromIdentity(identity);
    const email: string | null = identity.claims?.email ?? null;

    try {
        // 1. Subject attributes for ABAC.
        let profile: any = { userId: userId ?? 'anonymous', role: 'Employee' };
        if (userId) {
            try { profile = await ensureProfile({ userId, email, groups }); } catch (e) {
                console.error('Profile load failed; using minimal profile', e);
            }
        }

        // 2. Retrieval (Cedar-filtered, point-in-time).
        const clauses = await retrieve({ query: message, asOf, profile });
        console.log(`Retrieved ${clauses.length} clauses`, clauses.map((c) => `${c.docTitle}#${c.eid}:${c.score.toFixed(4)}${c.viaEdge ? `<${c.viaEdge}` : ''}`));

        let draft = '';
        let verification: Verification | null = null;
        if (clauses.length) {
            // 3. Generate with [n] citations.
            draft = await complete(SYSTEM_PROMPT(formatContext(clauses), asOf), message, 1000, 0) || 'No response generated.';
            // 4. Verify against the same numbered clauses (indices = context order).
            verification = await verifyAnswer(draft, clauses);
        }

        // 5. Citation remapping on the verified (filtered) answer; remap claim clause indices too.
        const sources = clauses.map(toCitation);
        const base = verification?.answer ?? draft;
        const { answer: remapped, citations, map } = remapCitations(base, sources);
        const verificationOut = verification && {
            ...verification,
            answer: undefined,
            claims: verification.claims.map((c) => ({ ...c, clauseIds: c.clauseIds.map((i) => map[i]).filter(Boolean) })),
        };

        const reason = escalationReason(clauses.length, verification);
        const escalated = reason !== null;
        const confidence = verification?.confidence ?? 0;
        const answer = !escalated ? remapped
            : reason === 'no_context' ? FALLBACK_NO_CONTEXT
            : FALLBACK_LOW_CONFIDENCE;

        // 6. Audit (stores the draft for escalated answers so HR sees what the model would have said).
        const qaId = await writeAudit({
            question: message, answer: escalated ? `${answer}\n\n[draft]\n${remapped}` : answer,
            citations, userId, asOf, clauseVersionIds: clauses.map((c) => c.clauseVersionId),
            verification: verificationOut, confidence, escalated,
        });

        // 7. Escalate.
        let ticketId: string | null = null;
        if (escalated) {
            try {
                ticketId = await createTicket({ question: message, reason: reason!, userId, qaId, draftAnswer: remapped || null, confidence });
            } catch (e) { console.error('Failed to create escalation ticket', e); }
        }

        return {
            answer,
            citations: escalated && reason === 'no_context' ? [] : citations,
            confidence,
            escalated,
            ticketId,
            qaId,
            asOf,
            verification: JSON.stringify(verificationOut ?? null),
        };
    } catch (error) {
        console.error('Error in Chat Function:', error);
        return { answer: 'I encountered an error processing your request. Please try again later.', citations: [], asOf, escalated: false };
    }
};
