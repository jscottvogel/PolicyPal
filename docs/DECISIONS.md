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

## HR essentials (R2)

Migration `015_r2_hr_essentials.sql` (additive, applied to the Neon DEV branch only). Every new table has `tenant_id`, and every query filters on it.

**Chat privacy**
- Before first use, a modal shows: what gets logged, the retention period (read live from `qa_retention_days`, default 90), who can see logs, and the HR contact / ethics hotline. A "Privacy & logging" link under the chat input reopens it at any time. Acceptance is stored in `chat_notice_acceptance` (user, version, retention days at the time) and recorded as a `privacy.accepted` audit event. Bumping `CHAT_NOTICE_VERSION` makes everyone accept again.
- The server enforces this too: the chat handler logs nothing and returns `noticeRequired` until the notice is accepted. Admins are exempt. If the acceptance check itself fails, chat is blocked rather than allowed.
- `qa_audit_log` still stores the real `user_id`. The HR view (`escalations.auditLog`) replaces it with a salted per-tenant pseudonym (`u_` plus 12 hex characters of sha256(PSEUDONYM_SALT, tenant, user)), except on rows tied to an escalation ticket. Set `PSEUDONYM_SALT` in production. Every log read writes a `qa_log.read` audit event (filters and row count).
- Escalation emails include only the ticket link, category, priority and reason. They never include the question or the drafted answer.

**Sensitive-topic routing**
- Keyword/regex pass first. If nothing matches, an LLM classifier runs (`completeJson`; can be turned off with the `sensitive_llm_check` setting). If the LLM fails or returns malformed output, the question is escalated as `unclassified` (fail toward escalation).
- Categories and SLAs: safety/violence is urgent (4h). Harassment, discrimination, retaliation and whistleblower/ethics are high (24h); for these the bot gives no policy answer, only an empathetic message plus contacts. Leave/medical and pay disputes are normal (72h); the policy answer is still shown below the HR message. Ordinary escalations get 120h.
- A ticket is created automatically with priority and `sla_due_at`. "My tickets" shows the employee their own tickets (`escalations.mine`). The HR queue is sorted by priority, then SLA.

**Acknowledgements**
- A campaign targets one published version plus an audience (departments, jurisdictions, roles; an empty filter means everyone; `US` also matches `US-CA`) and an optional due date.
- To acknowledge, the employee must open the full text and scroll to the end; the server checks `read_to_end_at`. Each acknowledgement stores the version's content hash at that moment. Acknowledgement is per version, so the same version across several campaigns only needs one acknowledgement.
- Reminders: the nightly scorecard-snapshot job sends in-app notifications at most every `ack_reminder_days` (default 3). HR can also send them manually. The admin dashboard shows completion, filters by status, and exports CSV (formula-injection safe; each export is audited).

**Change notices**
- Publishing requires a plain-language change summary of at least 10 characters. Auto-generated "Draft from…" / "AI draft from…" text does not count.
- `notice_period_days` (default 0, so off until HR sets it) is enforced at publish: effective date ≥ today + notice period. Only an approved `backdate` or `notice_waiver` override, approved by a second admin, bypasses it. Each publish writes a `change_notice` row and a tenant-wide notification.

**Chat answers**
- Every answer carries a disclaimer. Numeric confidence goes only to admins and HR admins (`null` for everyone else). The prompt includes the user's jurisdiction and the jurisdiction of each clause.

**HR routing / lint**
- Policies in the `hr` area at Standard tier and above get a Legal stage before final sign-off. This can be turned off with `hr_requires_legal`, which defaults to on. Optional extra role stages come from `hr_extra_review_roles` (e.g. payroll, labor_relations). AI-drafted HR policies always get Legal, at any tier, even when the generic AI stages are waived.
- The HR/legal lint checks for: NLRA overbreadth (wage/conditions discussion bans, blanket social-media or confidentiality bans), promissory language, a missing at-will / not-a-contract disclaimer (US jurisdictions only), and missing EEO and anti-retaliation statements. Findings are warnings that appear in prechecks and the reviewer panel. They do not block publishing because Legal makes that call. The seeded tone sample was rewritten so it no longer contains promissory language.

