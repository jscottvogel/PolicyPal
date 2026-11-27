# PolicyPal Platform — Build Contract

Shared contract for all build workstreams. **Do not edit files owned by another workstream.**

## Fixed foundation (owned by lead — do not modify)
- Schema: `amplify/db/migrations/002_platform.sql` (already applied to Neon). If you need schema changes, add a NEW migration `amplify/db/migrations/0NN_<workstream>_*.sql` (W1=003, W2=004, W3=005, W4=006) and run `npm run db:migrate`.
- `amplify/data/resource.ts`, `amplify/backend.ts`, `amplify/functions/api/handler.ts`, `amplify/functions/api/types.ts`, `amplify/functions/common/db.ts` (`getSql()` Neon HTTP tagged template; `sql.query(text, params)` for dynamic SQL), `amplify/functions/common/llm.ts` (`complete`, `completeJson`), `amplify/functions/common/vector-utils.ts` (`generateEmbedding` -> 1536-d Titan v1).
- Deps already installed: unified, remark-parse, remark-gfm, remark-stringify, mdast-util-to-string, @cedar-policy/cedar-wasm, json-logic-js, exceljs, diff, @tiptap/react, @tiptap/starter-kit, @tiptap/pm, @tiptap/html. Do NOT run `npm install`; ask the lead if you need another package.
- Env for local scripts/tests: `.env.local` (DATABASE_URL pooled, DATABASE_URL_UNPOOLED direct). Run TS scripts with `npx tsx --env-file=.env.local <file>`. AWS profile for Bedrock in local scripts: `AWS_PROFILE=AdministratorAccess-520477993393 AWS_REGION=us-east-1`.
- Model: `us.anthropic.claude-haiku-4-5-20251001-v1:0` via `common/llm.ts`.

## API transport
GraphQL `policyQuery(action, payload)` / `policyMutation(action, payload)` -> AWSJSON string `{ok:true,data}` | `{ok:false,error}`.
Each domain module `amplify/functions/api/actions/<domain>.ts` exports `actions: Record<string, ActionHandler>` with keys `"<domain>.<verb>"`. `ctx = {userId, email, groups, isAdmin}`; use `requireAdmin(ctx)` for write ops.
Frontend helper (W4 owns): `src/lib/api.js` -> `callApi(action, payload, {mutation})`.

## Actions (names are the contract)
| Action | Owner | Payload -> Data |
|---|---|---|
| library.listDocuments | W1 | {} -> [{id,title,slug,department,jurisdictions,currentVersion:{id,versionLabel,status,effectiveFrom},versionCount,clauseCount}] |
| library.getDocument | W1 | {documentId} -> {document, versions:[...]} |
| library.getVersionTree | W1 | {versionId} -> {version, clauses:[{clauseId,clauseVersionId,parentClauseId,eid,num,heading,text,nodeType,depth,ordinal,modality,applicability,controls:[{framework,ref}],edges:[{type,dstClauseId,dstEid}]}]} |
| library.getClauseHistory | W1 | {clauseId} -> [{clauseVersionId,versionLabel,status,effectiveFrom,effectiveTo,text,contentHash}] |
| library.clausesAsOf | W1 | {documentId, asOf} -> same shape as getVersionTree.clauses |
| library.exportAkn | W1 | {versionId} -> {xml} |
| library.importMarkdown | W1 | {title, markdown, versionLabel, effectiveFrom?, department?, jurisdictions?} -> {documentId, versionId, clauseCount} (creates draft) |
| library.graph | W1 | {documentId?} -> {nodes:[{id,label,docTitle}],edges:[{source,target,type}]} |
| lifecycle.createDraft | W4 | {documentId, fromVersionId?, versionLabel} -> {versionId} |
| lifecycle.saveDraft | W4 | {versionId, prosemirror, markdown} -> {clauseCount} (re-parses into clause_version rows, preserving clause ids) |
| lifecycle.submit / approve / reject / publish / retire | W4 | {versionId, comment?, effectiveFrom?} -> {status} (writes version_event; publish sets effective dates, closes prior published version's effective_to, recomputes embeddings, SUPERSEDES edges) |
| lifecycle.diff | W4 | {fromVersionId, toVersionId} -> [{clauseId,eid,change:'added'|'removed'|'modified'|'unchanged',before,after}] |
| lifecycle.events | W4 | {versionId} -> [...] |
| lifecycle.detectConflicts | W4 | {documentId?} -> {findings:n} |
| lifecycle.listConflicts / resolveConflict | W4 | ... |
| governance.listFrameworks | W3 | {} -> [{id,key,name,version,controlCount}] |
| governance.listControls | W3 | {frameworkKey, search?, limit?, offset?} -> [{id,ref,title,family,mappedClauseCount}] |
| governance.mapClause / unmapClause | W3 | {clauseId, controlId, rationale?} -> {} |
| governance.suggestMappings | W3 | {clauseId} -> [{controlId,ref,title,framework,score}] (vector/keyword similarity) |
| governance.coverage | W3 | {frameworkKey} -> {total,covered,families:[{family,total,covered}],gaps:[{ref,title}]} (SCF crosswalk counts) |
| governance.exportOscal | W3 | {frameworkKey} -> {json} (OSCAL 1.1.2 component-definition) |
| governance.importOscalCatalog | W3 | {url? , json?} -> {frameworkKey, controls} |
| escalations.list / get / update | W2 | {status?} / {id} / {id,status,assignee,resolution} |
| escalations.create | W2 | {question, reason, qaId?} -> {id} (user-initiated "talk to HR") |
| escalations.auditLog | W2 | {limit} -> qa_audit_log rows |
| profile.get / profile.upsert | W2 | {} / {role,department,jurisdiction,hireDate} (self; admin may pass userId) |
| rules.list / upsert / delete / evaluate | W4 | evaluate: {facts} -> [{rule,decision,message,clauseId}] via json-logic-js |

## Chat (W2) — `amplify/functions/chat/handler.ts`
Args `{message, asOf?, forceRefresh?}`. Pipeline: profile -> Cedar ABAC filter -> hybrid (ts_rank_cd + pgvector) RRF over `clauses_as_of(asOf)` -> 1-hop REFERENCES/EXCEPTION_TO expansion -> Bedrock answer with [n] citations -> NLI verifier -> escalate if confidence < 0.6 or contradiction -> qa_audit_log. Returns ChatResponse (see data/resource.ts).

## Ingest (W1) — `amplify/functions/sync/handler.ts`
PDF in S3 `public/` -> text -> markdown-ish -> MDAST -> clause tree -> policy_document + policy_version (status `published`, effective_from = today unless set) + clause/clause_version with embeddings + REFERENCES edges. Re-ingesting a changed file creates a new version, re-using clause ids by eid/content similarity. Keep `getIndexedFiles` (check-index) working by reading `policy_document.source_path` (W1 may edit check-index handler + resource to add DATABASE_URL secret).
