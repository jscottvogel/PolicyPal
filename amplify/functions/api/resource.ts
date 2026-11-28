import { defineFunction, secret } from '@aws-amplify/backend';

export const apiFunction = defineFunction({
    name: 'policy-api',
    entry: './handler.ts',
    environment: {
        DATABASE_URL: secret('DATABASE_URL'),
        PSEUDONYM_SALT: secret('PSEUDONYM_SALT'),
        MODEL_ID: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    },
    timeoutSeconds: 120,
    memoryMB: 1024,
});
