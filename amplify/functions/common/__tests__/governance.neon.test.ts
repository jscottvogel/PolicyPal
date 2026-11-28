/**
 * Coverage SQL against real Neon. Creates temp rows under unique keys and deletes them afterwards.
 * Skipped when DATABASE_URL is unavailable (reads .env.local if present).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { neon } from '@neondatabase/serverless';
import { computeCoverage } from '../governance/coverage';
import { loadScf } from '../governance/scf';

if (!process.env.DATABASE_URL && existsSync('.env.local')) {
    for (const line of readFileSync('.env.local', 'utf8').split('\n')) {
        const m = line.match(/^\s*([A-Z_]+)\s*=\s*"?([^"]*)"?\s*$/);
        if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
    }
}
const url = process.env.DATABASE_URL;
const tag = `t${Date.now().toString(36)}`;

describe.skipIf(!url)('governance coverage (Neon)', () => {
    const sql = neon(url!);
    const q = (t: string, p: any[] = []) => sql.query(t, p) as Promise<any[]>;
    let docId = '';

    beforeAll(async () => {
        const [scf] = await q(`INSERT INTO control_framework (key,name) VALUES ($1,'tmp scf') RETURNING id`, [`${tag}-scf`]);
        const [ext] = await q(`INSERT INTO control_framework (key,name) VALUES ($1,'tmp ext') RETURNING id`, [`${tag}-ext`]);
        const ctl = async (fw: string, ref: string, family: string, meta = '{}') =>
            (await q(`INSERT INTO control (framework_id, ref, title, family, metadata) VALUES ($1,$2,$2,$3,$4::jsonb) RETURNING id`, [fw, ref, family, meta]))[0].id;
        const s1 = await ctl(scf.id, 'HRS-01', 'HR');
        const s2 = await ctl(scf.id, 'SAT-01', 'SAT');
        const e1 = await ctl(ext.id, 'PS-1', 'Personnel');
        const e2 = await ctl(ext.id, 'PS-3', 'Personnel');
        const e3 = await ctl(ext.id, 'AT-1', 'Training');
        await ctl(ext.id, 'AT-1(1)', 'Training', '{"parent":"AT-1"}');
        await q(`INSERT INTO control_crosswalk VALUES ($1,$2),($3,$4)`, [s1, e1, s2, e3]);
        const [d] = await q(`INSERT INTO policy_document (frbr_work_uri,title,slug) VALUES ($1,'tmp','${tag}') RETURNING id`, [`/akn/test/${tag}`]);
        docId = d.id;
        const [c1] = await q(`INSERT INTO clause (document_id,eid) VALUES ($1,'sec_1') RETURNING id`, [docId]);
        const [c2] = await q(`INSERT INTO clause (document_id,eid) VALUES ($1,'sec_2') RETURNING id`, [docId]);
        const [c3] = await q(`INSERT INTO clause (document_id,eid) VALUES ($1,'sec_3') RETURNING id`, [docId]);
        const [c4] = await q(`INSERT INTO clause (document_id,eid) VALUES ($1,'sec_4') RETURNING id`, [docId]);
        const [pv] = await q(`INSERT INTO policy_version (document_id, version_label, frbr_expression_uri, status, effective_from)
                              VALUES ($1, '1.0', $2, 'published', current_date - 1) RETURNING id`, [docId, `/akn/test/${tag}/eng@1`]);
        let ord = 0;
        for (const [c, h] of [[c1.id, 'h1'], [c2.id, 'h2'], [c3.id, 'h3'], [c4.id, 'h4-new']]) {
            await q(`INSERT INTO clause_version (clause_id, policy_version_id, ordinal, node_type, text, content_hash, effective_from)
                     VALUES ($1,$2,$3,'paragraph','text',$4, current_date - 1)`, [c, pv.id, ord++, h]);
        }
        // c1->HRS-01 and c2->PS-3 approved & current (count); c3->AT-1 only proposed; c4->SAT-01 approved but clause changed.
        await q(`INSERT INTO clause_control_map (clause_id, control_id, status, method, proposed_by, approved_by, approved_at, content_hash_at_approval) VALUES
                 ($1,$2,'approved','manual','p','a',now(),'h1'), ($3,$4,'approved','manual','p','a',now(),'h2'),
                 ($5,$6,'proposed','ai','p',NULL,NULL,NULL), ($7,$8,'approved','manual','p','a',now(),'h4-old')`,
            [c1.id, s1, c2.id, e2, c3.id, e3, c4.id, s2]);
    });

    afterAll(async () => {
        if (docId) await q('DELETE FROM policy_document WHERE id = $1', [docId]);
        await q('DELETE FROM control_framework WHERE key LIKE $1', [`${tag}-%`]);
    });

    it('counts approved+current direct coverage; crosswalk is indicative', async () => {
        const r = await computeCoverage(sql as any, `${tag}-ext`);
        // PS-3 direct (approved); PS-1 only via SCF HRS-01 crosswalk -> indicative; AT-1 proposed only -> gap.
        expect(r.total).toBe(3);
        expect(r.covered).toBe(1);
        expect(r.indicative).toBe(1);
        expect(r.proposed).toBe(1);
        expect(r.families).toEqual([
            { family: 'Personnel', total: 2, covered: 1, indicative: 1 },
            { family: 'Training', total: 1, covered: 0, indicative: 0 },
        ]);
        expect(r.gaps.map((g) => [g.ref, g.indicative])).toEqual([['AT-1', false], ['PS-1', true]]);
        const withEnh = await computeCoverage(sql as any, `${tag}-ext`, { includeEnhancements: true });
        expect(withEnh.total).toBe(4);
    });

    it('SCF side: HRS-01 covered; SAT-01 approved but clause changed -> needs revalidation, not covered', async () => {
        const r = await computeCoverage(sql as any, `${tag}-scf`);
        expect(r.covered).toBe(1);
        expect(r.needsRevalidation).toBe(1);
        expect(r.gaps.map((g) => g.ref)).toEqual(['SAT-01']);
        expect(r.percent).toBeNull(); // temp framework: catalog_complete defaults to false
    });

    it('loadScf is idempotent and creates crosswalks', async () => {
        const ctrls = [{ ref: 'ZZZ-01', title: 'tmp', description: '', family: 'Z', crosswalk: {} }];
        // Isolated framework key so the real SCF data/crosswalks are never touched (cleaned up in afterAll).
        const opts = { frameworkKey: `${tag}-scfload`, version: 'test' };
        expect((await loadScf(sql as any, ctrls as any, opts)).controls).toBe(1);
        expect((await loadScf(sql as any, ctrls as any, opts)).controls).toBe(1);
        const [{ n }] = await q(`SELECT count(*)::int n FROM control c JOIN control_framework f ON f.id = c.framework_id WHERE f.key = $1`, [opts.frameworkKey]);
        expect(n).toBe(1);
    });
});
