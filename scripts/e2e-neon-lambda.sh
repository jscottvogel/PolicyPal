#!/usr/bin/env bash
# E2E: upload policy -> sync Lambda -> chat Lambda -> verify qa_audit_log row in Neon.
set -euo pipefail
export AWS_PROFILE=${AWS_PROFILE:-AdministratorAccess-520477993393} AWS_REGION=us-east-1
cd "$(dirname "$0")/.."
BUCKET=$(node -e "console.log(require('./amplify_outputs.json').storage.bucket_name)")
fn() { aws lambda list-functions --query "Functions[?contains(FunctionName,'policypal-fred-sandbox') && contains(FunctionName,'$1')].FunctionName" --output text; }
SYNC=$(fn synclambda); CHAT=$(fn chatlambda)
echo "bucket=$BUCKET sync=$SYNC chat=$CHAT"

aws s3 cp vacation.pdf "s3://$BUCKET/public/vacation.pdf" --only-show-errors
aws lambda invoke --function-name "$SYNC" --cli-binary-format raw-in-base64-out \
  --payload '{"arguments":{}}' /tmp/sync-out.json >/dev/null; echo "sync: $(cat /tmp/sync-out.json)"

Q="E2E-$(date +%s): How many vacation days do employees get?"
aws lambda invoke --function-name "$CHAT" --cli-binary-format raw-in-base64-out \
  --payload "{\"arguments\":{\"message\":\"$Q\"},\"identity\":{\"sub\":\"e2e-lambda-test\"}}" /tmp/chat-out.json >/dev/null
echo "chat: $(head -c 400 /tmp/chat-out.json)"

Q="$Q" npx tsx --env-file=.env.local scripts/verify-audit.ts
