import { describe, it, expect } from 'vitest';
import {
    normalizeHipaaRef, normalizeGdprRef, looseRefKey, parentRef, placeLabel, parseEcfrPart, parseGdprHtml,
    parseCsv, tableToControls, detectHeaders, upsertControlText, decodeEntities,
} from '../governance/control-text';

describe('ref normalizers', () => {
    it('normalizes HIPAA refs', () => {
        expect(normalizeHipaaRef('45 CFR § 164.308(a)(1)(ii)(A)')).toBe('§ 164.308(a)(1)(ii)(A)');
        expect(normalizeHipaaRef('164.308 (a)(1)')).toBe('§ 164.308(a)(1)');
        expect(normalizeHipaaRef('§164.312')).toBe('§ 164.312');
    });
    it('normalizes GDPR refs', () => {
        expect(normalizeGdprRef('Art. 5(1)(f)')).toBe('Article 5.1(f)');
        expect(normalizeGdprRef('Article 5.1(f)')).toBe('Article 5.1(f)');
        expect(normalizeGdprRef('GDPR Article 13(2)')).toBe('Article 13.2');
        expect(normalizeGdprRef('Art 32')).toBe('Article 32');
    });
    it('loose key and parents', () => {
        expect(looseRefKey('CC 6.1')).toBe(looseRefKey('cc6.1'));
        expect(parentRef('§ 164.308(a)(1)')).toBe('§ 164.308(a)');
        expect(parentRef('Article 5.1')).toBe('Article 5');
        expect(parentRef('Article 5')).toBeNull();
        expect(decodeEntities('&sect; &#167; &amp;')).toBe('§ § &');
    });
});

describe('placeLabel (CFR outline)', () => {
    it('walks a, 1, i, A levels and siblings', () => {
        let s = placeLabel([], 'a');
        s = placeLabel(s, '1'); s = placeLabel(s, 'i'); s = placeLabel(s, 'A');
        expect(s.map((x) => x.label)).toEqual(['a', '1', 'i', 'A']);
        s = placeLabel(s, 'ii');
        expect(s.map((x) => x.label)).toEqual(['a', '1', 'ii']);
        s = placeLabel(s, 'b');
        expect(s.map((x) => x.label)).toEqual(['b']);
    });
});

const ECFR = `<DIV8 N="164.308" TYPE="SECTION"><HEAD>&#xA7; 164.308 Administrative safeguards.</HEAD>
<P>(a) A covered entity must:</P>
<P>(1)(i) <I>Standard: Security management process.</I> Implement policies.</P>
<P>(ii) <I>Implementation specifications:</I></P>
<P>(A) <I>Risk analysis</I> (Required). Conduct an accurate assessment.</P>
<P>(b) Business associate contracts.</P></DIV8>`;

describe('parseEcfrPart', () => {
    const items = parseEcfrPart(ECFR);
    const by = (r: string) => items.find((i) => i.ref === r);
    it('emits section and paragraph refs', () => {
        expect(by('§ 164.308')?.title).toBe('Administrative safeguards.');
        expect(by('§ 164.308(a)(1)(i)')?.title).toBe('Standard: Security management process');
        expect(by('§ 164.308(a)(1)(ii)(A)')?.text).toContain('Conduct an accurate assessment');
        expect(by('§ 164.308(b)')).toBeTruthy();
    });
    it('rolls descendant text into parents', () => {
        expect(by('§ 164.308(a)')?.text).toContain('Conduct an accurate assessment');
    });
});

const GDPR = `<div class="eli-subdivision" id="art_5"><p class="oj-ti-art">Article 5</p><p class="oj-sti-art">Principles relating to processing of personal data</p>
<div id="005.001"><p>1. Personal data shall be:</p>
<table><tr><td>(a)</td><td>processed lawfully, fairly;</td></tr></table>
<table><tr><td>(f)</td><td>processed securely.</td></tr></table></div>
<div id="005.002"><p>2. The controller shall be responsible.</p></div></div>
<div class="eli-subdivision" id="art_6"><p class="oj-ti-art">Article 6</p><p class="oj-sti-art">Lawfulness</p><p>Text six.</p></div></body>`;

