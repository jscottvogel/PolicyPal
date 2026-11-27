// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { toAkomaNtoso, xmlEscape } from '../akn-export';
import { parseMarkdownToClauses } from '../clause-parser';

const MD = `# Title

## 1 Scope & <Purpose>

Staff must comply with "rules" & policies.

- Item one
- Item two
  - nested

## 2 Other

Plain text.
`;

const parse = (xml: string) => new DOMParser().parseFromString(xml, 'application/xml');
const NS = 'http://docs.oasis-open.org/legaldocml/ns/akn/3.0';

describe('toAkomaNtoso', () => {
    const clauses = parseMarkdownToClauses(MD);
    const xml = toAkomaNtoso(
        { title: 'Acme <Security> Policy', slug: 'acme', frbrWorkUri: '/akn/us/doc/policy/policypal/acme', createdAt: '2026-01-01' },
        { versionLabel: '1.0', status: 'published', effectiveFrom: '2026-02-01', events: [{ event: 'created', created_at: '2026-01-15' }] },
        clauses,
    );
    const dom = parse(xml);

    it('is well-formed XML in the AKN namespace', () => {
        expect(dom.getElementsByTagName('parsererror').length).toBe(0);
        expect(dom.documentElement.localName).toBe('akomaNtoso');
        expect(dom.documentElement.namespaceURI).toBe(NS);
        expect(dom.getElementsByTagName('doc')[0].getAttribute('name')).toBe('policy');
    });

    it('has FRBR identification, lifecycle and references', () => {
        for (const tag of ['FRBRWork', 'FRBRExpression', 'FRBRManifestation', 'lifecycle', 'references', 'eventRef', 'TLCOrganization']) {
            expect(dom.getElementsByTagName(tag).length, tag).toBeGreaterThan(0);
        }
        expect(dom.getElementsByTagName('identification')[0].getAttribute('source')).toBe('#policypal');
        expect(dom.getElementsByTagName('docTitle')[0].textContent).toBe('Acme <Security> Policy');
    });

    it('nests sections, paragraphs and lists by eId', () => {
        const sec1 = dom.querySelector('section[eId="sec_1"]')!;
        expect(sec1).toBeTruthy();
        expect(sec1.querySelector('num')!.textContent).toBe('1');
        expect(sec1.querySelector('heading')!.textContent).toBe('Scope & <Purpose>');
        expect(sec1.querySelector('paragraph[eId="sec_1__para_1"] p')!.textContent).toBe('Staff must comply with "rules" & policies.');
        expect(sec1.querySelector('blockList[eId="sec_1__list_1"] item[eId="sec_1__list_1__item_2"] blockList item')!.textContent?.trim()).toBe('nested');
        expect(dom.querySelector('section[eId="sec_2"] paragraph p')!.textContent).toBe('Plain text.');
    });

    it('accepts library tree rows (parentClauseId)', () => {
        const rows = [
            { clauseId: 'a', parentClauseId: null, eid: 'sec_1', nodeType: 'section', num: '1', heading: 'A', text: 'A', ordinal: 0 },
            { clauseId: 'b', parentClauseId: 'a', eid: 'sec_1__para_1', nodeType: 'paragraph', text: 'x < y', ordinal: 1 },
        ];
        const d = parse(toAkomaNtoso({ title: 'T' }, {}, rows));
        expect(d.getElementsByTagName('parsererror').length).toBe(0);
        expect(d.querySelector('section[eId="sec_1"] paragraph[eId="sec_1__para_1"] p')!.textContent).toBe('x < y');
    });

    it('escapes XML', () => {
        expect(xmlEscape(`<a href="x">&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;');
    });
});
