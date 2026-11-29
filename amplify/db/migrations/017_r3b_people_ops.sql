-- R3b "people & ops" (additive). Every new table carries tenant_id; queries filter by tenant.

-- ---------- manager hierarchy + language preference ----------
ALTER TABLE employee_profile ADD COLUMN IF NOT EXISTS manager_id         text;   -- Cognito sub of the direct manager (HR admin / sync only)
ALTER TABLE employee_profile ADD COLUMN IF NOT EXISTS preferred_language text NOT NULL DEFAULT 'en';
DO $$ BEGIN
    ALTER TABLE employee_profile ADD CONSTRAINT employee_profile_lang_chk CHECK (preferred_language IN ('en', 'es'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS employee_profile_manager_idx ON employee_profile (tenant_id, manager_id) WHERE manager_id IS NOT NULL;

-- ---------- clause audience tags (e.g. 'manager' guidance), keyed on persistent clause identity ----------
CREATE TABLE IF NOT EXISTS clause_audience_tag (
    tenant_id  text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    clause_id  uuid NOT NULL REFERENCES clause(id) ON DELETE CASCADE,
    audience   text NOT NULL CHECK (audience IN ('manager')),
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, clause_id, audience)
);

-- ---------- policy translations ----------
CREATE TABLE IF NOT EXISTS policy_version_translation (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    version_id    uuid NOT NULL REFERENCES policy_version(id) ON DELETE RESTRICT,
    lang          text NOT NULL CHECK (lang IN ('es')),
    markdown      text NOT NULL,
    source_hash   text,                                   -- hash of the English markdown it was made from
    translated_by text NOT NULL CHECK (translated_by IN ('ai', 'human')),
    status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved')),
    model_id      text,
    created_by    text NOT NULL,
    updated_by    text,
    reviewed_by   text,
    reviewed_at   timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, version_id, lang)
);

-- ---------- per-user chat rate limiting (fixed windows) ----------
CREATE TABLE IF NOT EXISTS chat_rate_counter (
    tenant_id  text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    user_id    text NOT NULL,
    bucket     text NOT NULL,                             -- 'w:<window start epoch>' | 'd:<YYYY-MM-DD>'
    count      int  NOT NULL DEFAULT 0,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, user_id, bucket)
);
CREATE INDEX IF NOT EXISTS chat_rate_counter_exp_idx ON chat_rate_counter (expires_at);

-- ---------- LLM token usage (cost reporting) ----------
CREATE TABLE IF NOT EXISTS llm_usage (
    id            bigserial PRIMARY KEY,
    tenant_id     text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    user_id       text,
    fn            text NOT NULL,                          -- chat | api | sync | scorecard
    action        text,                                   -- api action / chat step
    model_id      text NOT NULL,
    input_tokens  int  NOT NULL DEFAULT 0,
    output_tokens int  NOT NULL DEFAULT 0,
    latency_ms    int,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS llm_usage_tenant_idx ON llm_usage (tenant_id, created_at DESC);

-- ---------- templates: PolicyPal original licence ----------
ALTER TABLE policy_template DROP CONSTRAINT IF EXISTS policy_template_license_check;
ALTER TABLE policy_template ADD CONSTRAINT policy_template_license_check
    CHECK (license IN ('CC-BY-SA-4.0', 'Apache-2.0', 'PolicyPal-original'));

-- ---------- settings ----------
INSERT INTO review_setting (tenant_id, key, value)
SELECT t.id, s.key, s.value::jsonb FROM tenant t CROSS JOIN (VALUES
    ('chat_rate_window_minutes', '10'),
    ('chat_rate_window_max', '30'),
    ('chat_rate_daily_max', '300')
) AS s(key, value)
ON CONFLICT (tenant_id, key) DO NOTHING;
