/**
 * Clause parser: PDF text -> Markdown -> MDAST -> Akoma Ntoso-style clause tree.
 *
 * eIds follow AKN naming conventions:
 *   sec_1, sec_1__subsec_2, sec_1__para_2, sec_1__list_1__item_3, para_1 (pre-section).
 */
import { createHash } from 'crypto';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { toString as mdToString } from 'mdast-util-to-string';
import type { Root, RootContent, Heading, List, ListItem, Table } from 'mdast';

export type ClauseModality = 'obligation' | 'permission' | 'prohibition' | 'definition' | 'informative';
export type ClauseNodeType = 'section' | 'paragraph' | 'list' | 'listItem' | 'table';

export interface ClauseReference {
    /** Section / clause number referenced in the text, e.g. "4.2". */
    targetNum: string;
}

/** One node of the clause tree, in document order. Stable contract (used by W4). */
export interface ParsedClause {
    /** AKN eId, unique within the version, e.g. "sec_1__para_2". */
    eid: string;
    /** eId of the enclosing clause, or null for top-level clauses. */
    parentEid: string | null;
    /** 0-based document order. */
    ordinal: number;
    /** Nesting depth (0 = top level). */
    depth: number;
    nodeType: ClauseNodeType;
    /** Number label, e.g. "3.2" or "(a)". */
    num: string | null;
    /** Section heading (sections only). */
    heading: string | null;
    /** Plain text of the clause (sections: heading text; lists: ''). */
    text: string;
    /** MDAST node (positions stripped). */
    mdast: unknown;
    /** sha256 of normalized text. */
    contentHash: string;
    modality: ClauseModality;
    references: ClauseReference[];
}

// ----------------------------------------------------------------------------
// PDF text -> Markdown
// ----------------------------------------------------------------------------

const BULLET_RE = /^[•▪◦●○■□‣⁃∙·\-*–]\s+/;
const NUMBERED_HEADING_RE = /^(\d+(?:\.\d+)*)\.?\s+(\S.*)$/;
const SECTION_HEADING_RE = /^(?:section|article)\s+(\d+(?:\.\d+)*)[.:]?\s*(.*)$/i;
const SUBITEM_RE = /^(\(?[a-z]\)|\(?[ivx]{1,4}\)|[a-z]\.)\s+(\S.*)$/;
const SMALL_WORDS = new Set(['a', 'an', 'and', 'or', 'of', 'the', 'to', 'in', 'on', 'for', 'upon', 'by', 'with', 'at', 'as', 'vs', '&']);

