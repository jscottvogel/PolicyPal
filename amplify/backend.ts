import { defineBackend } from '@aws-amplify/backend';
import { auth } from './auth/resource';
import { data } from './data/resource';
import { storage } from './storage/resource';
import { chatFunction } from './functions/chat/resource';
import { syncFunction } from './functions/sync/resource';
import { checkIndexFunction } from './functions/check-index/resource';
import { apiFunction } from './functions/api/resource';
import { scorecardSnapshotFunction } from './functions/scorecard-snapshot/resource';

const backend = defineBackend({
  auth,
  data,
  storage,
  chatFunction,
  syncFunction,
  checkIndexFunction,
  apiFunction,
  scorecardSnapshotFunction,
});

import { PolicyStatement, Effect } from 'aws-cdk-lib/aws-iam';
import { CfnFunction, Function as LambdaFunction } from 'aws-cdk-lib/aws-lambda';
import { Stack } from 'aws-cdk-lib';

const syncLambda = backend.syncFunction.resources.lambda as LambdaFunction;
const chatLambda = backend.chatFunction.resources.lambda as LambdaFunction;
const checkIndexLambda = backend.checkIndexFunction.resources.lambda as LambdaFunction;

// --- Least-privilege Bedrock: only the models we call (MODEL_ID inference profile + Titan embeddings). ---
// Cross-region inference profiles (us.*) need the profile ARN plus the underlying foundation model in every routed region.
const LLM_PROFILE = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const LLM_MODEL = LLM_PROFILE.replace(/^us\./, '');
const EMBED_MODELS = ['amazon.titan-embed-text-v1', 'amazon.titan-embed-text-v2:0'];
const bedrockPolicy = (fn: LambdaFunction) => {
  const account = Stack.of(fn).account;
  return new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
    resources: [
      `arn:aws:bedrock:*:${account}:inference-profile/${LLM_PROFILE}`,
      `arn:aws:bedrock:*::foundation-model/${LLM_MODEL}`,
      ...EMBED_MODELS.map((m) => `arn:aws:bedrock:*::foundation-model/${m}`),
    ],
  });
};

// Permissions for Chat
chatLambda.addToRolePolicy(bedrockPolicy(chatLambda));

// Enable X-Ray Tracing for Chat
const chatCfn = chatLambda.node.defaultChild as CfnFunction;
chatCfn.tracingConfig = {
  mode: 'Active',
};

// Permissions for Sync (embeddings for synced drafts)
syncLambda.addToRolePolicy(bedrockPolicy(syncLambda));

// --- Access to S3 for Manual RAG ---
const bucket = backend.storage.resources.bucket;

// Grant read/write to Sync (to read policies and write index)
bucket.grantReadWrite(syncLambda);
syncLambda.addEnvironment('BUCKET_NAME', bucket.bucketName);

// Grant read to Chat (to read index and policies)
bucket.grantRead(chatLambda);
chatLambda.addEnvironment('BUCKET_NAME', bucket.bucketName);

// Grant read to Check Index
bucket.grantRead(checkIndexLambda);
checkIndexLambda.addEnvironment('BUCKET_NAME', bucket.bucketName);

// Platform API (library, lifecycle, governance, escalations, rules)
const apiLambda = backend.apiFunction.resources.lambda as LambdaFunction;
apiLambda.addToRolePolicy(bedrockPolicy(apiLambda));
bucket.grantReadWrite(apiLambda);
apiLambda.addEnvironment('BUCKET_NAME', bucket.bucketName);
apiLambda.addEnvironment('CEDAR_STRICT', '1');

// Nightly tone re-evaluation sweep calls Bedrock.
const scorecardLambda = backend.scorecardSnapshotFunction.resources.lambda as LambdaFunction;
scorecardLambda.addToRolePolicy(bedrockPolicy(scorecardLambda));

