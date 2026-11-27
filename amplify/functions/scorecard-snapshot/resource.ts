import { defineFunction, secret } from '@aws-amplify/backend';

/** Nightly compliance scorecard snapshot (feeds the trend chart). */
export const scorecardSnapshotFunction = defineFunction({
    name: 'scorecard-snapshot',
    entry: './handler.ts',
    schedule: 'every day',
    environment: {
        DATABASE_URL: secret('DATABASE_URL'),
    },
    timeoutSeconds: 120,
});