**UI**
- New: notifications bell (sidebar, polls every 60s), My Acknowledgements, My Tickets, an Acknowledgements page for HR admins (`who:'hr'`, visible to Admins and HRAdmins), a Settings → HR tab, and the chat disclaimer plus privacy footer. The frontend reads `isHrAdmin` from the Cognito groups `Admins` or `HRAdmins`; this only affects what is shown, since the server enforces access.

**Not done / follow-ups**
- `scripts/e2e-platform.sh` was not run in this session: the command permission prompt timed out. vitest (374 tests), `tsc -p amplify` and `npm run build` pass.
- Nothing committed, pushed or deployed. Production DB not migrated (run 015 against prod yourself).

## R3a: Governance (evidence and testing, exceptions, review cadence, history, central authz) — migration 016

**Evidence and testing**
- `control_implementation` is one row per (tenant, control). Its status is not_started, designed, implemented, tested or not_applicable. Only a passing `control_test` can set `tested`. A fail or partial result demotes the control to `implemented`. Tests can only be recorded against implemented or tested controls. `not_applicable` needs a justification of at least 10 characters.
- SoD: the tester can't be the implementation owner, matched by userId or email. Recording a test is admin-only. `next_due` defaults to tested_at + 365 days.
- Evidence can be a link (http/https only) or a file. File uploads use a SigV4 presigned PUT (15-minute expiry) to `tenants/<tenant>/evidence/<control>/<id>-<safeName>`, followed by `confirmUpload` (HeadObject). Downloads use a presigned GET that expires after 5 minutes. Files are capped at 25 MB, and only a set list of content types is allowed. Only admins and the control owner can add evidence. Removal is a soft delete with a reason, and it is audited.
- The nightly job warns the collector and the control owner 30 days before evidence expires (`evidence_expiring` notification, deduped).
- The scorecard has a separate `implementation` metric: implemented %, and operating-effectively % (tested, last test passed, not overdue). It is never part of the policy coverage score or `overallScore`.
- OSCAL export marks a control `implemented` only when it is tested with a current passing test, and includes tested-at / next-due props. Otherwise the existing behaviour is unchanged.

**Policy exceptions**
- Any employee can request an exception against a document or clause, scoped to themselves or their team, for at most 365 days. High and critical risk require compensating controls and approval from both the policy owner and an area reviewer. Low and medium need only the owner.
- The requester can never approve their own request, and one person can't fill two roles. Admins fill a role only when nobody is configured for it. Any rejection rejects the whole request. Admins can revoke an exception with a reason.
- An exception counts as expired once its date passes, even before the nightly sweep runs. The sweep marks it expired and warns the requester 14 days before expiry.
- Chat answers to an affected user get a "you have an approved exception" note. This is best-effort and is never added to escalated answers.

**Review cadence and owners**
- `policy_document.review_cadence_days` falls back to the tenant setting. `backup_owner_id` was added. Next due = last review of a PUBLISHED version + cadence, computed by the `policy_review_due` view.
- Fix for GRC review M7: scorecard freshness now uses each policy's own cadence, and reviews of drafts no longer count.
- Reminders go to the owner and backup owner at 30, 7 and 0 days and when overdue (deduped per bucket). `attestReview` lets the owner, backup or an admin record a "reviewed, no changes" `version_event`.
- `policies.reassignOwners` lets an admin reassign owners in bulk when someone leaves. Matching is case-insensitive on owner and backup. If the new owner would also be the backup, the backup is cleared. The action is audited.

**History**
- Every user can browse published history and see "what was in force on date X" (via `clauses_as_of`), with a redline against the current version. The text of retired or unpublished versions stays admin-only, following the existing canViewVersion rules.

