/**
 * Sensitive-topic routing for chat (R2). Keyword/regex first (deterministic, cheap), then an LLM
 * check for questions without a keyword hit. Any classifier failure fails TOWARD escalation.
 */
export type SensitiveCategory =
    | 'harassment' | 'discrimination' | 'retaliation' | 'safety_violence'
    | 'leave_medical' | 'whistleblower_ethics' | 'pay_dispute' | 'unclassified';
export type Priority = 'low' | 'normal' | 'high' | 'urgent';

export interface CategoryDef { label: string; priority: Priority; slaHours: number; patterns: RegExp[]; /** also show the normal policy answer */ answer: boolean }

export const CATEGORIES: Record<Exclude<SensitiveCategory, 'unclassified'>, CategoryDef> = {
    safety_violence: {
        label: 'Safety or violence', priority: 'urgent', slaHours: 4, answer: false,
        patterns: [/\b(threaten(ed|ing|s)?|violen(t|ce)|assault(ed)?|weapon|gun|knife|hurt (me|myself|someone)|kill|suicid\w*|self[- ]harm|unsafe|stalk(ing|ed)?)\b/i],
    },
    harassment: {
        label: 'Harassment', priority: 'high', slaHours: 24, answer: false,
        patterns: [/\b(harass(ed|ment|ing)?|bull(y|ied|ying)|sexual (comment|advance|joke)s?|inappropriate(ly)? touch|unwanted (touch|advance|contact)|hostile work)/i],
    },
    discrimination: {
        label: 'Discrimination', priority: 'high', slaHours: 24, answer: false,
        patterns: [/\b(discriminat\w*|racis[mt]|sexis[mt]|because of my (race|gender|age|religion|disability|pregnancy|sexual orientation|national origin)|treated (differently|unfairly) because)/i],
    },
    retaliation: {
        label: 'Retaliation', priority: 'high', slaHours: 24, answer: false,
        patterns: [/\b(retaliat\w*|punish(ed)? (me )?for (reporting|complaining)|fired (me )?(for|after) (reporting|complaining))/i],
    },
    whistleblower_ethics: {
        label: 'Whistleblowing / ethics', priority: 'high', slaHours: 24, answer: false,
        patterns: [/\b(whistle ?blow\w*|(commit|report)\w* fraud|fraudulent|brib(e|ery)|kickback|embezzl\w*|corruption|cook(ing)? the books|ethics (violation|concern|complaint)|illegal (activity|practice))/i],
    },
    leave_medical: {
        label: 'Leave, accommodation or medical', priority: 'normal', slaHours: 72, answer: true,
        patterns: [/\b(medical leave|fmla|disabilit(y|ies)|accommodat\w*|pregnan\w*|maternity|paternity|parental leave|sick leave|diagnos\w*|surgery|mental health|chronic (illness|condition))/i],
    },
    pay_dispute: {
        label: 'Pay dispute', priority: 'normal', slaHours: 72, answer: true,
        patterns: [/\b(unpaid (wages|overtime)|not (been )?paid|underpaid|missing (pay|paycheck|wages)|wage theft|paycheck (is )?(wrong|short)|pay (dispute|discrepancy)|owed (wages|overtime)|missing (my )?overtime|(paycheck|pay ?stub|wages?) (is |are )?missing|didn'?t (get|receive) (paid|my (pay|overtime)))/i],
    },
};

const UNCLASSIFIED: CategoryDef = { label: 'Needs HR review', priority: 'normal', slaHours: 72, answer: true, patterns: [] };
export const categoryDef = (c: SensitiveCategory | string | null | undefined): CategoryDef =>
    (c && (CATEGORIES as any)[c]) || UNCLASSIFIED;

/** Default SLA for ordinary (non-sensitive) escalations. */
export const DEFAULT_SLA_HOURS = 120;

export interface Classification { sensitive: boolean; category: SensitiveCategory | null; priority: Priority; slaHours: number; source: 'keyword' | 'llm' | 'fallback' | 'none' }

const NONE: Classification = { sensitive: false, category: null, priority: 'normal', slaHours: DEFAULT_SLA_HOURS, source: 'none' };
const hit = (category: SensitiveCategory, source: Classification['source']): Classification => {
    const d = categoryDef(category);
    return { sensitive: true, category, priority: d.priority, slaHours: d.slaHours, source };
};

/** Pure keyword pass. Highest-priority category wins (order of CATEGORIES). */
export function classifyKeywords(text: string): Classification {
    for (const [key, def] of Object.entries(CATEGORIES)) {
        if (def.patterns.some((re) => re.test(text))) return hit(key as SensitiveCategory, 'keyword');
    }
    return NONE;
}

const LLM_SYSTEM = `You triage employee questions sent to an HR policy assistant.
Decide whether the question discloses or asks about a SENSITIVE matter that a human HR professional must handle:
harassment, discrimination, retaliation, safety_violence, leave_medical (leave/accommodation/medical), whistleblower_ethics, pay_dispute.
Generic policy lookups (e.g. "how many vacation days do I get") are NOT sensitive.
Reply with JSON only: {"sensitive": true|false, "category": one of the keys above or null}`;

export type JsonLlm = <T>(system: string, user: string, maxTokens?: number) => Promise<T>;

/**
 * Keyword pass, then (optionally) LLM. LLM errors / malformed output => escalate as 'unclassified'.
 */
export async function classifySensitive(text: string, opts: { llm?: JsonLlm | null } = {}): Promise<Classification> {
    const k = classifyKeywords(text);
    if (k.sensitive || !opts.llm) return k;
    try {
        const r = await opts.llm<{ sensitive?: unknown; category?: unknown }>(LLM_SYSTEM, text.slice(0, 4000), 100);
        if (typeof r?.sensitive !== 'boolean') return hit('unclassified', 'fallback');
        if (!r.sensitive) return NONE;
        const cat = typeof r.category === 'string' && r.category in CATEGORIES ? (r.category as SensitiveCategory) : 'unclassified';
        return hit(cat, 'llm');
    } catch (e) {
        console.warn('[sensitive] LLM classifier failed; escalating', (e as Error)?.message ?? e);
        return hit('unclassified', 'fallback');
    }
}

export const slaDueAt = (hours: number, now = new Date()) => new Date(now.getTime() + hours * 3600_000);

export function empatheticMessage(c: Classification, contacts: { hrContact?: string | null; ethicsHotline?: string | null }, ticketRef?: string | null) {
    const d = categoryDef(c.category);
    const lines = [
        c.category === 'safety_violence'
            ? "I'm sorry you're dealing with this. If you or anyone else is in immediate danger, call your local emergency number now."
            : "Thank you for raising this — I'm sorry you're dealing with it. This is something a person on our HR team should handle directly, not an automated assistant.",
        `I've opened a confidential ${d.label.toLowerCase()} ticket${ticketRef ? ` (ref ${ticketRef})` : ''} and HR will contact you${d.slaHours <= 24 ? ` within ${d.slaHours} hours` : ' soon'}. You can follow it under "My tickets".`,
    ];
    if (contacts.hrContact) lines.push(`HR contact: ${contacts.hrContact}`);
    if (contacts.ethicsHotline && ['harassment', 'discrimination', 'retaliation', 'whistleblower_ethics', 'safety_violence', 'unclassified'].includes(c.category ?? ''))
        lines.push(`Prefer to stay anonymous? ${contacts.ethicsHotline}`);
    lines.push('Raising a concern in good faith is protected: the company does not tolerate retaliation.');
    return lines.join('\n\n');
}
