-- 016: R3a governance — control implementation / evidence / testing, policy exceptions,
-- per-policy review cadence. Additive only (safe on shared prod Neon); every new table has tenant_id.

-- ===================== Control implementation =====================
CREATE TABLE IF NOT EXISTS control_implementation (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    control_id    uuid NOT NULL REFERENCES control(id) ON DELETE RESTRICT,
    owner_id      text,                                    -- user id or email of the accountable owner
    status        text NOT NULL DEFAULT 'not_started'
                  CHECK (status IN ('not_started', 'designed', 'implemented', 'tested', 'not_applicable')),
    justification text,                                    -- required for not_applicable
    notes         text,
    updated_by    text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT control_implementation_na_justified
        CHECK (status <> 'not_applicable' OR length(btrim(coalesce(justification, ''))) >= 10),
    UNIQUE (tenant_id, control_id)
);
CREATE INDEX IF NOT EXISTS control_implementation_tenant_idx ON control_implementation (tenant_id, status);

-- ===================== Evidence (activates the 002 stub table) =====================
ALTER TABLE evidence
    ADD COLUMN IF NOT EXISTS kind          text NOT NULL DEFAULT 'link',
    ADD COLUMN IF NOT EXISTS s3_key        text,
    ADD COLUMN IF NOT EXISTS file_name     text,
    ADD COLUMN IF NOT EXISTS content_type  text,
    ADD COLUMN IF NOT EXISTS size_bytes    bigint,
    ADD COLUMN IF NOT EXISTS description   text,
    ADD COLUMN IF NOT EXISTS expires_at    date,
    ADD COLUMN IF NOT EXISTS collected_by  text,
    ADD COLUMN IF NOT EXISTS status        text NOT NULL DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS created_at    timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS removed_at    timestamptz,
    ADD COLUMN IF NOT EXISTS removed_by    text;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'evidence_kind_chk') THEN
        ALTER TABLE evidence ADD CONSTRAINT evidence_kind_chk CHECK (kind IN ('file', 'link')) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'evidence_status_chk') THEN
        ALTER TABLE evidence ADD CONSTRAINT evidence_status_chk CHECK (status IN ('pending_upload', 'active', 'removed')) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'evidence_target_chk') THEN
        -- A file lives under the tenant's S3 prefix; a link must be http(s).
        ALTER TABLE evidence ADD CONSTRAINT evidence_target_chk CHECK (
            (kind = 'file' AND s3_key IS NOT NULL AND s3_key LIKE 'tenants/' || tenant_id || '/%')
            OR (kind = 'link' AND uri ~* '^https?://')) NOT VALID;
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS evidence_control_idx ON evidence (tenant_id, control_id) WHERE status <> 'removed';

-- ===================== Control tests (separation of duties) =====================
CREATE TABLE IF NOT EXISTS control_test (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    control_id    uuid NOT NULL REFERENCES control(id) ON DELETE RESTRICT,
    procedure     text NOT NULL CHECK (length(btrim(procedure)) > 0),
    result        text NOT NULL CHECK (result IN ('pass', 'fail', 'partial')),
    notes         text,
    tester_id     text NOT NULL,
    tester_email  text,
    owner_at_test text,                                    -- implementation owner when the test was recorded
    evidence_ids  uuid[] NOT NULL DEFAULT '{}',
    tested_at     timestamptz NOT NULL DEFAULT now(),
    next_due      date,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT control_test_sod CHECK (owner_at_test IS NULL
        OR (lower(owner_at_test) <> lower(tester_id) AND lower(owner_at_test) <> lower(coalesce(tester_email, ''))))
);
CREATE INDEX IF NOT EXISTS control_test_ctl_idx ON control_test (tenant_id, control_id, tested_at DESC);

