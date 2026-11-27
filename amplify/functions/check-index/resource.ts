import { defineFunction, secret } from '@aws-amplify/backend';

export const checkIndexFunction = defineFunction({
    name: 'check-index',
    entry: './handler.ts',
    environment: {
        DATABASE_URL: secret('DATABASE_URL'),
    },
    timeoutSeconds: 30,
});
