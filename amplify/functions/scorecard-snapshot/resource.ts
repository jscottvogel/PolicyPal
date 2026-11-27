import { defineFunction, secret } from '@aws-amplify/backend';

/** Nightly compliance scorecard snapshot (feeds the trend chart) + tone re-evaluation sweep. */
export const scorecardSnapshotFunction = defineFunction({
    name: 'scorecard-snapshot',
    entry: './handler.ts',
    schedule: 'every day',
    environment: {
        DATABASE_URL: secret('DATABASE_URL'),
    },
    timeoutSeconds: 900,
    memoryMB: 512,
});
