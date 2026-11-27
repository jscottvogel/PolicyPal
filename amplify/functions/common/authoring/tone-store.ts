/**
 * DB side of tone governance: active profile, running/storing tone checks, refresh reviews and the
 * nightly sweep (called from the scorecard-snapshot function).
 */
import { assessTone, reevaluate, reevaluationReasons, type JsonLlm, type ToneClause, type ToneProfile, type ToneResult, type ToneSample } from './tone';
import { loadSetting, openRefreshReview } from '../lifecycle/review-routing';
import { contentHash } from '../lifecycle/workflow';
import { completeJson } from '../llm';

type Sql = any;

export async function toneSettings(sql: Sql) {
    const [threshold, overdueDays, cap] = await Promise.all([
        loadSetting(sql, 'tone_threshold', 70), loadSetting(sql, 'review_overdue_days', 365), loadSetting(sql, 'tone_sweep_cap', 20),
    ]);
    return { threshold: Number(threshold) || 70, overdueDays: Number(overdueDays) || 365, cap: Math.max(0, Number(cap) || 0) };
}

export async function loadProfile(sql: Sql, id?: string | null): Promise<{ profile: ToneProfile; samples: ToneSample[] } | null> {
    const rows = id
        ? await sql`SELECT id, version, name, dos, donts, reading_level, voice, strictness FROM tone_profile WHERE id = ${id}`
        : await sql`SELECT id, version, name, dos, donts, reading_level, voice, strictness FROM tone_profile WHERE active LIMIT 1`;
    if (!rows.length) return null;
    const profile = { ...rows[0], reading_level: Number(rows[0].reading_level) } as ToneProfile;
    const samples = await sql`SELECT title, body FROM tone_sample WHERE profile_id = ${profile.id} ORDER BY sort, created_at`;
    return { profile, samples };
}

export async function loadVersionClauses(sql: Sql, versionId: string): Promise<ToneClause[]> {
    const rows = await sql`SELECT cv.clause_id, coalesce(cv.eid, c.eid) AS eid, cv.heading, cv.text
                           FROM clause_version cv JOIN clause c ON c.id = cv.clause_id
                           WHERE cv.policy_version_id = ${versionId} AND cv.node_type <> 'list' AND coalesce(cv.text, '') <> ''
                           ORDER BY cv.ordinal`;
    return rows.map((r: any) => ({ clauseId: r.clause_id, eid: r.eid, heading: r.heading, text: r.text }));
}

export async function latestAssessment(sql: Sql, versionId: string) {
    const rows = await sql`SELECT a.id, a.version_id AS "versionId", a.profile_id AS "profileId", a.score, a.readability, a.result, a.trigger,
                                  a.content_hash AS "contentHash", a.created_by AS "createdBy", a.created_at AS "createdAt",
                                  p.version AS "profileVersion", p.name AS "profileName", p.active AS "profileActive"
                           FROM tone_assessment a LEFT JOIN tone_profile p ON p.id = a.profile_id
                           WHERE a.version_id = ${versionId} ORDER BY a.created_at DESC LIMIT 1`;
    const a = rows[0];
    if (!a) return null;
    const stale = a.contentHash ? a.contentHash !== (await contentHash(sql, versionId)) : false;
    return { ...a, stale };
}

/** Assess a version against the active profile, store the result and stamp policy_version.tone_profile_version_id. */
export async function runToneCheck(
    sql: Sql, versionId: string, o: { trigger?: string; actor?: string; llm?: JsonLlm } = {},
): Promise<ToneResult & { id: string }> {
    const prof = await loadProfile(sql);
    if (!prof) throw new Error('No active tone profile');
    const { threshold } = await toneSettings(sql);
    const clauses = await loadVersionClauses(sql, versionId);
    const r = await assessTone({ ...prof, clauses, threshold }, o.llm ?? completeJson);
    const id = await storeAssessment(sql, versionId, r, o.trigger ?? 'manual', o.actor ?? null);
    return { ...r, id };
}

async function storeAssessment(sql: Sql, versionId: string, r: ToneResult, trigger: string, actor: string | null) {
    const hash = await contentHash(sql, versionId);
    const [row] = await sql`INSERT INTO tone_assessment (version_id, profile_id, score, readability, result, content_hash, trigger, created_by)
                            VALUES (${versionId}, ${r.profileId}, ${r.score}, ${r.readability.grade}, ${JSON.stringify(r)}::jsonb, ${hash}, ${trigger}, ${actor})
                            RETURNING id`;
    await sql`UPDATE policy_version SET tone_profile_version_id = ${r.profileId} WHERE id = ${versionId}`;
    return row.id as string;
}

