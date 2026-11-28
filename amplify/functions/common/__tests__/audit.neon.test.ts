/**
 * Audit trail against real Neon (DEV branch from .env.local). Skipped without DATABASE_URL.
 * Writes only to the dedicated 'vitest-audit' tenant chain (append-only by design, so rows accumulate).
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { neon } from '@neondatabase/serverless';
import { appendAudit, verifyChain, canonicalJson, verifyRows, chainHash, GENESIS } from '../audit';
if (!process.env.DATABASE_URL && existsSync('.env.local')) {
    for (const line of readFileSync('.env.local', 'utf8').split('\n')) {
        const m = line.match(/^\s*([A-Z_]+)\s*=\s*"?([^"]*)"?\s*$/);
        if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
    }
}
const url = process.env.DATABASE_URL;
const TENANT = 'vitest-audit';

describe('audit chain (pure)', () => {
    it('canonical JSON is key-order independent', () => {
        expect(canonicalJson({ b: 1, a: { d: [1, undefined], c: 'x' } })).toBe(canonicalJson({ a: { c: 'x', d: [1, null] }, b: 1 }));
    });
    it('detects tampering with a body or a removed row', () => {
        const h1 = chainHash(GENESIS, 'one'), h2 = chainHash(h1, 'two');
        const rows = [{ seq: 1, body: 'one', prev_hash: GENESIS, hash: h1 }, { seq: 2, body: 'two', prev_hash: h1, hash: h2 }];
        expect(verifyRows(rows).ok).toBe(true);
        expect(verifyRows([rows[0], { ...rows[1], body: 'TWO' }]).brokenSeq).toBe(2);
        expect(verifyRows([rows[1]]).reason).toBe('prev_hash mismatch');
    });
});

describe.skipIf(!url)('audit chain (Neon)', () => {
    const sql = neon(url!) as any;

    it('appends verifiable events and blocks UPDATE/DELETE', async () => {
        await sql`INSERT INTO tenant (id, name) VALUES (${TENANT}, 'Vitest audit') ON CONFLICT DO NOTHING`;
        await appendAudit(sql, { tenantId: TENANT, actor: 'vitest', action: 'test.event', entityType: 'test', entityId: 'a', data: { n: 1 } });
        await appendAudit(sql, { tenantId: TENANT, actor: 'vitest', action: 'test.event', entityType: 'test', entityId: 'b', data: { n: 2 } });
        const v = await verifyChain(sql, TENANT);
        expect(v.ok).toBe(true);
        expect(v.count).toBeGreaterThanOrEqual(2);
        await expect(sql`UPDATE audit_event SET actor = 'evil' WHERE tenant_id = ${TENANT}`).rejects.toThrow(/append-only/i);
        await expect(sql`DELETE FROM audit_event WHERE tenant_id = ${TENANT}`).rejects.toThrow(/append-only/i);
    });
});
