#!/usr/bin/env bash
# Deployed E2E for the platform: chat pipeline (Cedar layer, verifier, audit) + policyApi actions.
set -uo pipefail
export AWS_PROFILE=${AWS_PROFILE:-AdministratorAccess-520477993393} AWS_REGION=us-east-1
cd "$(dirname "$0")/.."
fn() { aws lambda list-functions --query "Functions[].FunctionName" --output text | tr '\t' '\n' | grep -i -- "${FN_FILTER:-policypal-fred-san}" | grep -i "$1" | head -1; }
CHAT=$(fn chatlambda); API=$(fn policyapilambda)
echo "chat=$CHAT api=$API"
pass=0; fail=0
check() { local b; b=$(echo "$2" | jq -r 'if type=="string" then . else tojson end' 2>/dev/null || echo "$2"); if echo "$b" | grep -q "$3"; then echo "PASS $1"; pass=$((pass+1)); else echo "FAIL $1 :: $(echo "$2" | head -c 300)"; fail=$((fail+1)); fi; }

invoke() { # fn payload
  aws lambda invoke --function-name "$1" --cli-binary-format raw-in-base64-out --payload "$2" /tmp/pp-out.json >/dev/null; cat /tmp/pp-out.json; }
api() { invoke "$API" "{\"arguments\":{\"action\":\"$1\",\"payload\":$(jq -Rn --arg p "$2" '$p')},\"identity\":{\"sub\":\"e2e-admin\",\"groups\":[\"Admins\"]}}"; }

Q="E2E-$(date +%s): What happens to unused vacation hours at year end?"
OUT=$(invoke "$CHAT" "{\"arguments\":{\"message\":\"$Q\"},\"identity\":{\"sub\":\"e2e-lambda-test\",\"groups\":[\"Admins\"]}}")
echo "chat: $(echo "$OUT" | head -c 500)"
check "chat answers with clause citations" "$OUT" '"clauseId":"'
check "chat returns confidence" "$OUT" '"confidence":'

aws logs tail "/aws/lambda/$CHAT" --since 3m 2>/dev/null | grep -o -E "engine[^,]*|cedar[^ ]*|ts-mirror" | sort -u | head -3

check "library.listDocuments" "$(api library.listDocuments '{}')" '"ok":true'
DOC=$(api library.listDocuments '{}' | jq -r 'fromjson? // . | .data[0].id')
VER=$(api library.getDocument "{\"documentId\":\"$DOC\"}" | jq -r 'fromjson? // . | .data.versions[0].id')
check "library.getVersionTree" "$(api library.getVersionTree "{\"versionId\":\"$VER\"}")" '"clauseId"'
check "library.exportAkn" "$(api library.exportAkn "{\"versionId\":\"$VER\"}")" 'akomaNtoso'
check "governance.listFrameworks" "$(api governance.listFrameworks '{}')" 'nist-800-53r5'
check "governance.coverage" "$(api governance.coverage '{"frameworkKey":"scf"}')" '"covered"'
check "governance.exportOscal" "$(api governance.exportOscal '{"frameworkKey":"scf"}')" 'component-definition'
check "escalations.auditLog" "$(api escalations.auditLog '{"limit":3}')" '"ok":true'
check "rules.evaluate" "$(api rules.evaluate '{"facts":{"jurisdiction":"US-CA","hoursWorked":9.5,"tenureMonths":36,"remoteDaysPerWeek":3}}')" 'overtime'
check "lifecycle.listConflicts" "$(api lifecycle.listConflicts '{}')" '"ok":true'

Q="$Q" npx tsx --env-file=${E2E_ENV_FILE:-.env.production.local} scripts/verify-audit.ts >/tmp/pp-audit.txt 2>&1; A=$(cat /tmp/pp-audit.txt)
check "chat audit row in Neon" "$A" 'PASS'
echo "RESULT: $pass passed, $fail failed"
