-- Policy template gallery (JupiterOne security-policy-templates CC BY-SA 4.0; optional strongdm/comply Apache-2.0).
-- Additive only (safe on shared prod Neon).

CREATE TABLE IF NOT EXISTS policy_template (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_key     text NOT NULL UNIQUE,                 -- e.g. 'jupiterone:access', 'comply:access'
    source_repo    text NOT NULL,                        -- 'JupiterOne/security-policy-templates'
    source_path    text,                                 -- 'templates/policies/access.md.tmpl'
    source_commit  text,                                 -- pinned commit sha
    license        text NOT NULL CHECK (license IN ('CC-BY-SA-4.0', 'Apache-2.0')),
    attribution    text NOT NULL,                        -- required attribution sentence
    title          text NOT NULL,
    category       text,
    summary        text,
    markdown       text NOT NULL,                        -- assembled; company name = '{{company}}' marker
    framework_refs jsonb NOT NULL DEFAULT '[]'::jsonb,   -- raw refs [{standard, ref, procedures[], framework?, mapped}]
    metadata       jsonb NOT NULL DEFAULT '{}'::jsonb,   -- procedures, sections, placeholders
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS template_control (
    template_id uuid NOT NULL REFERENCES policy_template(id) ON DELETE CASCADE,
    control_id  uuid NOT NULL REFERENCES control(id) ON DELETE CASCADE,
    via         text NOT NULL CHECK (via IN ('direct', 'crosswalk')),
    sections    text[] NOT NULL DEFAULT '{}',            -- template section headings (procedure names) addressing it
    PRIMARY KEY (template_id, control_id)
);
CREATE INDEX IF NOT EXISTS template_control_control_idx ON template_control (control_id);

-- origin now also takes 'template' (human | ai | template). Tone-tailored template drafts are stored as 'ai'.
ALTER TABLE policy_version
    ADD COLUMN IF NOT EXISTS template_id   uuid REFERENCES policy_template(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS template_meta jsonb;         -- attribution/licence snapshot (kept even if the template is deleted)
ALTER TABLE policy_document
    ADD COLUMN IF NOT EXISTS template_id uuid REFERENCES policy_template(id) ON DELETE SET NULL;
