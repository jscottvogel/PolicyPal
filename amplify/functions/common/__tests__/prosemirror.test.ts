import { describe, it, expect } from 'vitest';
import {
    prosemirrorToMarkdown, markdownToProsemirror, extractClauseMarkers, stripClauseMarkers, type PMNode,
} from '../lifecycle/prosemirror';

const doc: PMNode = {
    type: 'doc',
    content: [
        { type: 'heading', attrs: { level: 1, clauseId: '11111111-1111-1111-1111-111111111111', eid: 'sec_1' }, content: [{ type: 'text', text: 'Vacation Policy' }] },
        { type: 'paragraph', attrs: { clauseId: '22222222-2222-2222-2222-222222222222', eid: 'sec_1__para_1' }, content: [
            { type: 'text', text: 'Employees ' },
            { type: 'text', text: 'must', marks: [{ type: 'bold' }] },
            { type: 'text', text: ' request leave ' },
            { type: 'text', text: 'two weeks', marks: [{ type: 'italic' }] },
            { type: 'text', text: ' ahead via ' },
            { type: 'text', text: 'hr_portal', marks: [{ type: 'code' }] },
            { type: 'text', text: '.' },
        ] },
        { type: 'bulletList', content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Full-time: 15 days' }] }] },
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Part-time: 8 days' }] }] },
        ] },
        { type: 'orderedList', attrs: { start: 1 }, content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Submit' }] }] },
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Approve' }] }] },
        ] },
        { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Note: subject to law.' }] }] },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Accrual' }] },
    ],
};

describe('prosemirror <-> markdown', () => {
    it('serialises marks, lists, quotes and clause markers', () => {
        const md = prosemirrorToMarkdown(doc);
        expect(md).toContain('<!-- clause:11111111-1111-1111-1111-111111111111 eid:sec_1 -->\n# Vacation Policy');
        expect(md).toContain('Employees **must** request leave *two weeks* ahead via `hr_portal`.');
        expect(md).toContain('- Full-time: 15 days\n- Part-time: 8 days');
        expect(md).toContain('1. Submit\n2. Approve');
        expect(md).toContain('> Note: subject to law.');
        expect(md).toContain('## Accrual');
    });

    it('round-trips PM -> MD -> PM preserving structure and attrs', () => {
        const back = markdownToProsemirror(prosemirrorToMarkdown(doc));
        expect(back.content![0]).toMatchObject({ type: 'heading', attrs: { level: 1, clauseId: '11111111-1111-1111-1111-111111111111', eid: 'sec_1' } });
        expect(back.content![1].attrs).toMatchObject({ eid: 'sec_1__para_1' });
        expect(back.content![1].content).toEqual(doc.content![1].content);
        expect(back.content!.map((n) => n.type)).toEqual(['heading', 'paragraph', 'bulletList', 'orderedList', 'blockquote', 'heading']);
        // stable: second pass identical markdown
        expect(prosemirrorToMarkdown(back)).toBe(prosemirrorToMarkdown(doc));
    });

    it('round-trips MD -> PM -> MD', () => {
        const md = '# Title\n\nSome *text* with **bold**.\n\n- a\n- b\n';
        expect(prosemirrorToMarkdown(markdownToProsemirror(md))).toBe(md);
    });

    it('extracts and strips clause markers', () => {
        const md = prosemirrorToMarkdown(doc);
        const markers = extractClauseMarkers(md);
        expect(markers).toHaveLength(2);
        expect(markers[0]).toMatchObject({ heading: true, text: 'Vacation Policy', marker: { eid: 'sec_1' } });
        expect(markers[1].text).toContain('Employees must request leave');
        expect(stripClauseMarkers(md)).not.toContain('<!--');
    });

    it('escapes markdown specials in text', () => {
        const d: PMNode = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a*b_c' }] }] };
        const back = markdownToProsemirror(prosemirrorToMarkdown(d));
        expect(back.content![0].content![0].text).toBe('a*b_c');
    });
});