describe('parseGdprHtml', () => {
    const items = parseGdprHtml(GDPR);
    const by = (r: string) => items.find((i) => i.ref === r);
    it('parses articles, paragraphs and points', () => {
        expect(by('Article 5')?.title).toBe('Principles relating to processing of personal data');
        expect(by('Article 5.1')?.text).toContain('(f) processed securely.');
        expect(by('Article 5.1(f)')?.text).toContain('Personal data shall be:');
        expect(by('Article 5.2')?.text).toContain('controller shall be responsible');
        expect(by('Article 6')?.text).toContain('Text six.');
    });
});

describe('licensed CSV', () => {
    it('parses quoted CSV with embedded newlines and commas', () => {
        const rows = parseCsv('ref,title,text\r\nA.5.1,"Policies, info sec","Line1\nLine2 ""q"""\n');
        expect(rows).toEqual([['ref', 'title', 'text'], ['A.5.1', 'Policies, info sec', 'Line1\nLine2 "q"']]);
    });
    it('detects alternate headers and maps rows', () => {
        const rows = parseCsv('Control ID;Control Name;Description;Domain\nCC6.1;Logical access;The entity implements;Logical\n');
        expect(detectHeaders(rows)).toMatchObject({ ref: 0, title: 1, text: 2, family: 3 });
        expect(tableToControls(rows)).toEqual([{ ref: 'CC6.1', title: 'Logical access', text: 'The entity implements', family: 'Logical' }]);
    });
    it('throws on unrecognised columns', () => {
        expect(() => tableToControls([['foo', 'bar']])).toThrow(/detect columns/);
    });
});

describe('upsertControlText (mock sql)', () => {
    function mockSql(db: any[]) {
        const calls: { text: string; params?: any[] }[] = [];
        return {
            calls,
            query: async (text: string, params?: any[]) => {
                calls.push({ text, params });
                if (/SELECT id FROM control_framework/.test(text)) return [{ id: 'fw1' }];
                if (/SELECT id, ref, metadata FROM control/.test(text)) return db;
                if (/INSERT INTO control \(/.test(text)) return params![1].map((_: any, i: number) => ({ id: `new${i}` }));
                return [];
            },
        };
    }
    it('fills exact matches, ancestor fallback, reports unmatched', async () => {
        const sql = mockSql([
            { id: '1', ref: '164.308(a)(1)', metadata: { stub: true } },
            { id: '2', ref: '§ 164.308(a)(1)(ii)(Z)', metadata: { stub: true } },
            { id: '3', ref: '§ 164.999', metadata: { stub: true } },
        ]);
        const r = await upsertControlText(sql, [
            { ref: '§ 164.308(a)(1)', title: 'Std', text: 'T1' },
            { ref: '§ 164.308(a)(1)(ii)', title: 'Impl', text: 'T2' },
        ], { frameworkKey: 'hipaa', source: 'ecfr', meta: { url: 'u' }, ancestorFallback: true });
        expect(r).toMatchObject({ matched: 1, ancestorFilled: 1, unmatchedDb: ['§ 164.999'], stubsBefore: 3 });
        const upd = sql.calls.find((c) => /UPDATE control c/.test(c.text))!;
        expect(upd.params![0]).toEqual(['1', '2']);
        expect(JSON.parse(upd.params![4][0])).toEqual({ source: 'ecfr', url: 'u' });
        expect(JSON.parse(upd.params![4][1]).textFrom).toBe('§ 164.308(a)(1)(ii)');
        expect(upd.text).toContain("metadata - 'stub'");
    });
    it('inserts unmatched rows only when asked', async () => {
        const sql = mockSql([{ id: '1', ref: 'A.5.1', metadata: {} }]);
        const items = [{ ref: 'A.5.1', title: 'x', text: 'y' }, { ref: 'A.5.2', title: 'x2', text: 'y2' }];
        expect((await upsertControlText(sql, items, { frameworkKey: 'iso27001-2022', source: 'licensed-upload' })).inserted).toBe(0);
        expect((await upsertControlText(sql, items, { frameworkKey: 'iso27001-2022', source: 'licensed-upload', insertUnmatched: true })).inserted).toBe(1);
    });
});
