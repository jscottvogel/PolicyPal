/**
 * Lifecycle integration test against Neon + Bedrock.
 * AWS_PROFILE=AdministratorAccess-520477993393 AWS_REGION=us-east-1 npx tsx --env-file=.env.local scripts/test-lifecycle.ts
 */
import assert from 'node:assert/strict';
import { getSql } from '../amplify/functions/common/db';
import { ingestMarkdown } from '../amplify/functions/common/clause-store';
import { createDraft, saveDraft, transition, listEvents, todayISO } from '../amplify/functions/common/lifecycle/workflow';
import { diffClauses } from '../amplify/functions/common/lifecycle/diff';
import type { PMNode } from '../amplify/functions/common/lifecycle/prosemirror';

process.env.AWS_REGION ??= 'us-east-1';
const sql = getSql() as any;
const admin = { userId: 'lifecycle-test-admin', isAdmin: true };
const author = { userId: 'lifecycle-test-author', isAdmin: false };
const addDays = (iso: string, n: number) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return todayISO(d); };
const today = todayISO(), tomorrow = addDays(today, 1), dayAfter = addDays(today, 2);
const slug = `lifecycle-test-${Date.now()}`;

const V1 = `# Lifecycle Test Policy

## 1 Vacation

Full-time employees accrue fifteen days of paid vacation per calendar year.

Vacation requests must be submitted to a manager two weeks in advance.

## 2 Holidays

The company observes ten paid holidays each year.
`;

let documentId: string | undefined;
try {
    const ing = await ingestMarkdown(sql, { title: 'Lifecycle Test Policy', slug, markdown: V1, status: 'published', effectiveFrom: addDays(today, -30), embed: true, createdBy: 'test' });
    documentId = ing.documentId;
    console.log('v1 ingested', ing);

    const { versionId: v2 } = await createDraft(sql, { documentId, versionLabel: '2.0' }, admin);
    const [draft] = await sql`SELECT content_prosemirror FROM policy_version WHERE id = ${v2}`;
    const pm = draft.content_prosemirror as PMNode;
    assert.ok(pm?.content?.length, 'draft has editor JSON');

    // Edit the accrual paragraph in the editor JSON
    const para = pm.content!.find((n) => n.type === 'paragraph' && JSON.stringify(n).includes('fifteen days'))!;
    assert.ok(para?.attrs?.clauseId, 'paragraph carries clauseId attr');
    para.content = [{ type: 'text', text: 'Full-time employees accrue twenty days of paid vacation per calendar year.' }];
    const editedClauseId = para.attrs!.clauseId as string;

    const saved = await saveDraft(sql, { versionId: v2, prosemirror: pm }, author);
    console.log('saveDraft', saved);
    const [kept] = await sql`SELECT clause_id, text FROM clause_version WHERE policy_version_id = ${v2} AND text LIKE '%twenty days%'`;
    assert.equal(kept.clause_id, editedClauseId, 'edited clause keeps persistent id');

    const diff = diffClauses(
        await sql`SELECT cv.clause_id AS "clauseId", cv.eid, cv.heading, cv.text, cv.ordinal FROM clause_version cv WHERE policy_version_id = ${ing.versionId}`,
        await sql`SELECT cv.clause_id AS "clauseId", cv.eid, cv.heading, cv.text, cv.ordinal FROM clause_version cv WHERE policy_version_id = ${v2}`);
    console.log('diff', diff.filter((d) => d.change !== 'unchanged').map((d) => ({ eid: d.eid, change: d.change, words: d.words?.filter((w) => w.type !== 'eq') })));

    await assert.rejects(transition(sql, 'publish', { versionId: v2 }, admin), /Invalid transition/);
    console.log('submit', await transition(sql, 'submit', { versionId: v2 }, author));
    await assert.rejects(transition(sql, 'approve', { versionId: v2 }, author), /admin/);
    console.log('approve', await transition(sql, 'approve', { versionId: v2, comment: 'LGTM' }, admin));
    console.log('publish', await transition(sql, 'publish', { versionId: v2, effectiveFrom: tomorrow }, admin));
    await assert.rejects(saveDraft(sql, { versionId: v2, markdown: '# x' }, admin), /Only draft/);

    const asOf = async (d: string) => (await sql`
        SELECT a.text FROM clauses_as_of(${d}::date) a JOIN clause c ON c.id = a.clause_id
        WHERE c.document_id = ${documentId} AND a.text LIKE 'Full-time employees accrue%'`).map((r: any) => r.text);
    const t0 = await asOf(today), t2 = await asOf(dayAfter);
    console.log(`clauses_as_of(${today}) ->`, t0);
    console.log(`clauses_as_of(${dayAfter}) ->`, t2);
    assert.deepEqual(t0, ['Full-time employees accrue fifteen days of paid vacation per calendar year.']);
    assert.deepEqual(t2, ['Full-time employees accrue twenty days of paid vacation per calendar year.']);

    const [missing] = await sql`SELECT count(*)::int n FROM clause_version WHERE policy_version_id = ${v2} AND embedding IS NULL AND text <> ''`;
    assert.equal(missing.n, 0, 'all v2 clauses embedded on publish');
    const [pv] = await sql`SELECT effective_to::text FROM policy_version WHERE id = ${ing.versionId}`;
    assert.equal(pv.effective_to, tomorrow, 'v1 closed at v2 effectiveFrom');
    console.log('events', (await listEvents(sql, v2)).map((e: any) => `${e.event}${e.comment ? ` (${e.comment})` : ''}`));
    console.log('\nPASS lifecycle integration');
} finally {
    if (documentId) { await sql`DELETE FROM policy_document WHERE id = ${documentId}`; console.log('cleaned up', documentId); }
}