const isAllCaps = (s: string) => /[A-Z]{2}/.test(s) && s === s.toUpperCase() && /^[A-Z0-9 ,&'()/:-]+$/.test(s) && s.length <= 80;
const isTitleCase = (s: string) => {
    if (s.length > 60 || /[.;,:!?]$/.test(s)) return false;
    const words = s.split(/\s+/);
    if (words.length > 7) return false;
    return words.every((w, i) => /^[A-Z0-9(]/.test(w) || (i > 0 && SMALL_WORDS.has(w.toLowerCase())));
};
const isShortHeadingText = (s: string) => s.length <= 80 && !/[.;,]$/.test(s) && s.split(/\s+/).length <= 10;

/**
 * Heuristically converts extracted PDF text to Markdown.
 * - Lines already starting with `#` are kept.
 * - "1." / "1.1" / "Section 3" short lines -> headings (depth = number of segments).
 * - ALL CAPS and short Title Case lines -> headings.
 * - Bullets (•, -, *) and "(a)" sub-items -> list items. Inline " • " runs are split.
 * - Consecutive text lines are joined into paragraphs; blank lines separate.
 */
export function pdfTextToMarkdown(text: string): string {
    const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
    // Split inline bullet runs ("intro • a • b") onto separate lines.
    const lines: string[] = [];
    for (const l of rawLines) {
        const parts = l.split(/\s+[•▪●◦]\s+/);
        if (parts.length > 1) {
            lines.push(parts[0]);
            for (const p of parts.slice(1)) lines.push('• ' + p);
        } else lines.push(l);
    }

    const out: string[] = [];
    let para: string[] = [];
    let inList = false;
    let hasFontHeadings = lines.some((l) => /^#\s/.test(l.trim()));
    const firstIdx = lines.findIndex((l) => l.trim());
    const flush = () => {
        if (para.length) { out.push(para.join(' ').replace(/\s+/g, ' ').trim(), ''); para = []; }
    };
    const endList = () => { if (inList) { out.push(''); inList = false; } };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) { flush(); endList(); continue; }
        if (/^#{1,6}\s/.test(line)) { flush(); endList(); out.push(line, ''); continue; }

        const bullet = BULLET_RE.exec(line);
        if (bullet) {
            flush();
            out.push('- ' + line.slice(bullet[0].length).trim());
            inList = true;
            continue;
        }
        const sub = SUBITEM_RE.exec(line);
        if (sub && (inList || line.length > 20)) {
            flush();
            out.push(`- ${sub[1]} ${sub[2]}`);
            inList = true;
            continue;
        }
        if (inList && para.length === 0 && !isShortHeadingText(line) && out.length && /^- /.test(out[out.length - 1]) && !/[.:;]$/.test(out[out.length - 1])) {
            // wrapped continuation of a bullet
            out[out.length - 1] += ' ' + line;
            continue;
        }

        const sec = SECTION_HEADING_RE.exec(line);
        if (sec && isShortHeadingText(line)) {
            flush(); endList();
            const depth = Math.min(6, sec[1].split('.').length + (hasFontHeadings ? 1 : 0));
            out.push(`${'#'.repeat(depth)} Section ${sec[1]}${sec[2] ? ' ' + sec[2] : ''}`, '');
            continue;
        }
        const num = NUMBERED_HEADING_RE.exec(line);
        if (num && isShortHeadingText(line) && !/^\d+(\.\d+)?\s*(%|hours?|days?)/i.test(line)) {
            flush(); endList();
            const depth = Math.min(6, num[1].split('.').length + (hasFontHeadings ? 1 : 0));
            out.push(`${'#'.repeat(depth)} ${num[1]} ${num[2]}`, '');
            continue;
        }
        const prevBlank = i === 0 || !lines[i - 1].trim() || para.length === 0;
        if (prevBlank && (isAllCaps(line) || (isTitleCase(line) && para.length === 0))) {
            flush(); endList();
            if (!hasFontHeadings && i === firstIdx) {
                // first line looks like a title -> document title; inferred headings go one level down
                out.push(`# ${line}`, '');
                hasFontHeadings = true;
            } else out.push(`${hasFontHeadings ? '##' : '#'} ${line}`, '');
            continue;
        }
        endList();
        para.push(line);
        // sentence end followed by a heading-ish line is handled on next iteration
    }
    flush();
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// ----------------------------------------------------------------------------
// Markdown -> clauses
// ----------------------------------------------------------------------------

export const normalizeText = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
export const hashText = (s: string) => createHash('sha256').update(normalizeText(s)).digest('hex');

/** LegalRuleML-style deontic tag from modal verbs. */
export function detectModality(text: string): ClauseModality {
    const t = ` ${text.toLowerCase()} `;
    if (/\b(shall not|must not|may not|will not be permitted|is prohibited|are prohibited|prohibited|not permitted|forbidden|cannot|can not)\b/.test(t)) return 'prohibition';
    if (/^\s*["“]?[\w\s-]{1,60}["”]?\s+(means|is defined as|refers to)\b/.test(t) || /\bdefined as\b/.test(t)) return 'definition';
    if (/\b(shall|must|is required to|are required to|required to)\b/.test(t)) return 'obligation';
    if (/\bmay\b/.test(t)) return 'permission';
    return 'informative';
}

/** Extracts "Section 4.2", "§ 3", "clause 2.1", "see 3.1" cross references. */
export function extractReferences(text: string, ownNum?: string | null): ClauseReference[] {
    const re = /\b(?:sections?|sec\.|clauses?|see|paragraph)\s*(\d+(?:\.\d+)*)|§\s*(\d+(?:\.\d+)*)/gi;
    const seen = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
        const n = (m[1] ?? m[2]).replace(/\.$/, '');
        if (n && n !== ownNum) seen.add(n);
    }
    return [...seen].map((targetNum) => ({ targetNum }));
}

const stripPosition = (node: any): any => {
    if (Array.isArray(node)) return node.map(stripPosition);
    if (node && typeof node === 'object') {
        const o: any = {};
        for (const [k, v] of Object.entries(node)) if (k !== 'position') o[k] = stripPosition(v);
        return o;
    }
    return node;
};

const splitNum = (s: string): { num: string | null; rest: string } => {
    const sec = /^(?:section|article)\s+(\d+(?:\.\d+)*)[.:]?\s*(.*)$/i.exec(s);
    if (sec) return { num: sec[1], rest: sec[2] || s };
    const n = /^(\d+(?:\.\d+)*)\.?\s+(\S.*)$/.exec(s);
    if (n) return { num: n[1], rest: n[2] };
    const a = /^(\([a-z0-9]{1,4}\)|[a-z]\))\s+(\S.*)$/i.exec(s);
    if (a) return { num: a[1], rest: a[2] };
    return { num: null, rest: s };
};

interface Scope { eid: string | null; depth: number; headingDepth: number; counters: Record<string, number> }

/** Parses Markdown into MDAST (unified + remark-parse + remark-gfm). */
export function parseMarkdown(markdown: string): Root {
    return unified().use(remarkParse).use(remarkGfm).parse(markdown) as Root;
}

/** Returns the document title if the markdown starts with a single, unique H1. */
export function extractTitle(markdown: string): string | null {
    const root = parseMarkdown(markdown);
    const h1s = root.children.filter((c) => c.type === 'heading' && (c as Heading).depth === 1);
    const first = root.children[0];
    if (h1s.length === 1 && first === h1s[0] && root.children.some((c) => c.type === 'heading' && (c as Heading).depth > 1)) {
        return mdToString(first).trim();
    }
    return null;
}

/**
 * Parses Markdown into an ordered clause tree.
 * Sections nest by heading depth; paragraphs, lists and tables attach to the nearest
 * preceding heading. A leading unique H1 (document title) is not emitted as a clause.
 * Deterministic: identical structure yields identical eIds.
 */
export function parseMarkdownToClauses(markdown: string): ParsedClause[] {
    const root = parseMarkdown(markdown);
    const children = [...root.children];
    if (extractTitle(markdown) !== null) children.shift();

    const clauses: ParsedClause[] = [];
    const rootScope: Scope = { eid: null, depth: -1, headingDepth: 0, counters: {} };
    const stack: Scope[] = [rootScope];
    const next = (scope: Scope, key: string) => (scope.counters[key] = (scope.counters[key] ?? 0) + 1);
    const childEid = (scope: Scope, key: string) => {
        const n = next(scope, key);
        return scope.eid ? `${scope.eid}__${key}_${n}` : `${key}_${n}`;
    };
    const push = (c: Omit<ParsedClause, 'ordinal' | 'contentHash' | 'modality' | 'references'> & { modality?: ClauseModality }) => {
        const full: ParsedClause = {
            ...c,
            ordinal: clauses.length,
            contentHash: hashText(c.text),
            modality: c.modality ?? detectModality(c.text),
            references: extractReferences(c.text, c.num),
        };
        clauses.push(full);
        return full;
    };

    const emitList = (list: List, scope: Scope) => {
        const listEid = childEid(scope, 'list');
        push({ eid: listEid, parentEid: scope.eid, depth: scope.depth + 1, nodeType: 'list', num: null, heading: null,
            text: '', mdast: stripPosition({ ...list, children: [] }), modality: 'informative' });
        const listScope: Scope = { eid: listEid, depth: scope.depth + 1, headingDepth: scope.headingDepth, counters: {} };
        list.children.forEach((item: ListItem, idx) => {
            const itemEid = childEid(listScope, 'item');
            const own = item.children.filter((c) => c.type !== 'list');
            const raw = own.map((c) => mdToString(c)).join(' ').replace(/\s+/g, ' ').trim();
            const { num, rest } = splitNum(raw);
            const ordered = list.ordered ? String((list.start ?? 1) + idx) : null;
            push({ eid: itemEid, parentEid: listEid, depth: listScope.depth + 1, nodeType: 'listItem', num: num ?? ordered,
                heading: null, text: num ? rest : raw, mdast: stripPosition(item) });
            const itemScope: Scope = { eid: itemEid, depth: listScope.depth + 1, headingDepth: scope.headingDepth, counters: {} };
            for (const c of item.children) if (c.type === 'list') emitList(c as List, itemScope);
        });
    };

    for (const node of children as RootContent[]) {
        if (node.type === 'heading') {
            const h = node as Heading;
            while (stack.length > 1 && stack[stack.length - 1].headingDepth >= h.depth) stack.pop();
            const parent = stack[stack.length - 1];
            const key = parent.eid ? 'subsec' : 'sec';
            const eid = childEid(parent, key);
            const raw = mdToString(h).trim();
            const { num, rest } = splitNum(raw);
            push({ eid, parentEid: parent.eid, depth: parent.depth + 1, nodeType: 'section', num, heading: rest,
                text: rest, mdast: stripPosition(h), modality: 'informative' });
            stack.push({ eid, depth: parent.depth + 1, headingDepth: h.depth, counters: {} });
            continue;
        }
        const scope = stack[stack.length - 1];
        if (node.type === 'list') { emitList(node as List, scope); continue; }
        if (node.type === 'table') {
            const t = node as Table;
            const text = t.children.map((r) => r.children.map((c) => mdToString(c).trim()).join(' | ')).join('\n');
            push({ eid: childEid(scope, 'table'), parentEid: scope.eid, depth: scope.depth + 1, nodeType: 'table', num: null,
                heading: null, text, mdast: stripPosition(t) });
            continue;
        }
        if (node.type === 'paragraph' || node.type === 'blockquote' || node.type === 'code') {
            const raw = mdToString(node).replace(/\s+/g, ' ').trim();
            if (!raw) continue;
            const { num, rest } = splitNum(raw);
            push({ eid: childEid(scope, 'para'), parentEid: scope.eid, depth: scope.depth + 1, nodeType: 'paragraph',
                num, heading: null, text: num ? rest : raw, mdast: stripPosition(node) });
        }
        // html, thematicBreak, definitions etc. are ignored.
    }
    return clauses;
}
