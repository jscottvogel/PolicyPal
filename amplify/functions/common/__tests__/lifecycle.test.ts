import { describe, it, expect, vi } from 'vitest';

// workflow.ts imports W1's parser/store and Bedrock; stub them for pure-logic tests.
vi.mock('../clause-parser', () => ({ parseMarkdownToClauses: () => [] }));
vi.mock('../clause-store', () => ({ persistVersionClauses: async () => ({}) }));
vi.mock('../vector-utils', () => ({ generateEmbedding: async () => [] }));

const { assertTransition, applyMarkerEids, clausesToMarkdown } = await import('../lifecycle/workflow');
const admin = { isAdmin: true }, user = { isAdmin: false };

describe('workflow transition guard', () => {
    it('allows the happy path', () => {
        expect(assertTransition('submit', 'draft', user)).toBe('review');
        expect(assertTransition('approve', 'review', admin)).toBe('approved');
        expect(assertTransition('publish', 'approved', admin)).toBe('published');
        expect(assertTransition('retire', 'published', admin)).toBe('retired');
        expect(assertTransition('reject', 'review', user)).toBe('draft');
    });
    it('rejects invalid source states', () => {
        expect(() => assertTransition('publish', 'draft', admin)).toThrow(/Invalid transition/);
        expect(() => assertTransition('approve', 'draft', admin)).toThrow(/Invalid transition/);
        expect(() => assertTransition('submit', 'published', admin)).toThrow(/Invalid transition/);
        expect(() => assertTransition('retire', 'draft', admin)).toThrow(/Invalid transition/);
    });
    it('requires admin for approve/publish/retire', () => {
        expect(() => assertTransition('approve', 'review', user)).toThrow(/admin/);
        expect(() => assertTransition('publish', 'approved', user)).toThrow(/admin/);
        expect(() => assertTransition('retire', 'published', user)).toThrow(/admin/);
    });
});

describe('clause markers -> eid overrides', () => {
    it('re-assigns eids by marker and avoids collisions', () => {
        const parsed = [
            { eid: 'sec_1', heading: 'Leave', text: 'Leave' },
            { eid: 'sec_1__para_1', heading: null, text: 'New inserted paragraph.' },
            { eid: 'sec_1__para_2', heading: null, text: 'Employees get 20 days.' },
        ];
        const out = applyMarkerEids(parsed, [
            { marker: { clauseId: 'c-1', eid: 'sec_1' }, text: 'Leave', heading: true },
            { marker: { clauseId: 'c-2', eid: 'sec_1__para_1' }, text: 'Employees get 20 days.', heading: false },
        ], new Map([['c-2', 'sec_1__para_1']]));
        expect(out.map((c) => c.eid)).toEqual(['sec_1', 'sec_1__para_1_2', 'sec_1__para_1']);
    });
    it('clausesToMarkdown emits markers', () => {
        const md = clausesToMarkdown([{ clause_id: 'u1', eid: 'sec_1', node_type: 'section', depth: 0, heading: 'A', text: 'A' }]);
        const md2 = clausesToMarkdown([
            { clause_id: 'u1', eid: 'sec_1', node_type: 'section', depth: 0, heading: 'Leave', text: 'Leave', num: '1' },
            { clause_id: 'u2', eid: 'sec_1__para_1', node_type: 'paragraph', depth: 1, heading: null, text: 'Body.' },
            { clause_id: 'u3', eid: 'sec_1__list_1', node_type: 'list', depth: 1, heading: null, text: '' },
            { clause_id: 'u4', eid: 'sec_1__list_1__item_1', node_type: 'listItem', depth: 2, heading: null, text: 'x' },
            { clause_id: 'u5', eid: 'sec_1__list_1__item_2', node_type: 'listItem', depth: 2, heading: null, text: 'y' },
        ]);
        expect(md).toBe('<!-- clause:u1 eid:sec_1 -->\n## A\n');
        expect(md2).toBe('<!-- clause:u1 eid:sec_1 -->\n## 1 Leave\n\n<!-- clause:u2 eid:sec_1__para_1 -->\nBody.\n\n- x\n- y\n');
    });
});
