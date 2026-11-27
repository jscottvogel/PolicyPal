-- Phase 4 (W3): control embeddings for governance.suggestMappings + keyword fallback index.
ALTER TABLE control ADD COLUMN IF NOT EXISTS embedding vector(1536);   -- amazon.titan-embed-text-v1
CREATE INDEX IF NOT EXISTS control_embedding_idx ON control USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS control_tsv_idx ON control
    USING gin (to_tsvector('english', coalesce(title, '') || ' ' || coalesce(description, '')));
CREATE INDEX IF NOT EXISTS clause_control_map_control_idx ON clause_control_map (control_id);
CREATE INDEX IF NOT EXISTS control_crosswalk_ext_idx ON control_crosswalk (ext_control_id);
