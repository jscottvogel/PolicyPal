/**
 * R3a evidence & testing: control_implementation, evidence (S3 presigned / links), control_test.
 * Readers/writers: admins; the implementation owner may view and add evidence for their controls.
 */
import { randomUUID } from 'crypto';
import { S3Client, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getSql } from '../../common/db';
import { appendAudit } from '../../common/audit';
import { notify } from '../../common/hr/hr';
import { presignS3 } from '../../common/s3-presign';
import {
    validateImplementationUpdate, assertTesterSoD, statusAfterTest, nextDueFor, evidenceKey, validateLink, validateUpload,
    optDate, isActor, operatingEffectively, TEST_RESULTS, MAX_EVIDENCE_BYTES, UPLOAD_URL_TTL, DOWNLOAD_URL_TTL,
    type ImplStatus, type TestResult,
} from '../../common/governance/implementation';
import { requireAdmin, tenantOf, UserError, type ActionContext, type ActionHandler } from '../types';

const sql = () => getSql() as any;
const who = (ctx: ActionContext) => ({ userId: ctx.userId, email: ctx.email ?? null });
const actorName = (ctx: ActionContext) => ctx.email ?? ctx.userId;
const need = (v: unknown, name: string) => {
    const s = String(v ?? '').trim();
    if (!s) throw new UserError(`${name} is required`);
    return s;
};
const bucket = () => {
    const b = process.env.BUCKET_NAME;
    if (!b) throw new UserError('Evidence storage is not configured (BUCKET_NAME)');
    return b;
};
const region = () => process.env.AWS_REGION || 'us-east-1';

async function loadControl(db: any, controlId: string) {
    const [c] = await db`SELECT c.id, c.ref, c.title, f.key AS framework FROM control c JOIN control_framework f ON f.id = c.framework_id WHERE c.id = ${controlId}`;
    if (!c) throw new UserError('Control not found');
    return c;
}
async function loadImpl(db: any, tenantId: string, controlId: string) {
    const [r] = await db`SELECT * FROM control_implementation WHERE tenant_id = ${tenantId} AND control_id = ${controlId}`;
    return r ?? null;
}
/** Admin, or the owner of this control's implementation. */
async function requireAdminOrOwner(db: any, ctx: ActionContext, controlId: string) {
    const impl = await loadImpl(db, tenantOf(ctx), controlId);
    if (!ctx.isAdmin && !isActor(impl?.owner_id, who(ctx))) throw new UserError('Forbidden: admins or the control owner only');
    return impl;
}
async function loadEvidence(db: any, ctx: ActionContext, id: string) {
    const [e] = await db`SELECT * FROM evidence WHERE id = ${id} AND tenant_id = ${tenantOf(ctx)}`;
    if (!e) throw new UserError('Evidence not found');
    return e;
}

const mapEvidence = (e: any) => ({
    id: e.id, controlId: e.control_id, kind: e.kind, title: e.title, uri: e.kind === 'link' ? e.uri : null,
    fileName: e.file_name, contentType: e.content_type, sizeBytes: e.size_bytes == null ? null : Number(e.size_bytes),
    description: e.description, collectedAt: e.collected_at, expiresAt: e.expires_at, collectedBy: e.collected_by, status: e.status,
});

