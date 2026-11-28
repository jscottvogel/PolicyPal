-- R1 Trust & integrity, part 1: tenant registry, append-only hash-chained audit trail,
-- second-admin override requests, separation-of-duties settings.
-- Additive / safe: no data is removed. Existing FKs on the event tables are switched
-- from ON DELETE CASCADE to ON DELETE RESTRICT (documents are archived, never deleted).

-- ---------- tenants ----------
CREATE TABLE IF NOT EXISTS tenant (
    id          text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
    name        text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO tenant (id, name) VALUES ('default', 'Default organisation') ON CONFLICT (id) DO NOTHING;

-- ---------- audit_event: append-only, sha256 hash chain per tenant ----------
CREATE TABLE IF NOT EXISTS audit_event (
    seq          bigserial PRIMARY KEY,
    tenant_id    text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    created_at   timestamptz NOT NULL DEFAULT now(),
    actor        text,
    action       text NOT NULL,
    entity_type  text NOT NULL,
    entity_id    text,
    body         text NOT NULL,                 -- canonical JSON that was hashed
    prev_hash    text NOT NULL,                 -- 'GENESIS' for the first row of a tenant
    hash         text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS audit_event_chain_uniq ON audit_event (tenant_id, prev_hash);
CREATE UNIQUE INDEX IF NOT EXISTS audit_event_hash_uniq ON audit_event (hash);
CREATE INDEX IF NOT EXISTS audit_event_entity_idx ON audit_event (tenant_id, entity_type, entity_id, seq DESC);

CREATE OR REPLACE FUNCTION pp_block_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'append-only table %: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

DROP TRIGGER IF EXISTS audit_event_append_only ON audit_event;
CREATE TRIGGER audit_event_append_only BEFORE UPDATE OR DELETE ON audit_event
    FOR EACH ROW EXECUTE FUNCTION pp_block_mutation();
DROP TRIGGER IF EXISTS audit_event_no_truncate ON audit_event;
CREATE TRIGGER audit_event_no_truncate BEFORE TRUNCATE ON audit_event
    FOR EACH STATEMENT EXECUTE FUNCTION pp_block_mutation();

DROP TRIGGER IF EXISTS version_event_append_only ON version_event;
CREATE TRIGGER version_event_append_only BEFORE UPDATE OR DELETE ON version_event
    FOR EACH ROW EXECUTE FUNCTION pp_block_mutation();
DROP TRIGGER IF EXISTS version_event_no_truncate ON version_event;
CREATE TRIGGER version_event_no_truncate BEFORE TRUNCATE ON version_event
    FOR EACH STATEMENT EXECUTE FUNCTION pp_block_mutation();

-- ---------- event FKs: CASCADE -> RESTRICT ----------
ALTER TABLE version_event DROP CONSTRAINT IF EXISTS version_event_policy_version_id_fkey;
ALTER TABLE version_event ADD CONSTRAINT version_event_policy_version_id_fkey
    FOREIGN KEY (policy_version_id) REFERENCES policy_version(id) ON DELETE RESTRICT;
ALTER TABLE review_request DROP CONSTRAINT IF EXISTS review_request_version_id_fkey;
ALTER TABLE review_request ADD CONSTRAINT review_request_version_id_fkey
    FOREIGN KEY (version_id) REFERENCES policy_version(id) ON DELETE RESTRICT;
ALTER TABLE review_task DROP CONSTRAINT IF EXISTS review_task_request_id_fkey;
ALTER TABLE review_task ADD CONSTRAINT review_task_request_id_fkey
    FOREIGN KEY (request_id) REFERENCES review_request(id) ON DELETE RESTRICT;
ALTER TABLE review_comment DROP CONSTRAINT IF EXISTS review_comment_request_id_fkey;
ALTER TABLE review_comment ADD CONSTRAINT review_comment_request_id_fkey
    FOREIGN KEY (request_id) REFERENCES review_request(id) ON DELETE RESTRICT;

-- ---------- second-admin override requests ----------
CREATE TABLE IF NOT EXISTS override_request (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    text NOT NULL DEFAULT 'default' REFERENCES tenant(id) ON DELETE RESTRICT,
    kind         text NOT NULL CHECK (kind IN ('approve_over_chain', 'chain_override', 'waive_ai_stages', 'sensitivity_downgrade', 'backdate')),
    version_id   uuid REFERENCES policy_version(id) ON DELETE RESTRICT,
    document_id  uuid REFERENCES policy_document(id) ON DELETE RESTRICT,
    request_id   uuid REFERENCES review_request(id) ON DELETE RESTRICT,
    params       jsonb NOT NULL DEFAULT '{}'::jsonb,   -- e.g. {stages, tier, effectiveFrom}
    reason       text NOT NULL CHECK (length(btrim(reason)) > 0),
    status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'consumed', 'cancelled')),
    requested_by text NOT NULL,
    decided_by   text,
    decided_at   timestamptz,
    decision_note text,
    consumed_at  timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now(),
    CHECK (decided_by IS NULL OR decided_by <> requested_by)
);
CREATE INDEX IF NOT EXISTS override_request_status_idx ON override_request (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS override_request_version_idx ON override_request (version_id, kind, status);

-- ---------- settings ----------
INSERT INTO review_setting (key, value) VALUES ('allow_self_approval', 'false') ON CONFLICT (key) DO NOTHING;
-- auto_publish now defaults to false; flip rows still holding the original seeded default.
UPDATE review_setting SET value = 'false'::jsonb, updated_at = now()
 WHERE key = 'auto_publish' AND value = 'true'::jsonb
   AND updated_at <= (SELECT coalesce(min(applied_at), now()) FROM schema_migrations WHERE name = '008_review_routing.sql') + interval '1 minute';
INSERT INTO review_setting (key, value) VALUES ('auto_publish', 'false') ON CONFLICT (key) DO NOTHING;
