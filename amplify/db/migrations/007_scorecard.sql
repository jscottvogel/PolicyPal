-- Workstream SC: compliance scorecard snapshots (manual | publish | nightly).
CREATE TABLE IF NOT EXISTS scorecard_snapshot (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at    timestamptz NOT NULL DEFAULT now(),
    scope         text NOT NULL DEFAULT 'org',          -- 'org' or 'dept:<department>'
    trigger       text NOT NULL DEFAULT 'manual' CHECK (trigger IN ('manual', 'publish', 'nightly')),
    overall_score real,
    data          jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS scorecard_snapshot_scope_idx ON scorecard_snapshot (scope, created_at DESC);
