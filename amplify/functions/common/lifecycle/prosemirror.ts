/**
 * TipTap / ProseMirror JSON <-> Markdown.
 *
 * Supported StarterKit nodes: doc, heading{level}, paragraph, bulletList,
 * orderedList, listItem, blockquote, hardBreak, horizontalRule, codeBlock,
 * text with marks bold / italic / code.
 *
 * Clause identity: paragraphs/headings may carry attrs.clauseId / attrs.eid.
 * They are emitted as `<!-- clause:UUID eid:sec_1 -->` on the line before the
 * block, and re-attached to the following block when parsing markdown.
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Root, RootContent, PhrasingContent, ListItem } from 'mdast';

export interface PMMark { type: string; attrs?: Record<string, unknown> }
export interface PMNode {
    type: string;
    attrs?: Record<string, any>;
    content?: PMNode[];
    text?: string;
    marks?: PMMark[];
}

export interface ClauseMarker { clauseId?: string; eid?: string }

const MARKER_RE = /^<!--\s*clause:(\S*)(?:\s+eid:(\S+))?\s*-->$/;

export const formatMarker = (m: ClauseMarker): string =>
    `<!-- clause:${m.clauseId ?? ''}${m.eid ? ` eid:${m.eid}` : ''} -->`;

export const parseMarker = (s: string): ClauseMarker | null => {
    const m = s.trim().match(MARKER_RE);
    if (!m) return null;
    return { clauseId: m[1] || undefined, eid: m[2] || undefined };
};

// ---------------------------------------------------------------- PM -> MD
const escapeText = (t: string) => t.replace(/([\\*_`])/g, '\\$1');

function inlineToMd(nodes: PMNode[] = []): string {
    let out = '';
    for (const n of nodes) {
        if (n.type === 'hardBreak') { out += '\\\n'; continue; }
        if (n.type !== 'text') continue;
        const marks = new Set((n.marks ?? []).map((m) => m.type));
        if (marks.has('code')) { out += '`' + (n.text ?? '') + '`'; continue; }
        let t = escapeText(n.text ?? '');
        // keep surrounding whitespace outside of emphasis delimiters
        const lead = t.match(/^\s*/)![0];
        const trail = t.match(/\s*$/)![0];
        let core = t.slice(lead.length, t.length - trail.length);
        if (core) {
            if (marks.has('italic')) core = `*${core}*`;
            if (marks.has('bold')) core = `**${core}**`;
        }
        out += lead + core + trail;
    }
    return out;
}

const markerPrefix = (n: PMNode): string => {
    const a = n.attrs ?? {};
    return a.clauseId || a.eid ? formatMarker({ clauseId: a.clauseId, eid: a.eid }) + '\n' : '';
};

const indent = (s: string, pad: string) =>
    s.split('\n').map((l, i) => (i === 0 || l === '' ? l : pad + l)).join('\n');

