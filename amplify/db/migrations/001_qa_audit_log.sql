-- Audit trail of every PolicyPal answer (question, answer, cited sources, model).
CREATE TABLE IF NOT EXISTS qa_audit_log (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at  timestamptz NOT NULL DEFAULT now(),
    user_id     text,
    question    text NOT NULL,
    answer      text NOT NULL,
    citations   jsonb NOT NULL DEFAULT '[]'::jsonb,
    model_id    text NOT NULL
);

CREATE INDEX IF NOT EXISTS qa_audit_log_created_at_idx ON qa_audit_log (created_at DESC);