**Central authz**
- `api/permissions.ts` `ACTION_CLASS` classifies every registry action as public-read, self-service, reviewer, hr-admin or admin. The handler runs `precheck` before dispatch. Unclassified actions are forbidden. `settings.set` is hr-admin; non-HR keys still need admin inside the action.
- Per-action checks stay in place (defence in depth). Tests assert the classification is complete and that employees are rejected with zero DB calls.

## R3b: People & operations (managers, i18n, HR templates, observability) — migration 017

**Managers**
- A manager is a profile with role `Manager` (set by an HR admin or HRIS sync) or an HR admin. Reporting lines live in `employee_profile.manager_id`, which only HR admins can set (`HR_ONLY_FIELDS`). Settings → Managers lets HR set it by user id.
- `team.*` actions always scope to `manager_id = caller` on the server. `team.remind` refuses users who aren't the caller's direct reports. HR admins see the page too, but only their own direct reports; the org-wide view stays in the HR campaign dashboard.
- Manager reminders are deduplicated per user, campaign and day, and audited. Team exceptions show only the caller's direct reports.
- Manager guidance is a separate `clause_audience_tag` table (audience `manager`), not a column on clause, so tags survive new versions of a clause. The guide shows only in-force published clauses (`clauses_as_of`).

**i18n**
- No dependency: `src/i18n` provides `t()`, `useI18n()` and JSON dictionaries (en, es). It falls back to English, then to the key. A parity test enforces that en and es have the same keys. The scope is employee-facing UI only; admin screens stay English.
- Language is a self-service profile field (`preferredLanguage`), cached in localStorage. The Sidebar switch persists it.
- Policy translations (`policy_version_translation`) start as AI or human drafts. Employees see only `approved` ones, always with the banner "Translation — the English version controls". Approval is refused if the English source changed since translation (source hash), and those translations show as stale. Approving the same text as the translator is allowed (HR owns the review); it is audited.
- Chat answers in the user's language via a system-prompt rule. Citations still point to the original English clauses. Canned chat messages (escalation, rate-limit, error) are localised server-side.

**HR templates**
- The 10 HR templates are PolicyPal-original text (license `PolicyPal-original`, newly allowed by the check constraint), stored in `templates/hr/*.md` with frontmatter mapping to SCF HRS controls. `scripts/import-hr-templates.ts` upserts them by `source_key = policypal-hr:<key>` and rebuilds `template_control` (direct), so instantiating a template proposes those mappings. They were imported on DEV: 10 templates, 28 mappings.
- The wording is NLRA-safe (a Section 7 savings clause), non-promissory, with at-will / not-a-contract statements and bracketed jurisdiction placeholders. Every template says it is not legal advice.

**Observability and cost**
- `common/log.ts` writes one JSON line per event (ts, level, msg, requestId, tenant, action, latencyMs, error fields).
- `common/usage.ts` records Bedrock input and output tokens per call into `llm_usage` (best-effort; a failure never breaks the call). The cost estimate uses a static price table and is labelled an estimate. In Settings → Usage, the top-users list is pseudonymised.
- Per-user chat rate limit: Postgres counter table `chat_rate_counter` with window and daily buckets (defaults 30 per 10 minutes and 300 per day; tenant settings; 0 = unlimited). It **fails open** if the DB check errors, so availability is preferred over the limit. Users who hit the limit get a friendly localised message (`rateLimited`), not an error.
- CDK: CloudWatch alarms for the api and chat Lambdas (Errors > 0 over 5 minutes, Throttles > 0, p95 Duration > 80% of the timeout) go to an SNS topic. An email subscription is added only if `ALERT_EMAIL` is set at synth time. An AWS Budgets monthly COST budget (default $25, override with `BUDGET_USD`) notifies SNS at 80% actual and 100% forecast.

**Fix**
- `#compliance?control=<id>` (notification deep link) opens the ControlDrawer, and the param is cleared when the drawer closes.