-- ===================== Policy exceptions =====================
CREATE TABLE IF NOT EXISTS policy_exception (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id             text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    document_id           uuid NOT NULL REFERENCES policy_document(id) ON DELETE RESTRICT,
    clause_id             uuid REFERENCES clause(id) ON DELETE RESTRICT,
    requester_id          text NOT NULL,
    requester_email       text,
    scope                 text NOT NULL DEFAULT 'individual' CHECK (scope IN ('individual', 'team')),
    team                  text,                            -- employee_profile.department for team scope
    justification         text NOT NULL CHECK (length(btrim(justification)) >= 10),
    compensating_controls text,
    risk_rating           text NOT NULL CHECK (risk_rating IN ('low', 'medium', 'high', 'critical')),
    expires_at            date NOT NULL,
    status                text NOT NULL DEFAULT 'requested'
                          CHECK (status IN ('requested', 'approved', 'rejected', 'expired', 'revoked', 'cancelled')),
    required_roles        text[] NOT NULL DEFAULT '{owner}', -- owner | area
    decided_at            timestamptz,
    decided_by            text,
    decision_note         text,
    created_at            timestamptz NOT NULL DEFAULT now(),
    updated_at            timestamptz NOT NULL DEFAULT now(),
    CHECK (scope = 'individual' OR team IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS policy_exception_tenant_idx ON policy_exception (tenant_id, status, expires_at);
CREATE INDEX IF NOT EXISTS policy_exception_doc_idx ON policy_exception (document_id);

CREATE TABLE IF NOT EXISTS policy_exception_approval (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    exception_id  uuid NOT NULL REFERENCES policy_exception(id) ON DELETE RESTRICT,
    role          text NOT NULL CHECK (role IN ('owner', 'area')),
    approver_id   text NOT NULL,
    approver_email text,
    decision      text NOT NULL CHECK (decision IN ('approve', 'reject')),
    comment       text,
    decided_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (exception_id, role)
);

-- ===================== Per-policy review cadence =====================
ALTER TABLE policy_document
    ADD COLUMN IF NOT EXISTS review_cadence_days int,
    ADD COLUMN IF NOT EXISTS backup_owner_id     text;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'policy_document_cadence_chk') THEN
        ALTER TABLE policy_document ADD CONSTRAINT policy_document_cadence_chk
            CHECK (review_cadence_days IS NULL OR review_cadence_days BETWEEN 30 AND 1825);
    END IF;
END $$;

-- Last review = latest of the in-force published version's effective_from and any 'published' / 'reviewed'
-- event recorded on a version that actually went live (approved-but-never-published drafts don't count).
-- Cadence = per-document override, else the tenant's review_overdue_days setting, else 365.
CREATE OR REPLACE VIEW policy_review_due AS
SELECT x.*, (x.last_review_at::date + x.cadence_days) AS next_review_due
FROM (
    SELECT d.id AS document_id, d.tenant_id, d.title, d.department, d.owner_id, d.backup_owner_id,
           coalesce(d.review_cadence_days,
                    (SELECT round((s.value #>> '{}')::numeric)::int FROM review_setting s
                     WHERE s.tenant_id = d.tenant_id AND s.key = 'review_overdue_days'
                       AND (s.value #>> '{}') ~ '^[0-9]+(\.[0-9]+)?$'),
                    365) AS cadence_days,
           d.review_cadence_days IS NOT NULL AS cadence_overridden,
           pub.id AS published_version_id, pub.version_label,
           GREATEST(pub.effective_from::timestamptz,
                    (SELECT max(e.created_at) FROM version_event e JOIN policy_version pv ON pv.id = e.policy_version_id
                     WHERE pv.document_id = d.id AND e.event IN ('published', 'reviewed')
                       AND pv.effective_from IS NOT NULL
                       AND (pv.status = 'published' OR (pv.status = 'retired'
                            AND EXISTS (SELECT 1 FROM version_event pe WHERE pe.policy_version_id = pv.id AND pe.event = 'published')))))
               AS last_review_at
    FROM policy_document d
    JOIN LATERAL (SELECT pv.id, pv.version_label, pv.effective_from FROM policy_version pv
                  WHERE pv.document_id = d.id AND pv.status = 'published'
                  ORDER BY pv.effective_from DESC NULLS LAST, pv.created_at DESC LIMIT 1) pub ON true
    WHERE d.archived_at IS NULL
) x;
