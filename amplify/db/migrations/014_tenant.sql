-- 014: multi-tenant foundation (R1).
-- Every tenant-owned root table gets tenant_id (default 'default'; all existing data belongs to
-- the 'default' tenant created in 012). Child tables (policy_version, clause, clause_version,
-- clause_edge, clause_control_map, review_request/task/comment, tone_sample/assessment, ...) are
-- scoped through their parent document/profile and are filtered via joins.
-- Global reference catalogs stay shared: control_framework, control, control_crosswalk,
-- policy_template, template_control.
-- Per-tenant configuration tables get composite primary keys (tenant_id, key).

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['policy_document', 'employee_profile', 'escalation_ticket', 'risk', 'evidence',
                             'decision_rule', 'conflict_finding', 'scorecard_snapshot', 'compliance_area', 'area_reviewer',
                             'approval_chain_template', 'review_setting', 'tone_profile', 'qa_audit_log']
    LOOP
        IF to_regclass(t) IS NOT NULL THEN
            EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS tenant_id text NOT NULL DEFAULT ''default''', t);
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = t || '_tenant_fk') THEN
                EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (tenant_id) REFERENCES tenant(id) ON DELETE RESTRICT', t, t || '_tenant_fk');
            END IF;
            EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (tenant_id)', t || '_tenant_idx', t);
        END IF;
    END LOOP;
END $$;

-- Composite keys for per-tenant configuration.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'compliance_area_pkey'
               AND array_length(conkey, 1) = 1) THEN
        ALTER TABLE compliance_area DROP CONSTRAINT compliance_area_pkey;
        ALTER TABLE compliance_area ADD PRIMARY KEY (tenant_id, key);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'approval_chain_template_pkey'
               AND array_length(conkey, 1) = 1) THEN
        ALTER TABLE approval_chain_template DROP CONSTRAINT approval_chain_template_pkey;
        ALTER TABLE approval_chain_template ADD PRIMARY KEY (tenant_id, tier);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'review_setting_pkey'
               AND array_length(conkey, 1) = 1) THEN
        ALTER TABLE review_setting DROP CONSTRAINT review_setting_pkey;
        ALTER TABLE review_setting ADD PRIMARY KEY (tenant_id, key);
    END IF;
END $$;

DROP INDEX IF EXISTS area_reviewer_uniq;
CREATE UNIQUE INDEX IF NOT EXISTS area_reviewer_tenant_uniq
    ON area_reviewer (tenant_id, scope, area_key, coalesce(user_id, ''), coalesce(lower(email), ''));

DROP INDEX IF EXISTS tone_profile_one_active;
CREATE UNIQUE INDEX IF NOT EXISTS tone_profile_one_active_per_tenant ON tone_profile (tenant_id) WHERE active;

ALTER TABLE tone_profile DROP CONSTRAINT IF EXISTS tone_profile_version_key;
CREATE UNIQUE INDEX IF NOT EXISTS tone_profile_tenant_version_uniq ON tone_profile (tenant_id, version);
