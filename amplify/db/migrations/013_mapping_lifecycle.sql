-- R1 coverage honesty: clause->control mapping lifecycle, catalog completeness, PCI 3.2.1 cleanup.
-- Only approved mappings whose clause is in force and unchanged since approval count as coverage.

-- ===================== clause_control_map lifecycle =====================
ALTER TABLE clause_control_map
    ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'proposed',
    ADD COLUMN IF NOT EXISTS method text NOT NULL DEFAULT 'manual',
    ADD COLUMN IF NOT EXISTS proposed_by text,
    ADD COLUMN IF NOT EXISTS approved_by text,
    ADD COLUMN IF NOT EXISTS approved_at timestamptz,
    ADD COLUMN IF NOT EXISTS confidence real,
    ADD COLUMN IF NOT EXISTS content_hash_at_approval text;

DO $$ BEGIN
    ALTER TABLE clause_control_map ADD CONSTRAINT clause_control_map_status_chk
        CHECK (status IN ('proposed', 'approved', 'rejected'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
    ALTER TABLE clause_control_map ADD CONSTRAINT clause_control_map_method_chk
        CHECK (method IN ('manual', 'ai', 'rule', 'template', 'seed', 'suggested'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
    ALTER TABLE clause_control_map ADD CONSTRAINT clause_control_map_sod_chk
        CHECK (approved_by IS NULL OR proposed_by IS NULL OR approved_by <> proposed_by);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Honest backfill: nobody ever approved a mapping, so every existing row is 'proposed'.
--   scripts/seed-mappings.ts wrote mapped_by='seed-mappings', source='manual'      -> method 'seed'
--   templates.instantiate wrote source='suggested', rationale 'Template: <title>' -> method 'template'
--   UI "Map" on an embedding/keyword suggestion wrote rationale 'Suggested (score …)' or source='suggested' -> method 'ai'
--   anything else by a real user                                                  -> method 'manual'
UPDATE clause_control_map SET
    method = CASE
        WHEN mapped_by = 'seed-mappings' THEN 'seed'
        WHEN rationale LIKE 'Template:%' THEN 'template'
        WHEN source = 'suggested' OR rationale LIKE 'Suggested (score%' THEN 'ai'
        ELSE 'manual' END,
    status = 'proposed',
    proposed_by = COALESCE(proposed_by, mapped_by)
WHERE approved_at IS NULL;

CREATE INDEX IF NOT EXISTS clause_control_map_status_idx ON clause_control_map (status);

-- ===================== catalog completeness =====================
ALTER TABLE control_framework ADD COLUMN IF NOT EXISTS catalog_complete boolean NOT NULL DEFAULT false;
-- SCF (full xlsx) and NIST 800-53r5 (full OSCAL catalog) are complete. HIPAA/GDPR importers only fill text for
-- crosswalk stubs (section/article insertion is opt-in), ISO/SOC2/PCI are stub-only -> partial.
UPDATE control_framework SET catalog_complete = (key IN ('scf', 'nist-800-53r5'));

-- ===================== PCI DSS 3.2.1 -> 4.0 cross-version matches =====================
-- import-templates.ts used to match PCI DSS 3.2.1 template refs to pci-dss-4 controls by number. Nothing else
-- links templates to pci-dss-4, so every direct template_control row to a pci-dss-4 control from a template whose
-- framework_refs carry PCI 3.2.1 refs is a cross-version match.
CREATE TEMP TABLE _pci_bad ON COMMIT DROP AS
SELECT tc.template_id, tc.control_id
FROM template_control tc
JOIN control c ON c.id = tc.control_id JOIN control_framework f ON f.id = c.framework_id AND f.key = 'pci-dss-4'
JOIN policy_template t ON t.id = tc.template_id
WHERE tc.via = 'direct'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.framework_refs) r
              WHERE r->>'standard' ILIKE 'PCI%' AND r->>'standard' !~* '(v|dss\s*)4');

-- Crosswalk (SCF) rows derived only from those PCI controls (no other direct control in the template crosswalks to them).
DELETE FROM template_control tc
WHERE tc.via = 'crosswalk'
  AND EXISTS (SELECT 1 FROM _pci_bad b JOIN control_crosswalk x ON x.ext_control_id = b.control_id
              WHERE b.template_id = tc.template_id AND x.scf_control_id = tc.control_id)
  AND NOT EXISTS (SELECT 1 FROM template_control d JOIN control_crosswalk x ON x.ext_control_id = d.control_id
                  WHERE d.template_id = tc.template_id AND d.via = 'direct' AND x.scf_control_id = tc.control_id
                    AND NOT EXISTS (SELECT 1 FROM _pci_bad b WHERE b.template_id = d.template_id AND b.control_id = d.control_id));

DELETE FROM template_control tc USING _pci_bad b WHERE tc.template_id = b.template_id AND tc.control_id = b.control_id;

-- Clause mappings that templates.instantiate copied from those rows.
DELETE FROM clause_control_map m
USING control c, control_framework f
WHERE c.id = m.control_id AND f.id = c.framework_id AND f.key = 'pci-dss-4'
  AND m.rationale LIKE 'Template:%' AND m.approved_at IS NULL;

-- Keep raw refs, mark PCI 3.2.1 as unmapped with a note.
UPDATE policy_template t SET framework_refs = (
    SELECT COALESCE(jsonb_agg(CASE WHEN r->>'standard' ILIKE 'PCI%' AND r->>'standard' !~* '(v|dss\s*)4'
        THEN r || jsonb_build_object('mapped', false, 'framework', NULL,
                 'note', 'PCI DSS 3.2.1 ref; not matched to PCI DSS 4.0 (no cross-version matching)')
        ELSE r END ORDER BY ord), '[]'::jsonb)
    FROM jsonb_array_elements(t.framework_refs) WITH ORDINALITY AS e(r, ord))
WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(t.framework_refs) r WHERE r->>'standard' ILIKE 'PCI%');