export const actions: Record<string, ActionHandler> = {
    /** Drawer data: implementation (or defaults), evidence, test history. Admin or the control owner. */
    'implementation.get': async (p, ctx) => {
        const db = sql();
        const controlId = need(p?.controlId, 'controlId');
        const control = await loadControl(db, controlId);
        const impl = await requireAdminOrOwner(db, ctx, controlId);
        const t = tenantOf(ctx);
        const [evidence, tests] = await Promise.all([
            db`SELECT * FROM evidence WHERE tenant_id = ${t} AND control_id = ${controlId} AND status <> 'removed' ORDER BY collected_at DESC`,
            db`SELECT id, procedure, result, notes, tester_id, tester_email, owner_at_test, evidence_ids, tested_at, next_due
               FROM control_test WHERE tenant_id = ${t} AND control_id = ${controlId} ORDER BY tested_at DESC LIMIT 100`,
        ]);
        const last = tests[0] ?? null;
        return {
            control,
            implementation: {
                status: impl?.status ?? 'not_started', ownerId: impl?.owner_id ?? null, justification: impl?.justification ?? null,
                notes: impl?.notes ?? null, updatedBy: impl?.updated_by ?? null, updatedAt: impl?.updated_at ?? null,
                operatingEffectively: operatingEffectively(impl?.status, last), nextTestDue: last?.next_due ?? null,
            },
            evidence: evidence.map(mapEvidence),
            tests: tests.map((r: any) => ({
                id: r.id, procedure: r.procedure, result: r.result, notes: r.notes, testerId: r.tester_id, testerEmail: r.tester_email,
                ownerAtTest: r.owner_at_test, evidenceIds: r.evidence_ids ?? [], testedAt: r.tested_at, nextDue: r.next_due,
            })),
            canEdit: ctx.isAdmin, canAddEvidence: true, canTest: ctx.isAdmin && !isActor(impl?.owner_id, who(ctx)),
        };
    },

    /** Admin rollup for the compliance table: status per control (only rows that exist). */
    'implementation.list': async (p, ctx) => {
        requireAdmin(ctx);
        const fw = String(p?.frameworkKey ?? '').trim() || null;
        const rows = await sql().query(`
            SELECT ci.control_id AS "controlId", c.ref, f.key AS framework, ci.status, ci.owner_id AS "ownerId",
                   lt.result AS "lastResult", lt.tested_at AS "lastTestedAt", lt.next_due AS "nextDue",
                   (SELECT count(*)::int FROM evidence e WHERE e.tenant_id = ci.tenant_id AND e.control_id = ci.control_id AND e.status = 'active') AS "evidenceCount",
                   (SELECT count(*)::int FROM evidence e WHERE e.tenant_id = ci.tenant_id AND e.control_id = ci.control_id AND e.status = 'active'
                      AND e.expires_at < current_date) AS "expiredEvidence"
            FROM control_implementation ci JOIN control c ON c.id = ci.control_id JOIN control_framework f ON f.id = c.framework_id
            LEFT JOIN LATERAL (SELECT result, tested_at, next_due FROM control_test t WHERE t.tenant_id = ci.tenant_id AND t.control_id = ci.control_id
                               ORDER BY tested_at DESC LIMIT 1) lt ON true
            WHERE ci.tenant_id = $1 AND ($2::text IS NULL OR f.key = $2) ORDER BY f.key, c.ref LIMIT 5000`, [tenantOf(ctx), fw]);
        return rows;
    },

    /** Controls I own (self-service, for owners who aren't admins). */
    'implementation.mine': async (_p, ctx) => {
        const rows = await sql()`
            SELECT ci.control_id AS "controlId", c.ref, c.title, f.key AS framework, ci.status
            FROM control_implementation ci JOIN control c ON c.id = ci.control_id JOIN control_framework f ON f.id = c.framework_id
            WHERE ci.tenant_id = ${tenantOf(ctx)} AND (lower(ci.owner_id) = lower(${ctx.userId}) OR lower(ci.owner_id) = lower(${ctx.email ?? ''}))
            ORDER BY f.key, c.ref`;
        return rows;
    },

    'implementation.update': async (p, ctx) => {
        requireAdmin(ctx);
        const db = sql();
        const controlId = need(p?.controlId, 'controlId');
        await loadControl(db, controlId);
        const t = tenantOf(ctx);
        const cur = await loadImpl(db, t, controlId);
        const v = validateImplementationUpdate(p ?? {}, (cur?.status ?? null) as ImplStatus | null);
        const ownerId = v.ownerId === undefined ? cur?.owner_id ?? null : v.ownerId;
        const notes = v.notes === undefined ? cur?.notes ?? null : v.notes;
        const [row] = await db`
            INSERT INTO control_implementation (tenant_id, control_id, owner_id, status, justification, notes, updated_by)
            VALUES (${t}, ${controlId}, ${ownerId}, ${v.status}, ${v.justification}, ${notes}, ${actorName(ctx)})
            ON CONFLICT (tenant_id, control_id) DO UPDATE SET owner_id = EXCLUDED.owner_id, status = EXCLUDED.status,
                justification = EXCLUDED.justification, notes = EXCLUDED.notes, updated_by = EXCLUDED.updated_by, updated_at = now()
            RETURNING id, status, owner_id`;
        await appendAudit(db, { tenantId: t, actor: ctx.userId, action: 'implementation.updated', entityType: 'control_implementation', entityId: row.id,
            data: { controlId, from: cur?.status ?? null, to: v.status, ownerId, justification: v.justification } });
        if (ownerId && ownerId !== cur?.owner_id) {
            await notify(db, { tenantId: t, userId: ownerId, kind: 'control_owner', title: 'You were assigned as a control owner',
                link: `#compliance?control=${controlId}`, dedupeKey: `ctlowner:${controlId}:${ownerId}` });
        }
        return { id: row.id, status: row.status, ownerId: row.owner_id };
    },

    'evidence.addLink': async (p, ctx) => {
        const db = sql();
        const controlId = need(p?.controlId, 'controlId');
        await loadControl(db, controlId);
        await requireAdminOrOwner(db, ctx, controlId);
        const t = tenantOf(ctx);
        const uri = validateLink(p?.uri);
        const [e] = await db`
            INSERT INTO evidence (tenant_id, control_id, kind, title, uri, description, collected_at, expires_at, collected_by, status)
            VALUES (${t}, ${controlId}, 'link', ${need(p?.title, 'title').slice(0, 300)}, ${uri}, ${String(p?.description ?? '').slice(0, 4000) || null},
                    coalesce(${optDate(p?.collectedAt, 'collectedAt')}::timestamptz, now()), ${optDate(p?.expiresAt, 'expiresAt')}::date, ${actorName(ctx)}, 'active')
            RETURNING *`;
        await appendAudit(db, { tenantId: t, actor: ctx.userId, action: 'evidence.added', entityType: 'evidence', entityId: e.id, data: { controlId, kind: 'link', uri } });
        return mapEvidence(e);
    },

    /** Step 1 of a file upload: pending row + presigned PUT (15 min) under the tenant prefix. */
    'evidence.requestUpload': async (p, ctx) => {
        const db = sql();
        const controlId = need(p?.controlId, 'controlId');
        await loadControl(db, controlId);
        await requireAdminOrOwner(db, ctx, controlId);
        const t = tenantOf(ctx);
        const u = validateUpload(p ?? {});
        const id = randomUUID();
        const key = evidenceKey(t, controlId, id, u.fileName);
        await db`
            INSERT INTO evidence (id, tenant_id, control_id, kind, title, s3_key, file_name, content_type, size_bytes, description,
                                  collected_at, expires_at, collected_by, status)
            VALUES (${id}, ${t}, ${controlId}, 'file', ${String(p?.title ?? '').trim().slice(0, 300) || u.fileName}, ${key}, ${u.fileName},
                    ${u.contentType}, ${u.size}, ${String(p?.description ?? '').slice(0, 4000) || null},
                    coalesce(${optDate(p?.collectedAt, 'collectedAt')}::timestamptz, now()), ${optDate(p?.expiresAt, 'expiresAt')}::date,
                    ${actorName(ctx)}, 'pending_upload')`;
        const uploadUrl = presignS3({ method: 'PUT', bucket: bucket(), key, region: region(), expiresSeconds: UPLOAD_URL_TTL });
        return { evidenceId: id, uploadUrl, expiresIn: UPLOAD_URL_TTL, contentType: u.contentType };
    },

    /** Step 2: verify the object landed (size cap re-checked server-side) and activate it. */
    'evidence.confirmUpload': async (p, ctx) => {
        const db = sql();
        const e = await loadEvidence(db, ctx, need(p?.evidenceId, 'evidenceId'));
        await requireAdminOrOwner(db, ctx, e.control_id);
        if (e.kind !== 'file' || e.status !== 'pending_upload') throw new UserError('Evidence is not awaiting upload');
        let size: number;
        try {
            const head: any = await new S3Client({ region: region() }).send(new HeadObjectCommand({ Bucket: bucket(), Key: e.s3_key }));
            size = Number(head.ContentLength ?? 0);
        } catch { throw new UserError('Upload not found - retry the upload'); }
        if (size > MAX_EVIDENCE_BYTES) throw new UserError('Uploaded file exceeds the size limit');
        const [row] = await db`UPDATE evidence SET status = 'active', size_bytes = ${size} WHERE id = ${e.id} AND tenant_id = ${e.tenant_id} RETURNING *`;
        await appendAudit(db, { tenantId: e.tenant_id, actor: ctx.userId, action: 'evidence.added', entityType: 'evidence', entityId: e.id,
            data: { controlId: e.control_id, kind: 'file', key: e.s3_key, size } });
        return mapEvidence(row);
    },

    'evidence.downloadUrl': async (p, ctx) => {
        const db = sql();
        const e = await loadEvidence(db, ctx, need(p?.evidenceId, 'evidenceId'));
        await requireAdminOrOwner(db, ctx, e.control_id);
        if (e.kind === 'link') return { url: e.uri };
        if (e.status !== 'active') throw new UserError('Evidence file is not available');
        const url = presignS3({ method: 'GET', bucket: bucket(), key: e.s3_key, region: region(), expiresSeconds: DOWNLOAD_URL_TTL,
            query: { 'response-content-disposition': `attachment; filename="${e.file_name}"` } });
        return { url, expiresIn: DOWNLOAD_URL_TTL };
    },

    /** Soft-remove (the object and row are retained for the audit trail). */
    'evidence.remove': async (p, ctx) => {
        requireAdmin(ctx);
        const db = sql();
        const e = await loadEvidence(db, ctx, need(p?.evidenceId, 'evidenceId'));
        const reason = need(p?.reason, 'reason');
        await db`UPDATE evidence SET status = 'removed', removed_at = now(), removed_by = ${actorName(ctx)} WHERE id = ${e.id} AND tenant_id = ${e.tenant_id}`;
        await appendAudit(db, { tenantId: e.tenant_id, actor: ctx.userId, action: 'evidence.removed', entityType: 'evidence', entityId: e.id, data: { reason } });
        return { id: e.id, status: 'removed' };
    },

    /** Record a control test. Admin tester, never the owner (SoD). pass => tested; fail/partial => implemented. */
    'controlTests.record': async (p, ctx) => {
        requireAdmin(ctx);
        const db = sql();
        const controlId = need(p?.controlId, 'controlId');
        await loadControl(db, controlId);
        const t = tenantOf(ctx);
        const impl = await loadImpl(db, t, controlId);
        if (!impl) throw new UserError('Set the control implementation status before testing it');
        assertTesterSoD(impl.owner_id, who(ctx));
        const result = String(p?.result ?? '') as TestResult;
        if (!TEST_RESULTS.includes(result)) throw new UserError(`result must be one of ${TEST_RESULTS.join(', ')}`);
        const procedure = need(p?.procedure, 'procedure').slice(0, 8000);
        const next = statusAfterTest(impl.status, result);
        const now = new Date();
        const nextDue = nextDueFor(now, p?.nextDue);
        const evidenceIds: string[] = Array.isArray(p?.evidenceIds) ? p.evidenceIds.map(String).slice(0, 50) : [];
        if (evidenceIds.length) {
            const ok = await db`SELECT id FROM evidence WHERE tenant_id = ${t} AND control_id = ${controlId} AND status = 'active' AND id = ANY(${evidenceIds}::uuid[])`;
            if (ok.length !== new Set(evidenceIds).size) throw new UserError('evidenceIds must reference active evidence of this control');
        }
        const [row] = await db`
            INSERT INTO control_test (tenant_id, control_id, procedure, result, notes, tester_id, tester_email, owner_at_test, evidence_ids, tested_at, next_due)
            VALUES (${t}, ${controlId}, ${procedure}, ${result}, ${String(p?.notes ?? '').slice(0, 4000) || null}, ${ctx.userId}, ${ctx.email ?? null},
                    ${impl.owner_id ?? null}, ${evidenceIds}::uuid[], ${now.toISOString()}, ${nextDue}::date)
            RETURNING id`;
        if (next !== impl.status) {
            await db`UPDATE control_implementation SET status = ${next}, updated_by = ${actorName(ctx)}, updated_at = now() WHERE id = ${impl.id}`;
        }
        await appendAudit(db, { tenantId: t, actor: ctx.userId, action: 'control_test.recorded', entityType: 'control_test', entityId: row.id,
            data: { controlId, result, nextDue, statusFrom: impl.status, statusTo: next } });
        return { id: row.id, status: next, nextDue };
    },
};
