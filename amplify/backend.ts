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
