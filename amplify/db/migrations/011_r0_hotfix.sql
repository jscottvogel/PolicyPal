-- R0 hotfix (additive only).
-- Soft-archive for documents (replaces sync `clear` hard delete).
ALTER TABLE policy_document ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE policy_document ADD COLUMN IF NOT EXISTS archived_by text;

-- Profile provenance + self-service display prefs.
ALTER TABLE employee_profile ADD COLUMN IF NOT EXISTS display_name text;
ALTER TABLE employee_profile ADD COLUMN IF NOT EXISTS notification_prefs jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE employee_profile ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual';  -- manual | sync
ALTER TABLE employee_profile ADD COLUMN IF NOT EXISTS updated_by text;

-- Q&A retention with legal hold.
ALTER TABLE qa_audit_log ADD COLUMN IF NOT EXISTS legal_hold boolean NOT NULL DEFAULT false;
INSERT INTO review_setting (key, value, updated_at) VALUES ('qa_retention_days', '90'::jsonb, now())
ON CONFLICT (key) DO NOTHING;
