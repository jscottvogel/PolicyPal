-- W1: per-version eId (clause.eid is the persistent identity key; a clause may be
-- renumbered across versions, so the version-local AKN eId lives on clause_version).
ALTER TABLE clause_version ADD COLUMN IF NOT EXISTS eid text;
CREATE INDEX IF NOT EXISTS policy_document_source_path_idx ON policy_document (source_path);
