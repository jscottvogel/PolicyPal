-- PolicyPal clause-structured platform schema (Phases 1-5).
-- Akoma Ntoso semantics: Work (policy_document) -> Expression (policy_version) -> components (clause / clause_version).
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ===================== Phase 1: documents, versions, clauses =====================
CREATE TABLE policy_document (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    frbr_work_uri   text UNIQUE NOT NULL,              -- e.g. /akn/us/doc/policy/acme/vacation
    title           text NOT NULL,
    slug            text UNIQUE NOT NULL,
    owner           text,
    department      text,
    jurisdictions   text[] NOT NULL DEFAULT '{}',      -- ISO-3166-2 e.g. {US, US-CA}; empty = all
    audience        jsonb NOT NULL DEFAULT '{}'::jsonb, -- ABAC hints {roles:[], departments:[]}
    source_path     text,                              -- original S3 key, if ingested from file
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE version_status AS ENUM ('draft', 'review', 'approved', 'published', 'retired');

CREATE TABLE policy_version (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    document_id         uuid NOT NULL REFERENCES policy_document(id) ON DELETE CASCADE,
    version_label       text NOT NULL,                 -- "1.0", "2025-01"
    frbr_expression_uri text UNIQUE NOT NULL,          -- <work>/eng@<effective_from>
    status              version_status NOT NULL DEFAULT 'draft',
    effective_from      date,
    effective_to        date,
    content_mdast       jsonb,                         -- full document MDAST root
    content_prosemirror jsonb,                         -- TipTap doc JSON (editor round-trip)
    source_hash         text,
    change_summary      text,
    created_by          text,
    created_at          timestamptz NOT NULL DEFAULT now(),
    submitted_by        text,
    submitted_at        timestamptz,
    approved_by         text,
    approved_at         timestamptz,
    approval_hash       text,                          -- sha256 of approved content
    UNIQUE (document_id, version_label)
);
CREATE INDEX policy_version_doc_idx ON policy_version (document_id, effective_from DESC);

-- Persistent clause identity across versions.
CREATE TABLE clause (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    document_id uuid NOT NULL REFERENCES policy_document(id) ON DELETE CASCADE,
    eid         text NOT NULL,                         -- AKN eId e.g. sec_3__para_2
    created_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (document_id, eid)
);

CREATE TYPE clause_modality AS ENUM ('obligation', 'permission', 'prohibition', 'definition', 'informative');

CREATE TABLE clause_version (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    clause_id         uuid NOT NULL REFERENCES clause(id) ON DELETE CASCADE,
    policy_version_id uuid NOT NULL REFERENCES policy_version(id) ON DELETE CASCADE,
    parent_clause_id  uuid REFERENCES clause(id) ON DELETE SET NULL,
    ordinal           int NOT NULL,                    -- document order within version
    depth             int NOT NULL DEFAULT 0,
    node_type         text NOT NULL,                   -- section | paragraph | list | listItem | table
    num               text,                            -- "3.2(a)"
    heading           text,
    text              text NOT NULL,
    mdast             jsonb,
    content_hash      text NOT NULL,
    modality          clause_modality,                 -- LegalRuleML-style deontic tag
    applicability     jsonb NOT NULL DEFAULT '{}'::jsonb, -- {jurisdictions:[], roles:[], departments:[], minTenureMonths}
    effective_from    date,                            -- denormalised from policy_version on publish
    effective_to      date,
    embedding         vector(1536),                    -- amazon.titan-embed-text-v1
    tsv               tsvector GENERATED ALWAYS AS (
                        setweight(to_tsvector('english', coalesce(heading, '')), 'A') ||
                        setweight(to_tsvector('english', text), 'B')) STORED,
    UNIQUE (policy_version_id, clause_id)
);
CREATE INDEX clause_version_embedding_idx ON clause_version USING hnsw (embedding vector_cosine_ops);
CREATE INDEX clause_version_tsv_idx ON clause_version USING gin (tsv);
CREATE INDEX clause_version_applicability_idx ON clause_version USING gin (applicability);
CREATE INDEX clause_version_effective_idx ON clause_version (effective_from, effective_to);
CREATE INDEX clause_version_clause_idx ON clause_version (clause_id);

-- Graph edges (replaces Apache AGE): 1-hop = single join, n-hop = recursive CTE.
CREATE TYPE edge_type AS ENUM ('REFERENCES', 'SUPERSEDES', 'CONFLICTS_WITH', 'IMPLEMENTS', 'EXCEPTION_TO');
CREATE TABLE clause_edge (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    src_clause_id uuid NOT NULL REFERENCES clause(id) ON DELETE CASCADE,
    dst_clause_id uuid NOT NULL REFERENCES clause(id) ON DELETE CASCADE,
    type          edge_type NOT NULL,
    confidence    real NOT NULL DEFAULT 1.0,
    source        text NOT NULL DEFAULT 'author',      -- author | parser | detector
    note          text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (src_clause_id, dst_clause_id, type)
);
CREATE INDEX clause_edge_dst_idx ON clause_edge (dst_clause_id, type);

-- ===================== Phase 2: ABAC subjects =====================
CREATE TABLE employee_profile (
    user_id      text PRIMARY KEY,                     -- Cognito sub
    email        text,
    role         text,                                 -- Employee | Manager | HR | Admin
    department   text,
    jurisdiction text,                                 -- e.g. US-CA
    hire_date    date,
    attributes   jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at   timestamptz NOT NULL DEFAULT now()
);

-- ===================== Phase 3: verification & escalation =====================
ALTER TABLE qa_audit_log
    ADD COLUMN IF NOT EXISTS as_of date,
    ADD COLUMN IF NOT EXISTS clause_version_ids uuid[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS verification jsonb,       -- {claims:[{text,label,score,clauseIds}], supportedRatio}
    ADD COLUMN IF NOT EXISTS confidence real,
    ADD COLUMN IF NOT EXISTS escalated boolean NOT NULL DEFAULT false;

CREATE TYPE ticket_status AS ENUM ('open', 'in_progress', 'resolved', 'dismissed');
CREATE TABLE escalation_ticket (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    qa_id         uuid REFERENCES qa_audit_log(id) ON DELETE SET NULL,
    user_id       text,
    question      text NOT NULL,
    draft_answer  text,
    reason        text NOT NULL,                       -- low_confidence | contradiction | no_context | user_request
    confidence    real,
    status        ticket_status NOT NULL DEFAULT 'open',
    assignee      text,
    resolution    text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    resolved_at   timestamptz
);
CREATE INDEX escalation_ticket_status_idx ON escalation_ticket (status, created_at DESC);

-- ===================== Phase 4: governance (SCF / OSCAL) =====================
CREATE TABLE control_framework (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    key       text UNIQUE NOT NULL,                    -- scf, nist-800-53r5, iso27001-2022, soc2-tsc, hipaa
    name      text NOT NULL,
    version   text,
    source    text                                     -- scf-xlsx | oscal-catalog | manual
);
CREATE TABLE control (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    framework_id uuid NOT NULL REFERENCES control_framework(id) ON DELETE CASCADE,
    ref          text NOT NULL,                        -- IAC-01, AC-2, A.5.15
    title        text,
    description  text,
    family       text,
    metadata     jsonb NOT NULL DEFAULT '{}'::jsonb,
    UNIQUE (framework_id, ref)
);
CREATE TABLE control_crosswalk (                       -- SCF control <-> external control
    scf_control_id uuid NOT NULL REFERENCES control(id) ON DELETE CASCADE,
    ext_control_id uuid NOT NULL REFERENCES control(id) ON DELETE CASCADE,
    PRIMARY KEY (scf_control_id, ext_control_id)
);
CREATE TABLE clause_control_map (
    clause_id  uuid NOT NULL REFERENCES clause(id) ON DELETE CASCADE,
    control_id uuid NOT NULL REFERENCES control(id) ON DELETE CASCADE,
    rationale  text,
    mapped_by  text,
    source     text NOT NULL DEFAULT 'manual',         -- manual | suggested
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (clause_id, control_id)
);
-- CISO-Assistant-style stubs for later UI.
CREATE TABLE risk (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text NOT NULL, description text,
    likelihood int, impact int, owner text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE risk_control (risk_id uuid REFERENCES risk(id) ON DELETE CASCADE,
    control_id uuid REFERENCES control(id) ON DELETE CASCADE, PRIMARY KEY (risk_id, control_id));
CREATE TABLE evidence (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), control_id uuid REFERENCES control(id) ON DELETE CASCADE,
    title text NOT NULL, uri text, collected_at timestamptz NOT NULL DEFAULT now());

-- ===================== Phase 5: lifecycle, conflicts, rules =====================
CREATE TABLE version_event (                           -- AKN <lifecycle><eventRef>
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    policy_version_id uuid NOT NULL REFERENCES policy_version(id) ON DELETE CASCADE,
    event             text NOT NULL,                   -- created | submitted | approved | rejected | published | retired
    actor             text,
    comment           text,
    created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE conflict_finding (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    clause_a_id     uuid NOT NULL REFERENCES clause(id) ON DELETE CASCADE,
    clause_b_id     uuid NOT NULL REFERENCES clause(id) ON DELETE CASCADE,
    similarity      real,
    label           text NOT NULL,                     -- contradiction | overlap
    score           real,
    explanation     text,
    status          text NOT NULL DEFAULT 'open',      -- open | confirmed | dismissed
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (clause_a_id, clause_b_id)
);
CREATE TABLE decision_rule (                           -- deterministic rules linked to clauses
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    clause_id   uuid REFERENCES clause(id) ON DELETE SET NULL,
    name        text UNIQUE NOT NULL,
    description text,
    condition   jsonb NOT NULL,                        -- JSONLogic expression over input facts
    outcome     jsonb NOT NULL,                        -- {decision, message}
    enabled     boolean NOT NULL DEFAULT true,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- Point-in-time helper: clause versions in force on a date (published versions only).
CREATE OR REPLACE FUNCTION clauses_as_of(d date)
RETURNS SETOF clause_version LANGUAGE sql STABLE AS $$
    SELECT cv.* FROM clause_version cv
    JOIN policy_version pv ON pv.id = cv.policy_version_id
    WHERE pv.status = 'published'
      AND cv.effective_from <= d
      AND (cv.effective_to IS NULL OR cv.effective_to > d)
$$;