// --- Cedar WASM layer for ABAC in chat (see common/authz/index.ts) ---
// The nodejs build reads cedar_wasm_bg.wasm from its own dir, so it can't be
// esbuild-bundled; ship the package verbatim at /opt/nodejs/node_modules.
import { LayerVersion, Code, Runtime } from 'aws-cdk-lib/aws-lambda';
import { cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const cedarPkgDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '@cedar-policy', 'cedar-wasm');
const cedarLayer = new LayerVersion(chatLambda.stack, 'CedarWasmLayer', {
  description: '@cedar-policy/cedar-wasm for PolicyPal ABAC',
  compatibleRuntimes: [Runtime.NODEJS_20_X, Runtime.NODEJS_22_X],
  code: Code.fromAsset(cedarPkgDir, {
    bundling: {
      image: Runtime.NODEJS_20_X.bundlingImage,
      local: {
        tryBundle(outputDir: string) {
          cpSync(cedarPkgDir, join(outputDir, 'nodejs', 'node_modules', '@cedar-policy', 'cedar-wasm'), { recursive: true });
          return true;
        },
      },
    },
  }),
});
chatLambda.addLayers(cedarLayer);
chatLambda.addEnvironment('CEDAR_WASM_MODULE', '/opt/nodejs/node_modules/@cedar-policy/cedar-wasm/nodejs/cedar_wasm.js');
// Fail closed: if the Cedar engine can't load, deny instead of falling back to the TS mirror.
chatLambda.addEnvironment('CEDAR_STRICT', '1');

// --- Observability & cost controls (R3b) ---
// Alarms on api/chat: any errors or throttles in 5 min, and p95 duration above 80% of the timeout.
// Notifications go to an SNS topic; an email subscription is added only when ALERT_EMAIL is set at synth time.
import { Duration } from 'aws-cdk-lib';
import { Alarm, ComparisonOperator, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';

const opsStack = apiLambda.stack;
const alertTopic = new Topic(opsStack, 'PolicyPalAlerts', { displayName: 'PolicyPal alerts' });
if (process.env.ALERT_EMAIL) alertTopic.addSubscription(new EmailSubscription(process.env.ALERT_EMAIL));
const alarmAction = new SnsAction(alertTopic);
const watched: Array<[string, LambdaFunction, number]> = [['Api', apiLambda, 120], ['Chat', chatLambda, 90]];
for (const [name, fn, timeoutSec] of watched) {
  const period = Duration.minutes(5);
  const alarms = [
    new Alarm(Stack.of(fn), `${name}Errors`, {
      metric: fn.metricErrors({ period, statistic: 'Sum' }), threshold: 0, evaluationPeriods: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD, treatMissingData: TreatMissingData.NOT_BREACHING,
      alarmDescription: `${name} Lambda errors > 0 in 5 minutes`,
    }),
    new Alarm(Stack.of(fn), `${name}Throttles`, {
      metric: fn.metricThrottles({ period, statistic: 'Sum' }), threshold: 0, evaluationPeriods: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD, treatMissingData: TreatMissingData.NOT_BREACHING,
      alarmDescription: `${name} Lambda throttles > 0 in 5 minutes`,
    }),
    new Alarm(Stack.of(fn), `${name}DurationP95`, {
      metric: fn.metricDuration({ period, statistic: 'p95' }), threshold: timeoutSec * 1000 * 0.8, evaluationPeriods: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD, treatMissingData: TreatMissingData.NOT_BREACHING,
      alarmDescription: `${name} Lambda p95 duration > 80% of ${timeoutSec}s timeout`,
    }),
  ];
  alarms.forEach((a) => a.addAlarmAction(alarmAction));
}
// Monthly cost budget ($25, override with BUDGET_USD) notifying the alert topic at 80% actual / 100% forecast.
new CfnBudget(opsStack, 'PolicyPalMonthlyBudget', {
  budget: { budgetType: 'COST', timeUnit: 'MONTHLY', budgetLimit: { amount: Number(process.env.BUDGET_USD ?? 25), unit: 'USD' } },
  notificationsWithSubscribers: [
    { notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold: 80, thresholdType: 'PERCENTAGE' },
      subscribers: [{ subscriptionType: 'SNS', address: alertTopic.topicArn }] },
    { notification: { notificationType: 'FORECASTED', comparisonOperator: 'GREATER_THAN', threshold: 100, thresholdType: 'PERCENTAGE' },
      subscribers: [{ subscriptionType: 'SNS', address: alertTopic.topicArn }] },
  ],
});
// AWS Budgets must be allowed to publish to the topic.
import { ServicePrincipal } from 'aws-cdk-lib/aws-iam';
alertTopic.addToResourcePolicy(new PolicyStatement({
  actions: ['sns:Publish'], principals: [new ServicePrincipal('budgets.amazonaws.com')], resources: [alertTopic.topicArn],
}));
