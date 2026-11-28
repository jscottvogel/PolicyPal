import './global-polyfill';
import type { Schema } from '../../data/resource';
import { S3Client, ListObjectsV2Command, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSql } from '../common/db';
import { ingestFileBuffer } from '../common/clause-store';
import { groupsFromIdentity, isAdminGroups } from '../api/types';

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
 * Ingests policy files under S3 `public/` into Neon as clause-structured DRAFT policy versions
 * (no effective date, no supersede) so every synced change goes through review before publication.
 * Unchanged files are skipped by source hash; changed files become a new draft re-using clause ids.
 * `clear` soft-archives the documents ingested from `public/` (sets policy_document.archived_at); nothing
 * is ever deleted, so versions and approval history survive. Admins only (AppSync auth + re-checked here).
 */
export const handler: Schema['sync']['functionHandler'] = async (event) => {
    const { filePath, clear } = event.arguments;
    const groups = groupsFromIdentity((event as any).identity);
    if (!isAdminGroups(groups)) {
        console.warn('Sync rejected: caller is not in Admins', { sub: (event as any).identity?.sub });
        return { success: false, message: 'Forbidden: admin only' };
    }
    const actor = (event as any).identity?.claims?.email ?? (event as any).identity?.sub ?? 'sync';
    console.log('Starting Sync Mutation:', { filePath, clear, actor });
    const sql = getSql();

    if (clear) {
        try {
            const rows = (await sql.query(
                `UPDATE policy_document SET archived_at = now(), archived_by = $2
                 WHERE source_path LIKE 'public/%' AND archived_at IS NULL AND ($1::text IS NULL OR source_path = $1)
                 RETURNING id`, [filePath ?? null, actor])) as any[];
            return { success: true, message: `Archived ${rows.length} documents (nothing deleted; restore from the Policies page).` };
        } catch (e: any) {
            console.error('Failed to archive index:', e);
            return { success: false, message: 'Failed to archive documents. Check logs.' };
        }
    }
    if (!BUCKET_NAME) { console.error('BUCKET_NAME env var missing'); return { success: false, message: 'Sync is not configured. Check logs.' }; }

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

        let processed = 0, skipped = 0, clauses = 0;
        const errors: string[] = [];
        for (const key of targets) {
            try {
                const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
                const buffer = await streamToBuffer(obj.Body);
                const r = await ingestFileBuffer(sql, { sourcePath: key, buffer: new Uint8Array(buffer), status: 'draft', effectiveFrom: null, createdBy: actor });
                if (r.skipped) skipped++;
                else { processed++; clauses += r.clauseCount; }
                console.log(`${key}: ${r.outcome} (${r.clauseCount} clauses, draft version ${r.versionId})`);
            } catch (err: any) {
                console.error(`Error processing file ${key}:`, err);
                errors.push(key.replace(/^public\//, ''));
            }
        }
        const msg = processed
            ? `Sync complete. ${processed} files imported as drafts for review (${clauses} clauses), ${skipped} unchanged.`
            : 'Sync complete. No modifications.';
        return { success: errors.length === 0, message: errors.length ? `${msg} Failed: ${errors.join(', ')} (see logs).` : msg };
    } catch (error: any) {
        console.error('Sync Failed:', error);
        return { success: false, message: 'Failed to sync. Check logs.' };
    }
};
