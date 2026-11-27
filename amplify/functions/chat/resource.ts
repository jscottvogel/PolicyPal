import { defineFunction, secret } from '@aws-amplify/backend';

export const chatFunction = defineFunction({
    name: 'chat',
    entry: './handler.ts',
    environment: {
        MODEL_ID: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
        // Neon pooled connection string; set with: npx ampx sandbox secret set DATABASE_URL
        DATABASE_URL: secret('DATABASE_URL'),
    },
    timeoutSeconds: 90,
    memoryMB: 1024,
});
