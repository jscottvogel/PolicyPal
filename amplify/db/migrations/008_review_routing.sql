-- Review routing: compliance areas, reviewers, approval chains, review requests/tasks.
-- Additive only (safe on shared prod Neon).

CREATE TABLE IF NOT EXISTS compliance_area (
    key         text PRIMARY KEY,                      -- security, privacy, ...
    name        text NOT NULL,
    description text,
    scf_domains text[] NOT NULL DEFAULT '{}',          -- SCF ref prefixes, e.g. {IAC, CRY}
    frameworks  text[] NOT NULL DEFAULT '{}',          -- control_framework.key crosswalk triggers, e.g. {hipaa}
    high_risk   boolean NOT NULL DEFAULT false,        -- touching this area => High sensitivity
    enabled     boolean NOT NULL DEFAULT true,
    sort        int NOT NULL DEFAULT 0,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- Reviewer assignment. scope = 'area' (area_key = compliance_area.key) or 'role' (area_key = legal | ciso | executive ...).
CREATE TABLE IF NOT EXISTS area_reviewer (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope      text NOT NULL DEFAULT 'area' CHECK (scope IN ('area', 'role')),
    area_key   text NOT NULL,
    user_id    text,
    email      text,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (user_id IS NOT NULL OR email IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS area_reviewer_uniq ON area_reviewer (scope, area_key, coalesce(user_id, ''), coalesce(lower(email), ''));

CREATE TABLE IF NOT EXISTS approval_chain_template (
    tier       text PRIMARY KEY CHECK (tier IN ('low', 'standard', 'high', 'critical')),
    stages     jsonb NOT NULL,                         -- [{name, kind: areas|roles|owner, roles?, quorum: all|any}]
    updated_by text,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS review_setting (
    key        text PRIMARY KEY,
    value      jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE policy_document
    ADD COLUMN IF NOT EXISTS sensitivity          text,          -- system-derived low|standard|high|critical
    ADD COLUMN IF NOT EXISTS sensitivity_override text,
    ADD COLUMN IF NOT EXISTS sensitivity_reason   text,
    ADD COLUMN IF NOT EXISTS owner_id             text,
    ADD COLUMN IF NOT EXISTS areas                text[] NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS review_request (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    version_id      uuid NOT NULL REFERENCES policy_version(id) ON DELETE CASCADE,
    tier            text NOT NULL,
    areas           text[] NOT NULL DEFAULT '{}',
    chain           jsonb NOT NULL,                    -- snapshot of built stages incl. task slots
    current_stage   int NOT NULL DEFAULT 0,
    status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'returned', 'cancelled', 'overridden')),
    chain_override  boolean NOT NULL DEFAULT false,
    override_reason text,
    effective_from  date,
    submitted_by    text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    closed_at       timestamptz
);
CREATE INDEX IF NOT EXISTS review_request_version_idx ON review_request (version_id, created_at DESC);
CREATE INDEX IF NOT EXISTS review_request_status_idx ON review_request (status);

CREATE TABLE IF NOT EXISTS review_task (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    request_id  uuid NOT NULL REFERENCES review_request(id) ON DELETE CASCADE,
    stage       int NOT NULL,
    slot        text NOT NULL,                         -- area:privacy | role:legal | owner
    label       text NOT NULL,
    assignees   text[] NOT NULL DEFAULT '{}',          -- user ids or emails; empty => admins
    status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'changes', 'rejected', 'superseded')),
    decided_by  text,
    comment     text,
    clause_id   uuid REFERENCES clause(id) ON DELETE SET NULL,
    decided_at  timestamptz,
    hash        text,                                  -- sha256 of decision + content hash
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS review_task_request_idx ON review_task (request_id, stage);
CREATE INDEX IF NOT EXISTS review_task_open_idx ON review_task USING gin (assignees) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS review_comment (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    request_id uuid NOT NULL REFERENCES review_request(id) ON DELETE CASCADE,
    task_id    uuid REFERENCES review_task(id) ON DELETE SET NULL,
    clause_id  uuid REFERENCES clause(id) ON DELETE SET NULL,
    author     text,
    body       text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS review_comment_request_idx ON review_comment (request_id, created_at);

-- ---------- seeds ----------
INSERT INTO compliance_area (key, name, description, scf_domains, frameworks, high_risk, sort) VALUES
 ('security',   'Security',          'Information security controls',            '{IAC,CRY,NET,END,VPM,THR,MON,SEA,WEB,CLD,IRO,SAT,TDA,EMB}', '{iso27001-2022,nist-800-53r5,soc2-tsc}', false, 1),
 ('privacy',    'Privacy',           'Personal data protection (GDPR etc.)',     '{PRI,DCH}',                  '{gdpr}',      true,  2),
 ('hr',         'HR',                'People, conduct and employment',            '{HRS}',                      '{}',          false, 3),
 ('legal',      'Legal',             'Statutory, regulatory and contractual',     '{CPL,GOV,TPM,RSK}',          '{}',          false, 4),
 ('finance',    'Finance / PCI',     'Payments and cardholder data',              '{}',                         '{pci-dss-4}', true,  5),
 ('healthcare', 'Healthcare / HIPAA','Protected health information',              '{}',                         '{hipaa}',     true,  6),
 ('itops',      'IT Ops',            'Operations, change, assets and continuity', '{OPS,CHG,CFG,AST,BCD,MNT,CAP,MDM,PES,AAT}', '{}', false, 7)
ON CONFLICT (key) DO NOTHING;

INSERT INTO approval_chain_template (tier, stages) VALUES
 ('low',      '[{"name":"Owner sign-off","kind":"owner","quorum":"any"}]'),
 ('standard', '[{"name":"Area review","kind":"areas","quorum":"all"},{"name":"Owner sign-off","kind":"owner","quorum":"any"}]'),
 ('high',     '[{"name":"Area review","kind":"areas","quorum":"all"},{"name":"Legal","kind":"roles","roles":["legal"],"quorum":"all"},{"name":"Owner sign-off","kind":"owner","quorum":"any"}]'),
 ('critical', '[{"name":"Area review","kind":"areas","quorum":"all"},{"name":"Legal & CISO","kind":"roles","roles":["legal","ciso"],"quorum":"all"},{"name":"Executive sign-off","kind":"roles","roles":["executive"],"quorum":"any"}]')
ON CONFLICT (tier) DO NOTHING;

INSERT INTO review_setting (key, value) VALUES
 ('critical_area_threshold', '4'),
 ('auto_publish', 'true')
ON CONFLICT (key) DO NOTHING;
