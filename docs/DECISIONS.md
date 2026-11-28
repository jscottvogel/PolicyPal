# Decisions log

Decisions made autonomously while implementing R1 "Trust and integrity" + the multi-tenant foundation
(user was away). Each bullet is a decision with its rationale; revisit any of them freely.

## Separation of duties, audit trail, overrides, tenancy (R1)

**Separation of duties**
- The author (`created_by`, matched on user id or email, case-insensitive) and the submitter of a version can never approve it (`workflow.transition approve`) or decide any of its review tasks (`decideReview`). Error text starts with `Forbidden: separation of duties`.
- `review_setting.allow_self_approval` defaults to **false**. Admins can turn it on, but it is a "control-weakening" setting: a reason is required, the change is audited, every self-approval is tagged `self-approval` in the version event + audit data, and the scorecard shows a warning.
- Role gates: `submit` = admin, document owner, or draft author. `reject` = admin or an assignee of an active review task. `approve`/`publish`/`retire` = admin.
- Admins acting on an *unassigned* task slot is still allowed (existing behaviour: "unassigned slots can be decided by any admin"), but SoD still applies to them.

**Second-admin overrides**
- New `override_request` table (migration 012). Kinds: `approve_over_chain`, `chain_override`, `waive_ai_stages`, `sensitivity_downgrade`, `backdate`.
- Flow: admin A `overrides.request {kind, versionId|documentId|requestId, params, reason}` → a *different* admin B `overrides.decide {id, decision}` → A (or anyone admin) performs the action passing `overrideId`/`overrideIds`; the override is consumed exactly once (`status=consumed`), checked for kind + target match, and params win (e.g. the chain stages / tier / backdate date approved by B are what is applied, not what the client sends later).
- The old single-admin `override` / `overrideReason` free-text paths are rejected with a message explaining the new flow.
- Raising sensitivity or clearing an override that raises it needs no second admin (it strengthens controls); lowering it does.
- UI: `src/components/Overrides/OverridePanel.jsx` — request box embedded where each override is used (submit modal, chain override modal, sensitivity panel) and a pending queue on the Reviews admin page.

**Effective dates**
- `effectiveFrom` must be `YYYY-MM-DD` and not in the past unless a `backdate` override for that exact date is consumed. Publishing never backdates: if the requested date passed while in review, the version becomes effective today.

**Audit trail**
- `audit_event` (migration 012) is an append-only, per-tenant SHA-256 hash chain: `hash = sha256(prev_hash || '\n' || canonical_json_body)`, genesis `GENESIS`. UPDATE/DELETE/TRUNCATE are blocked by triggers (`append-only` error). Unique `(tenant_id, prev_hash)` prevents forks; writers take a per-tenant advisory xact lock and retry on conflict.
- Canonical JSON (sorted keys) is computed in Node; the hash is computed in Postgres (pgcrypto) so concurrent writers chain on the true head. `audit.verify` recomputes it in Node.
- Recorded: version transitions, review decisions, override request/decide/consume/cancel, settings changes, sensitivity/owner changes, mapping approve/reject (by the coverage work).
- `version_event` stays as the user-facing lifecycle log; every row written via `recordVersionEvent` is mirrored into the hash chain.
- The chain is tamper-*evident*, not tamper-proof against a DB superuser (who can disable triggers). Periodic external anchoring (e.g. publishing the head hash) is a follow-up.

**Transactions**
- Multi-statement workflow steps (transition, decideReview, chain override) run in an interactive transaction (`withTx`, Neon Pool over WebSocket) so a failure part way leaves nothing half-written; audit appends happen in the same transaction.

**Multi-tenant foundation**
- `tenant` table with a `'default'` tenant; `tenant_id text NOT NULL DEFAULT 'default' REFERENCES tenant(id)` added (migration 014) to tenant-owned tables. Per-tenant config tables get composite keys including `tenant_id`.
- Reference catalogs (frameworks, controls, crosswalks, templates) remain **global**.
- Tenant comes from the Cognito `custom:tenant_id` claim when present, else `'default'`. API actions in the workflow/review/settings/audit modules filter by tenant; remaining modules rely on the default tenant until R2 (full RLS / per-tenant isolation is a follow-up).
- Neon DEV branch only was migrated (`.env.local`). Production (`.env.production.local`) was not touched — run `npm run db:migrate` against prod yourself (migrations 011–014).

## Coverage, PCI, OSCAL (R1)

- Existing mappings migrated honestly to `status='proposed'` (seed -> method `seed`, suggested -> `ai`, others `manual`); nothing counts until a second admin approves.
- Approval pins `content_hash_at_approval` to the in-force clause hash; a changed clause makes the mapping "needs revalidation" (not counted, shown in the queue).
- Headline = Direct coverage only; crosswalk-derived coverage reported separately as "indicative — needs validation".
- `catalog_complete` true only for scf and nist-800-53r5 (and importers that load full catalogs); partial catalogs show counts, no %.
- PCI DSS 3.2.1 template refs are never matched to pci-dss-4 controls; raw refs are kept with `mapped:false`; 013 deletes previously cross-version rows.
- OSCAL export: approved+current mappings only, token-safe control ids, UUIDv5 (sha1) stable ids, SCF CC BY-ND / template CC BY-SA attribution, labelled policy-documented (not implementation evidence).