const refreshAttachments = (r: ToneResult, assessmentId: string) => ({
    toneAssessmentId: assessmentId, score: r.score, threshold: r.threshold, profileVersion: r.profileVersion, summary: r.summary,
    suggestions: r.flagged.filter((c) => c.suggestion || c.issues.length).slice(0, 30)
        .map((c) => ({ clauseId: c.clauseId, eid: c.eid, score: c.score, issues: c.issues, suggestion: c.suggestion })),
});

/** Re-evaluate one (published) version; opens a refresh review if below threshold. */
export async function reevaluateVersion(sql: Sql, versionId: string, o: { trigger: string; llm?: JsonLlm; actor?: string }) {
    const prof = await loadProfile(sql);
    if (!prof) throw new Error('No active tone profile');
    const { threshold } = await toneSettings(sql);
    return reevaluate({
        assess: async () => assessTone({ ...prof, clauses: await loadVersionClauses(sql, versionId), threshold }, o.llm ?? completeJson),
        store: (r) => storeAssessment(sql, versionId, r, o.trigger, o.actor ?? 'system'),
        hasOpenRefresh: async () => (await sql`SELECT 1 FROM review_request WHERE version_id = ${versionId} AND status = 'open' AND kind = 'refresh' LIMIT 1`).length > 0,
        openRefresh: async (r, id) => (await openRefreshReview(sql, versionId, refreshAttachments(r, id), o.actor ?? 'system')).id,
    });
}

/**
 * Nightly sweep: current published versions that are overdue for review or were checked against an older
 * profile (and have not been assessed against the active profile within the overdue window). Capped.
 */
export async function toneSweep(sql: Sql, o: { llm?: JsonLlm; cap?: number; now?: Date } = {}) {
    const active = (await sql`SELECT id FROM tone_profile WHERE active LIMIT 1`)[0]?.id ?? null;
    if (!active) return { checked: 0, refreshes: 0, skipped: 'no active profile' };
    const s = await toneSettings(sql);
    const cap = o.cap ?? s.cap;
    if (!cap) return { checked: 0, refreshes: 0, skipped: 'cap is 0' };
    const rows = await sql`
        WITH rev AS (
            SELECT pv.document_id, max(e.created_at) AS at FROM version_event e JOIN policy_version pv ON pv.id = e.policy_version_id
            WHERE e.event IN ('approved', 'published', 'reviewed') GROUP BY pv.document_id)
        SELECT pv.id, pv.tone_profile_version_id AS checked, greatest(rev.at, pv.approved_at, pv.effective_from::timestamptz) AS last_review,
               (SELECT max(a.created_at) FROM tone_assessment a WHERE a.version_id = pv.id AND a.profile_id = ${active}) AS last_assessed
        FROM policy_version pv LEFT JOIN rev ON rev.document_id = pv.document_id
        WHERE pv.status = 'published' AND (pv.effective_to IS NULL OR pv.effective_to > current_date)
          AND NOT EXISTS (SELECT 1 FROM review_request r WHERE r.version_id = pv.id AND r.status = 'open' AND r.kind = 'refresh')
        ORDER BY last_review NULLS FIRST
        LIMIT 500`;
    const due = rows
        .map((r: any) => ({ id: r.id as string, reasons: reevaluationReasons({ activeProfileId: active, checkedProfileId: r.checked, lastReviewAt: r.last_review, lastAssessedAt: r.last_assessed, overdueDays: s.overdueDays, now: o.now }) }))
        .filter((r: any) => r.reasons.length)
        .slice(0, cap);
    let refreshes = 0, failed = 0;
    for (const d of due) {
        try {
            const out = await reevaluateVersion(sql, d.id, { trigger: d.reasons.includes('profile_changed') ? 'profile_change' : 'nightly', llm: o.llm });
            if (out.refreshRequestId) refreshes++;
        } catch (e) { failed++; console.error('tone sweep failed for', d.id, e); }
    }
    return { checked: due.length - failed, refreshes, failed, candidates: rows.length };
}
