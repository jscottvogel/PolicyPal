import { describe, it, expect } from 'vitest';
import { diffClauses, wordDiff } from '../lifecycle/diff';

describe('diffClauses', () => {
    const v1 = [
        { clauseId: 'a', eid: 'sec_1', text: 'Employees get 15 days of PTO.', ordinal: 0 },
        { clauseId: 'b', eid: 'sec_2', text: 'Unused PTO expires.', ordinal: 1 },
        { clauseId: 'c', eid: 'sec_3', text: 'Holidays are listed annually.', ordinal: 2 },
    ];
    const v2 = [
        { clauseId: 'a', eid: 'sec_1', text: 'Employees get 20 days of PTO.', ordinal: 0 },
        { clauseId: 'c', eid: 'sec_3', text: 'Holidays are listed annually.', ordinal: 1 },
        { clauseId: 'd', eid: 'sec_4', text: 'Remote work requires approval.', ordinal: 2 },
    ];
    it('classifies changes by clause id', () => {
        const d = diffClauses(v1, v2);
        expect(d.map((x) => [x.clauseId, x.change])).toEqual([
            ['a', 'modified'], ['b', 'removed'], ['c', 'unchanged'], ['d', 'added'],
        ]);
        const mod = d[0].words!;
        expect(mod).toContainEqual({ type: 'del', text: '15' });
        expect(mod).toContainEqual({ type: 'add', text: '20' });
        expect(mod.filter((w) => w.type !== 'add').map((w) => w.text).join('')).toBe(v1[0].text);
        expect(mod.filter((w) => w.type !== 'del').map((w) => w.text).join('')).toBe(v2[0].text);
    });
    it('wordDiff of identical strings is a single eq chunk', () => {
        expect(wordDiff('x y', 'x y')).toEqual([{ type: 'eq', text: 'x y' }]);
    });
});