function blockToMd(n: PMNode): string {
    switch (n.type) {
        case 'heading': {
            const lvl = Math.min(Math.max(Number(n.attrs?.level ?? 1), 1), 6);
            return markerPrefix(n) + '#'.repeat(lvl) + ' ' + inlineToMd(n.content);
        }
        case 'paragraph':
            return markerPrefix(n) + inlineToMd(n.content);
        case 'blockquote':
            return blocksToMd(n.content).split('\n').map((l) => (l ? '> ' + l : '>')).join('\n');
        case 'bulletList':
        case 'orderedList': {
            const start = Number(n.attrs?.start ?? 1);
            return (n.content ?? []).map((li, i) => {
                const bullet = n.type === 'bulletList' ? '- ' : `${start + i}. `;
                const body = blocksToMd(li.content, '\n');
                return bullet + indent(body, ' '.repeat(bullet.length));
            }).join('\n');
        }
        case 'codeBlock':
            return '```' + (n.attrs?.language ?? '') + '\n' + inlineToMd(n.content).replace(/\\([\\*_`])/g, '$1') + '\n```';
        case 'horizontalRule':
            return '---';
        default:
            return n.content ? blocksToMd(n.content) : inlineToMd([n]);
    }
}

function blocksToMd(nodes: PMNode[] = [], sep = '\n\n'): string {
    return nodes.map(blockToMd).join(sep);
}

/** ProseMirror/TipTap doc JSON -> Markdown. */
export function prosemirrorToMarkdown(doc: PMNode): string {
    return blocksToMd(doc.content).trim() + '\n';
}

// ---------------------------------------------------------------- MD -> PM
function phrasingToPM(nodes: PhrasingContent[], marks: PMMark[] = []): PMNode[] {
    const out: PMNode[] = [];
    for (const n of nodes) {
        switch (n.type) {
            case 'text':
                if (n.value) out.push({ type: 'text', text: n.value, ...(marks.length ? { marks } : {}) });
                break;
            case 'strong': out.push(...phrasingToPM(n.children, [...marks, { type: 'bold' }])); break;
            case 'emphasis': out.push(...phrasingToPM(n.children, [...marks, { type: 'italic' }])); break;
            case 'inlineCode': out.push({ type: 'text', text: n.value, marks: [...marks, { type: 'code' }] }); break;
            case 'break': out.push({ type: 'hardBreak' }); break;
            case 'link': out.push(...phrasingToPM(n.children, marks)); break;
            case 'delete': out.push(...phrasingToPM(n.children, marks)); break;
            case 'html': break; // inline html dropped
            default:
                if ('children' in n) out.push(...phrasingToPM((n as any).children, marks));
                else if ('value' in n) out.push({ type: 'text', text: String((n as any).value) });
        }
    }
    return out;
}

const withAttrs = (node: PMNode, marker: ClauseMarker | null): PMNode => {
    if (!marker) return node;
    node.attrs = { ...(node.attrs ?? {}), clauseId: marker.clauseId ?? null, eid: marker.eid ?? null };
    return node;
};

function mdBlocksToPM(nodes: RootContent[]): PMNode[] {
    const out: PMNode[] = [];
    let pending: ClauseMarker | null = null;
    for (const n of nodes) {
        if (n.type === 'html') {
            const m = parseMarker(n.value);
            if (m) { pending = m; continue; }
            out.push({ type: 'paragraph', content: [{ type: 'text', text: n.value }] });
            continue;
        }
        let pm: PMNode | null = null;
        switch (n.type) {
            case 'heading':
                pm = withAttrs({ type: 'heading', attrs: { level: n.depth }, content: phrasingToPM(n.children) }, pending);
                break;
            case 'paragraph':
                pm = withAttrs({ type: 'paragraph', content: phrasingToPM(n.children) }, pending);
                break;
            case 'blockquote':
                pm = { type: 'blockquote', content: mdBlocksToPM(n.children) };
                break;
            case 'list':
                pm = n.ordered
                    ? { type: 'orderedList', attrs: { start: n.start ?? 1 }, content: n.children.map(listItemToPM) }
                    : { type: 'bulletList', content: n.children.map(listItemToPM) };
                break;
            case 'code':
                pm = { type: 'codeBlock', attrs: { language: n.lang ?? null }, content: n.value ? [{ type: 'text', text: n.value }] : [] };
                break;
            case 'thematicBreak':
                pm = { type: 'horizontalRule' };
                break;
            case 'table': // flatten tables into paragraphs (StarterKit has no table)
                for (const row of n.children) {
                    const cells = row.children.map((c) => phrasingToPM(c.children as PhrasingContent[]));
                    const content: PMNode[] = [];
                    cells.forEach((c, i) => { if (i) content.push({ type: 'text', text: ' | ' }); content.push(...c); });
                    out.push({ type: 'paragraph', content });
                }
                break;
            default:
                break;
        }
        if (pm) out.push(pm);
        pending = null;
    }
    return out;
}

function listItemToPM(li: ListItem): PMNode {
    const content = mdBlocksToPM(li.children);
    return { type: 'listItem', content: content.length ? content : [{ type: 'paragraph' }] };
}

export function mdastToProsemirror(root: Root): PMNode {
    const content = mdBlocksToPM(root.children);
    return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] };
}

/** Markdown -> ProseMirror/TipTap doc JSON. */
export function markdownToProsemirror(markdown: string): PMNode {
    const root = unified().use(remarkParse).use(remarkGfm).parse(markdown) as Root;
    return mdastToProsemirror(root);
}

/**
 * Extract clause markers in document order, keyed by the plain text of the
 * block that follows each marker (used by saveDraft to restore eids/clauseIds).
 */
export function extractClauseMarkers(markdown: string): { marker: ClauseMarker; text: string; heading: boolean }[] {
    const root = unified().use(remarkParse).use(remarkGfm).parse(markdown) as Root;
    const res: { marker: ClauseMarker; text: string; heading: boolean }[] = [];
    const walk = (nodes: RootContent[]) => {
        let pending: ClauseMarker | null = null;
        for (const n of nodes) {
            if (n.type === 'html') { const m = parseMarker(n.value); if (m) { pending = m; continue; } }
            if (pending && (n.type === 'paragraph' || n.type === 'heading')) {
                res.push({ marker: pending, text: plain(n.children).trim(), heading: n.type === 'heading' });
            }
            pending = null;
            if ('children' in n && n.type !== 'paragraph' && n.type !== 'heading') walk((n as any).children);
        }
    };
    walk(root.children);
    return res;
}

const plain = (nodes: PhrasingContent[]): string =>
    nodes.map((n: any) => ('value' in n ? n.value : n.children ? plain(n.children) : n.type === 'break' ? '\n' : '')).join('');

/** Remove clause marker comments (so the clause parser sees clean markdown). */
export const stripClauseMarkers = (markdown: string): string =>
    markdown.split('\n').filter((l) => !MARKER_RE.test(l.trim())).join('\n');
