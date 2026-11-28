/**
 * HR/legal lint (R2): deterministic checks for HR policies. Advisory findings shown in the
 * pre-check and the reviewer panel; they never block on their own (Legal review does).
 */
export interface LintClause { eid?: string | null; heading?: string | null; text: string }
export interface LintFinding { code: 'nlra_overbreadth' | 'promissory' | 'missing_at_will' | 'missing_eeo' | 'missing_anti_retaliation'; severity: 'warning' | 'error'; message: string; eid?: string | null; excerpt?: string }

const NLRA: RegExp[] = [
    /\b(must not|may not|cannot|are not (allowed|permitted) to|prohibited from)\b[^.]{0,60}\b(discuss|share|disclose|talk about)\b[^.]{0,40}\b(wages?|salar(y|ies)|pay|compensation|bonus(es)?|terms (and|&) conditions of employment|working conditions)/i,
    /\b(wages?|salar(y|ies)|compensation|pay)\b[^.]{0,40}\b(is|are) (strictly )?confidential/i,
    /\b(disparag\w*|negative|derogatory|critical)\b[^.]{0,40}\b(comments?|remarks?|posts?|statements?)\b[^.]{0,40}\b(about|regarding|of)\b[^.]{0,20}\b(the company|management|supervisors?|co-?workers|colleagues|employer)/i,
    /\b(must not|may not|never)\b[^.]{0,30}\b(speak|talk)\b[^.]{0,20}\bto (the )?(media|press|reporters|journalists)/i,
    /\b(must not|may not|prohibited from)\b[^.]{0,40}\b(record(ing)?|photograph\w*)\b[^.]{0,30}\b(workplace|premises|meetings?)/i,
];
const PROMISSORY: RegExp[] = [
    /\b(guarantee[sd]?|guaranteed)\b[^.]{0,40}\b(employment|job|position|raise|promotion|bonus)/i,
    /\b(permanent employment|lifetime employment|job security)\b/i,
    /\bwill (never|not) be (terminated|fired|dismissed|laid off)\b/i,
    /\b(only|solely) (be )?(terminated|dismissed|fired) for (just|good) cause\b/i,
    /\bwe promise\b/i,
    /\byou will not get in trouble\b/i,
];
const AT_WILL = /\bat[- ]will\b/i;
const NOT_CONTRACT = /\b(not|does not (create|constitute)|is not intended to (create|be))\b[^.]{0,30}\b(an? )?(employment )?contract\b/i;
const EEO = /\b(equal (employment )?opportunit\w*|EEO\b|non-?discriminat\w*|does not discriminate|prohibits discrimination)/i;
const ANTI_RETALIATION = /\b(retaliat\w*)\b/i;

const excerpt = (text: string, re: RegExp) => {
    const m = re.exec(text);
    if (!m) return undefined;
    const s = Math.max(0, m.index - 30);
    return `${s > 0 ? '…' : ''}${text.slice(s, m.index + m[0].length + 30)}${m.index + m[0].length + 30 < text.length ? '…' : ''}`;
};

/** Document-level + clause-level HR lint. `atWillJurisdiction`=false (e.g. non-US/Montana) skips the at-will check. */
export function hrLint(clauses: LintClause[], opts: { atWillJurisdiction?: boolean } = {}): LintFinding[] {
    const out: LintFinding[] = [];
    for (const c of clauses) {
        const t = `${c.heading ?? ''} ${c.text ?? ''}`;
        for (const re of NLRA) if (re.test(t)) {
            out.push({ code: 'nlra_overbreadth', severity: 'warning', eid: c.eid ?? null, excerpt: excerpt(t, re),
                message: 'Possible NLRA Section 7 overbreadth: rules restricting discussion of pay/working conditions, criticism of the employer, media contact or workplace recording can be unlawful for non-supervisory employees. Narrow the rule or add a Section 7 savings clause.' });
            break;
        }
        for (const re of PROMISSORY) if (re.test(t)) {
            out.push({ code: 'promissory', severity: 'warning', eid: c.eid ?? null, excerpt: excerpt(t, re),
                message: 'Promissory language may create an implied contract (guarantees of employment, outcomes or "just cause" only). Rephrase as intent ("we aim to…") or remove.' });
            break;
        }
    }
    const all = clauses.map((c) => `${c.heading ?? ''} ${c.text ?? ''}`).join('\n');
    if (opts.atWillJurisdiction !== false && !(AT_WILL.test(all) && NOT_CONTRACT.test(all)))
        out.push({ code: 'missing_at_will', severity: 'warning', message: 'Missing at-will / "not a contract" disclaimer. US handbooks normally state that employment is at-will and that the policy does not create a contract (adjust for Montana and non-US jurisdictions).' });
    if (!EEO.test(all))
        out.push({ code: 'missing_eeo', severity: 'warning', message: 'Missing equal employment opportunity (EEO) / non-discrimination statement.' });
    if (!ANTI_RETALIATION.test(all))
        out.push({ code: 'missing_anti_retaliation', severity: 'warning', message: 'Missing anti-retaliation statement (protects people who report concerns or take part in investigations in good faith).' });
    return out;
}

/** Does this document count as an HR policy? (compliance area 'hr' or HR-ish department). */
export const isHrPolicy = (d: { areas?: string[] | null; department?: string | null }) =>
    (d.areas ?? []).includes('hr') || /^(hr|human resources|people( ops| operations)?|people & culture)$/i.test(String(d.department ?? '').trim());

/** At-will lint only makes sense for US documents (Montana excluded); unknown jurisdiction => check. */
export const atWillApplies = (jurisdictions: string[] = []) =>
    !jurisdictions.length || jurisdictions.some((j) => /^us(-|$)/i.test(j) && !/^us-mt$/i.test(j));
