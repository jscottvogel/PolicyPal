import { defineFunction, secret } from '@aws-amplify/backend';

export const syncFunction = defineFunction({
    name: 'sync',
    entry: './handler.ts',
    environment: {
        // KNOWLEDGE_BASE_ID and DATA_SOURCE_ID removed. Using manual S3 indexing.
        // Trigger redeploy for timeout update.
        DATABASE_URL: secret('DATABASE_URL'),
    },
    timeoutSeconds: 900,
    memoryMB: 2048,
});
