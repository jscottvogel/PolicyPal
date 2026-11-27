-- Phase B: AI drafting from controls + tone governance.
-- Additive only (safe on shared prod Neon).

-- Versioned tone profiles. Exactly one may be active.
CREATE TABLE IF NOT EXISTS tone_profile (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    version       int NOT NULL UNIQUE,
    name          text NOT NULL,
    dos           text[] NOT NULL DEFAULT '{}',
    donts         text[] NOT NULL DEFAULT '{}',
    reading_level real NOT NULL DEFAULT 9,               -- Flesch-Kincaid grade target
    voice         text NOT NULL DEFAULT 'we/you',        -- we/you | third person
    strictness    text,                                  -- how obligations are worded
    active        boolean NOT NULL DEFAULT false,
    created_by    text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    activated_at  timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS tone_profile_one_active ON tone_profile ((true)) WHERE active;

-- Style exemplars ("sample passages") for a profile version.
CREATE TABLE IF NOT EXISTS tone_sample (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    profile_id uuid NOT NULL REFERENCES tone_profile(id) ON DELETE CASCADE,
    title      text,
    body       text NOT NULL,
    source     text NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'clause', 'seed')),
    clause_id  uuid REFERENCES clause(id) ON DELETE SET NULL,
    sort       int NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tone_sample_profile_idx ON tone_sample (profile_id, sort);

-- Result of a tone check of one policy version against one profile version.
CREATE TABLE IF NOT EXISTS tone_assessment (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    version_id   uuid NOT NULL REFERENCES policy_version(id) ON DELETE CASCADE,
    profile_id   uuid REFERENCES tone_profile(id) ON DELETE SET NULL,
    score        real NOT NULL,                          -- 0-100 overall tone match
    readability  real,                                   -- Flesch-Kincaid grade of the whole text
    result       jsonb NOT NULL,                         -- per-clause scores, flags, suggested rewrites, modality, jargon
    content_hash text,                                   -- clause content hash at assessment time
    trigger      text NOT NULL DEFAULT 'manual',         -- manual | precheck | nightly | profile_change
    created_by   text,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tone_assessment_version_idx ON tone_assessment (version_id, created_at DESC);

ALTER TABLE policy_version
    ADD COLUMN IF NOT EXISTS origin                  text NOT NULL DEFAULT 'human',   -- human | ai (stays on the record)
    ADD COLUMN IF NOT EXISTS tone_profile_version_id uuid REFERENCES tone_profile(id) ON DELETE SET NULL;

-- Review request kinds: 'change' (normal submission) or 'refresh' (periodic tone re-evaluation of a published version).
ALTER TABLE review_request
    ADD COLUMN IF NOT EXISTS kind        text NOT NULL DEFAULT 'change',
    ADD COLUMN IF NOT EXISTS attachments jsonb;

-- Tone & Style area: never auto-suggested from controls (no domains/frameworks); used by AI-draft and refresh stages.
INSERT INTO compliance_area (key, name, description, scf_domains, frameworks, high_risk, sort) VALUES
 ('tone', 'Tone & Style', 'Voice, readability and house style (AI drafts and tone refresh reviews)', '{}', '{}', false, 8)
ON CONFLICT (key) DO NOTHING;

INSERT INTO review_setting (key, value) VALUES
 ('ai_draft_extra_stages', 'true'),
 ('tone_threshold', '70'),
 ('review_overdue_days', '365'),
 ('tone_sweep_cap', '20')
ON CONFLICT (key) DO NOTHING;

-- Seed: default active tone profile v1 with sample passages.
WITH p AS (
    INSERT INTO tone_profile (version, name, dos, donts, reading_level, voice, strictness, active, created_by, activated_at)
    SELECT 1, 'Professional plain-language',
        ARRAY['Address the reader as "you" and the company as "we"',
              'Use short sentences (under 25 words) and active voice',
              'Use "must" for requirements and "must not" for prohibitions',
              'Explain why a rule exists when it is not obvious',
              'Define acronyms on first use'],
        ARRAY['Do not use "shall", "hereby", "herein" or other legalese',
              'Do not use passive constructions that hide who is responsible',
              'Do not stack several obligations in one sentence',
              'Do not use unexplained jargon or internal code names'],
        9, 'we/you', 'Use "must" / "must not" for mandatory rules, "should" only for recommendations, "may" for permissions.',
        NOT EXISTS (SELECT 1 FROM tone_profile WHERE active), 'system', now()
    WHERE NOT EXISTS (SELECT 1 FROM tone_profile WHERE version = 1)
    RETURNING id
)
INSERT INTO tone_sample (profile_id, title, body, source, sort)
SELECT p.id, s.title, s.body, 'seed', s.sort FROM p, (VALUES
 ('Passwords', 'You must use a unique password of at least 14 characters for every company account. We recommend a passphrase: it is easier to remember and harder to guess. Never share your password, not even with IT. If you think someone knows it, change it straight away and tell the Service Desk.', 1),
 ('Personal data', 'We only collect the personal data we need to do our job. You must not copy customer data to personal devices or unapproved cloud services. If you need to share data with a supplier, check with the Privacy team first so we can put the right contract in place.', 2),
 ('Reporting incidents', 'If you see something that looks wrong, such as a suspicious email or a lost laptop, report it within one hour through the Security portal. You will not get in trouble for reporting a mistake. Fast reporting helps us limit the damage.', 3)
) AS s(title, body, sort);
