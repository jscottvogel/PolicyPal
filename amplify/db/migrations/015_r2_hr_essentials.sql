-- R2 "HR essentials" (additive). Every new table carries tenant_id; queries filter by tenant.

-- ---------- chat privacy notice acceptance ----------
CREATE TABLE IF NOT EXISTS chat_notice_acceptance (
    tenant_id      text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    user_id        text NOT NULL,
    notice_version int  NOT NULL,
    retention_days int,
    accepted_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, user_id, notice_version)
);

-- ---------- escalation tickets: sensitive routing ----------
ALTER TABLE escalation_ticket ADD COLUMN IF NOT EXISTS category   text;
ALTER TABLE escalation_ticket ADD COLUMN IF NOT EXISTS priority   text NOT NULL DEFAULT 'normal';
ALTER TABLE escalation_ticket ADD COLUMN IF NOT EXISTS sla_due_at timestamptz;
ALTER TABLE escalation_ticket ADD COLUMN IF NOT EXISTS sensitive  boolean NOT NULL DEFAULT false;
DO $$ BEGIN
    ALTER TABLE escalation_ticket ADD CONSTRAINT escalation_ticket_priority_chk CHECK (priority IN ('low', 'normal', 'high', 'urgent'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS escalation_ticket_user_idx ON escalation_ticket (tenant_id, user_id, created_at DESC);

-- ---------- in-app notifications (user_id NULL = every user of the tenant) ----------
CREATE TABLE IF NOT EXISTS notification (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    user_id    text,
    kind       text NOT NULL,
    title      text NOT NULL,
    body       text,
    link       text,
    dedupe_key text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notification_user_idx ON notification (tenant_id, user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS notification_dedupe_idx ON notification (tenant_id, coalesce(user_id, ''), dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS notification_read (
    tenant_id       text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    notification_id uuid NOT NULL REFERENCES notification(id) ON DELETE CASCADE,
    user_id         text NOT NULL,
    read_at         timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (notification_id, user_id)
);

-- ---------- acknowledgement campaigns ----------
CREATE TABLE IF NOT EXISTS ack_campaign (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    document_id uuid NOT NULL REFERENCES policy_document(id) ON DELETE RESTRICT,
    version_id  uuid NOT NULL REFERENCES policy_version(id) ON DELETE RESTRICT,
    title       text NOT NULL,
    audience    jsonb NOT NULL DEFAULT '{}'::jsonb,   -- {departments[], jurisdictions[], roles[]}; empty = everyone
    due_date    date,
    status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
    created_by  text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    closed_at   timestamptz
);
CREATE INDEX IF NOT EXISTS ack_campaign_tenant_idx ON ack_campaign (tenant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS policy_acknowledgement (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    version_id      uuid NOT NULL REFERENCES policy_version(id) ON DELETE RESTRICT,
    document_id     uuid NOT NULL REFERENCES policy_document(id) ON DELETE RESTRICT,
    campaign_id     uuid REFERENCES ack_campaign(id) ON DELETE RESTRICT,
    user_id         text NOT NULL,
    user_email      text,
    opened_at       timestamptz NOT NULL DEFAULT now(),
    read_to_end_at  timestamptz,
    acknowledged_at timestamptz,
    content_hash    text,
    UNIQUE (tenant_id, version_id, user_id)
);
CREATE INDEX IF NOT EXISTS policy_ack_user_idx ON policy_acknowledgement (tenant_id, user_id);

-- ---------- change notices ----------
ALTER TABLE policy_version ADD COLUMN IF NOT EXISTS change_summary text;
CREATE TABLE IF NOT EXISTS change_notice (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    document_id      uuid NOT NULL REFERENCES policy_document(id) ON DELETE RESTRICT,
    version_id       uuid NOT NULL REFERENCES policy_version(id) ON DELETE RESTRICT,
    prior_version_id uuid REFERENCES policy_version(id) ON DELETE RESTRICT,
    summary          text NOT NULL,
    effective_from   date NOT NULL,
    notice_days      int NOT NULL DEFAULT 0,
    waiver_override  uuid REFERENCES override_request(id) ON DELETE RESTRICT,
    published_by     text,
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS change_notice_tenant_idx ON change_notice (tenant_id, created_at DESC);

-- ---------- override kinds: notice_waiver ----------
ALTER TABLE override_request DROP CONSTRAINT IF EXISTS override_request_kind_check;
ALTER TABLE override_request ADD CONSTRAINT override_request_kind_check
    CHECK (kind IN ('approve_over_chain', 'chain_override', 'waive_ai_stages', 'sensitivity_downgrade', 'backdate', 'notice_waiver'));

-- ---------- HR settings (per tenant) ----------
INSERT INTO review_setting (tenant_id, key, value)
SELECT t.id, s.key, s.value::jsonb FROM tenant t CROSS JOIN (VALUES
    ('hr_contact', '"HR team — hr@company.com"'),
    ('ethics_hotline', '"Ethics hotline — 1-800-000-0000 (anonymous, 24/7)"'),
    ('notice_period_days', '0'),
    ('ack_reminder_days', '3'),
    ('hr_requires_legal', 'true'),
    ('hr_extra_review_roles', '[]'),
    ('sensitive_llm_check', 'true')
) AS s(key, value)
ON CONFLICT (tenant_id, key) DO NOTHING;

-- ---------- seeded tone sample: remove promissory "will not get in trouble" ----------
UPDATE tone_sample SET body = 'If you see something that looks wrong, such as a suspicious email or a lost laptop, report it within one hour through the Security portal. We do not tolerate retaliation against anyone who reports a concern in good faith. Fast reporting helps us limit the damage.'
 WHERE title = 'Reporting incidents' AND body LIKE '%You will not get in trouble%';
