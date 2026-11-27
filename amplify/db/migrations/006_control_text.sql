-- Control text: provenance lookups for controls.textStatus / stub tracking (HIPAA eCFR, GDPR EUR-Lex, licensed uploads).
CREATE INDEX IF NOT EXISTS control_stub_idx ON control (framework_id) WHERE metadata ? 'stub';
CREATE INDEX IF NOT EXISTS control_text_source_idx ON control (framework_id, (metadata->>'source'));
