import './global-polyfill';
import type { Schema } from '../../data/resource';
import { S3Client, ListObjectsV2Command, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSql } from '../common/db';
import { ingestFileBuffer } from '../common/clause-store';

const s3 = new S3Client({ region: process.env.AWS_REGION });
const BUCKET_NAME = process.env.BUCKET_NAME;
const SUPPORTED = /\.(pdf|md|markdown|txt)$/i;

const streamToBuffer = async (stream: any): Promise<Buffer> =>
    new Promise((resolve, reject) => {
        const chunks: any[] = [];
        stream.on('data', (chunk: any) => chunks.push(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(Buffer.concat(chunks)));
    });

/**
 * Ingests policy files under S3 `public/` into Neon as clause-structured, published
 * policy versions (see common/clause-store.ingestFileBuffer). Unchanged files are skipped
 * by source hash; changed files become a new version re-using clause ids.
 * `clear` deletes all documents ingested from `public/`.
 */
export const handler: Schema['sync']['functionHandler'] = async (event) => {
    const { filePath, clear } = event.arguments;
    console.log('Starting Sync Mutation:', { filePath, clear });
    const sql = getSql();

    if (clear) {
        try {
            const rows = (await sql.query(`DELETE FROM policy_document WHERE source_path LIKE 'public/%' RETURNING id`)) as any[];
            return { success: true, message: `Index cleared successfully (${rows.length} documents removed).` };
        } catch (e: any) {
            console.error('Failed to clear index:', e);
            return { success: false, message: 'Failed to clear index: ' + e.message };
        }
    }
    if (!BUCKET_NAME) return { success: false, message: 'BUCKET_NAME env var missing.' };

    try {
        const keys: string[] = [];
        let token: string | undefined;
        do {
            const res = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET_NAME, Prefix: 'public/', ContinuationToken: token }));
            for (const o of res.Contents ?? []) if (o.Key && SUPPORTED.test(o.Key)) keys.push(o.Key);
            token = res.IsTruncated ? res.NextContinuationToken : undefined;
        } while (token);

        const targets = filePath ? keys.filter((k) => k === filePath) : keys;
        if (!targets.length) return { success: true, message: 'No files found.' };

        const today = new Date().toISOString().slice(0, 10);
        let processed = 0, skipped = 0, clauses = 0;
        const errors: string[] = [];
        for (const key of targets) {
            try {
                const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
                const buffer = await streamToBuffer(obj.Body);
                const r = await ingestFileBuffer(sql, { sourcePath: key, buffer: new Uint8Array(buffer), effectiveFrom: today });
                if (r.skipped) skipped++;
                else { processed++; clauses += r.clauseCount; }
                console.log(`${key}: ${r.outcome} (${r.clauseCount} clauses, version ${r.versionId})`);
            } catch (err: any) {
                console.error(`Error processing file ${key}:`, err);
                errors.push(`${key}: ${err.message}`);
            }
        }
        const msg = processed
            ? `Sync complete. Processed ${processed} files (${clauses} clauses), ${skipped} unchanged.`
            : 'Sync complete. No modifications.';
        return { success: errors.length === 0, message: errors.length ? `${msg} Errors: ${errors.join('; ')}` : msg };
    } catch (error: any) {
        console.error('Sync Failed:', error);
        return { success: false, message: 'Failed to sync. Check logs.' };
    }
};
