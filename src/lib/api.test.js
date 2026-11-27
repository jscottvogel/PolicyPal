import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseJsonDeep, unwrapEnvelope, callApi } from './api';
import { pmToMarkdown } from './pmToMarkdown';

const mocks = vi.hoisted(() => ({ policyQuery: vi.fn(), policyMutation: vi.fn() }));
vi.mock('aws-amplify/data', () => ({
  generateClient: () => ({ queries: { policyQuery: mocks.policyQuery }, mutations: { policyMutation: mocks.policyMutation } }),
}));

describe('api parsing', () => {
  beforeEach(() => vi.clearAllMocks());

  it('parses single and double encoded JSON', () => {
    const obj = { ok: true, data: [1] };
    expect(parseJsonDeep(JSON.stringify(obj))).toEqual(obj);
    expect(parseJsonDeep(JSON.stringify(JSON.stringify(obj)))).toEqual(obj);
    expect(parseJsonDeep(obj)).toBe(obj);
    expect(parseJsonDeep('not json')).toBe('not json');
  });

  it('unwraps envelope and throws on ok:false', () => {
    expect(unwrapEnvelope(JSON.stringify({ ok: true, data: { a: 1 } }))).toEqual({ a: 1 });
    expect(unwrapEnvelope({ ok: true, data: JSON.stringify([2]) })).toEqual([2]);
    expect(() => unwrapEnvelope({ ok: false, error: 'Forbidden' })).toThrow('Forbidden');
    expect(() => unwrapEnvelope(null)).toThrow();
  });

  it('callApi routes queries and mutations with stringified payload', async () => {
    mocks.policyQuery.mockResolvedValue({ data: JSON.stringify(JSON.stringify({ ok: true, data: [{ id: 'd1' }] })) });
    await expect(callApi('library.listDocuments', {})).resolves.toEqual([{ id: 'd1' }]);
    expect(mocks.policyQuery).toHaveBeenCalledWith({ action: 'library.listDocuments', payload: '{}' });

    mocks.policyMutation.mockResolvedValue({ data: '{"ok":false,"error":"nope"}' });
    await expect(callApi('rules.delete', { id: 'r' }, { mutation: true })).rejects.toThrow('nope');
    expect(mocks.policyMutation).toHaveBeenCalledWith({ action: 'rules.delete', payload: '{"id":"r"}' });
  });

  it('throws on GraphQL errors', async () => {
    mocks.policyQuery.mockResolvedValue({ data: null, errors: [{ message: 'Unauthorized' }] });
    await expect(callApi('profile.get')).rejects.toThrow('Unauthorized');
  });
});

describe('pmToMarkdown', () => {
  it('converts headings, marks and lists', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '1. Scope' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Must ' }, { type: 'text', text: 'comply', marks: [{ type: 'bold' }] }] },
        { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }] }] },
      ],
    };
    expect(pmToMarkdown(doc)).toBe('## 1. Scope\n\nMust **comply**\n\n- a\n');
  });
});
