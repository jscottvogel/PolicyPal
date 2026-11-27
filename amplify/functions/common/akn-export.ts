/**
 * Akoma Ntoso 3.0 serialisation of a policy version's clause tree.
 */

export interface AknDocument {
    id?: string;
    title: string;
    slug?: string;
    frbrWorkUri?: string; frbr_work_uri?: string;
    createdAt?: string | Date; created_at?: string | Date;
    owner?: string | null;
}
export interface AknVersion {
    id?: string;
    versionLabel?: string; version_label?: string;
    frbrExpressionUri?: string; frbr_expression_uri?: string;
    status?: string;
    effectiveFrom?: string | Date | null; effective_from?: string | Date | null;
    effectiveTo?: string | Date | null; effective_to?: string | Date | null;
    createdAt?: string | Date; created_at?: string | Date;
    events?: { event: string; created_at?: string | Date; createdAt?: string | Date; actor?: string | null }[];
}
/** Accepts ParsedClause (parentEid) or library tree rows (clauseId/parentClauseId). */
export interface AknClause {
    eid: string;
    parentEid?: string | null;
    clauseId?: string;
    parentClauseId?: string | null;
    ordinal?: number;
    nodeType: string;
    num?: string | null;
    heading?: string | null;
    text: string;
    modality?: string | null;
}

export const xmlEscape = (s: unknown) =>
    String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

const isoDate = (d: unknown, fallback = new Date()): string => {
    if (!d) return fallback.toISOString().slice(0, 10);
    if (d instanceof Date) return d.toISOString().slice(0, 10);
    return String(d).slice(0, 10);
};
const safeId = (s: string) => s.replace(/[^A-Za-z0-9_.~-]/g, '_');

/**
 * Builds an AKN 3.0 `<akomaNtoso><doc name="policy">` document:
 * FRBR identification, lifecycle eventRefs, references (TLCs), preface title and a
 * `<mainBody>` of nested `<section>` / `<paragraph>` / `<blockList>` elements keyed by eId.
 */
export function toAkomaNtoso(document: AknDocument, version: AknVersion, clauses: AknClause[]): string {
    const work = document.frbrWorkUri ?? document.frbr_work_uri ?? `/akn/us/doc/policy/policypal/${document.slug ?? 'policy'}`;
    const label = version.versionLabel ?? version.version_label ?? '1.0';
    const effFrom = version.effectiveFrom ?? version.effective_from;
    const effTo = version.effectiveTo ?? version.effective_to;
    const exprDate = isoDate(effFrom ?? version.createdAt ?? version.created_at);
    const expression = version.frbrExpressionUri ?? version.frbr_expression_uri ?? `${work}/eng@${exprDate}`;
    const workDate = isoDate(document.createdAt ?? document.created_at);
    const today = isoDate(null);

    // tree
    const byId = new Map<string, AknClause>();
    for (const c of clauses) if (c.clauseId) byId.set(c.clauseId, c);
    const parentOf = (c: AknClause): string | null => {
        if (c.parentEid !== undefined) return c.parentEid ?? null;
        if (c.parentClauseId) return byId.get(c.parentClauseId)?.eid ?? null;
        return null;
    };
    const sorted = [...clauses].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
    const kids = new Map<string | null, AknClause[]>();
    const eids = new Set(sorted.map((c) => c.eid));
    for (const c of sorted) {
        let p = parentOf(c);
        if (p && !eids.has(p)) p = null;
        if (!kids.has(p)) kids.set(p, []);
        kids.get(p)!.push(c);
    }

    const ind = (n: number) => '  '.repeat(n);
    const numEl = (c: AknClause, d: number) => (c.num ? `${ind(d)}<num>${xmlEscape(c.num)}</num>\n` : '');
    const p = (c: AknClause) => {
        const cls = c.modality && c.modality !== 'informative' ? ` class="${xmlEscape(c.modality)}"` : '';
        return `<p${cls}>${xmlEscape(c.text)}</p>`;
    };

    const renderItem = (c: AknClause, d: number): string => {
        const nested = (kids.get(c.eid) ?? []).filter((k) => k.nodeType === 'list');
        let s = `${ind(d)}<item eId="${safeId(c.eid)}">\n${numEl(c, d + 1)}${ind(d + 1)}${p(c)}\n`;
        for (const l of nested) s += renderBlockList(l, d + 1);
        return s + `${ind(d)}</item>\n`;
    };
    const renderBlockList = (c: AknClause, d: number): string => {
        const items = (kids.get(c.eid) ?? []).filter((k) => k.nodeType === 'listItem');
        if (!items.length) return '';
        return `${ind(d)}<blockList eId="${safeId(c.eid)}">\n${items.map((i) => renderItem(i, d + 1)).join('')}${ind(d)}</blockList>\n`;
    };
    const renderNode = (c: AknClause, d: number): string => {
        const eid = safeId(c.eid);
        switch (c.nodeType) {
            case 'section': {
                const children = kids.get(c.eid) ?? [];
                const tag = parentOf(c) ? 'subsection' : 'section';
                let s = `${ind(d)}<${tag} eId="${eid}">\n${numEl(c, d + 1)}`;
                if (c.heading ?? c.text) s += `${ind(d + 1)}<heading>${xmlEscape(c.heading ?? c.text)}</heading>\n`;
                if (children.length) s += children.map((k) => renderNode(k, d + 1)).join('');
                else s += `${ind(d + 1)}<content>\n${ind(d + 2)}<p/>\n${ind(d + 1)}</content>\n`;
                return s + `${ind(d)}</${tag}>\n`;
            }
            case 'list': {
                const bl = renderBlockList(c, d + 3);
                if (!bl) return '';
                return `${ind(d)}<paragraph eId="${eid}__wrap">\n${ind(d + 1)}<content>\n${ind(d + 2)}<blockContainer>\n${bl}${ind(d + 2)}</blockContainer>\n${ind(d + 1)}</content>\n${ind(d)}</paragraph>\n`;
            }
            case 'listItem':
                return ''; // rendered inside blockList
            default: // paragraph, table
                return `${ind(d)}<paragraph eId="${eid}">\n${numEl(c, d + 1)}${ind(d + 1)}<content>\n${ind(d + 2)}${p(c)}\n${ind(d + 1)}</content>\n${ind(d)}</paragraph>\n`;
        }
    };

    const events = version.events?.length
        ? version.events.map((e) => ({ date: isoDate(e.created_at ?? e.createdAt), type: e.event }))
        : [{ date: exprDate, type: 'generation' }];
    if (effTo) events.push({ date: isoDate(effTo), type: 'repeal' });
    const eventRefs = events.map((e, i) =>
        `        <eventRef eId="evt_${i + 1}" date="${xmlEscape(e.date)}" source="#ro1" type="${xmlEscape(e.type === 'published' ? 'generation' : e.type)}" refersTo="#${xmlEscape(safeId(e.type))}"/>`).join('\n');

    const body = (kids.get(null) ?? []).map((c) => renderNode(c, 3)).join('');

    return `<?xml version="1.0" encoding="UTF-8"?>
<akomaNtoso xmlns="http://docs.oasis-open.org/legaldocml/ns/akn/3.0">
  <doc name="policy">
    <meta>
      <identification source="#policypal">
        <FRBRWork>
          <FRBRthis value="${xmlEscape(work)}/!main"/>
          <FRBRuri value="${xmlEscape(work)}"/>
          <FRBRdate date="${workDate}" name="generation"/>
          <FRBRauthor href="#policypal" as="#author"/>
          <FRBRcountry value="us"/>
          <FRBRname value="${xmlEscape(document.title)}"/>
        </FRBRWork>
        <FRBRExpression>
          <FRBRthis value="${xmlEscape(expression)}/!main"/>
          <FRBRuri value="${xmlEscape(expression)}"/>
          <FRBRdate date="${exprDate}" name="${effFrom ? 'effective' : 'generation'}"/>
          <FRBRauthor href="#policypal" as="#editor"/>
          <FRBRlanguage language="eng"/>
          <FRBRversionNumber value="${xmlEscape(label)}"/>
        </FRBRExpression>
        <FRBRManifestation>
          <FRBRthis value="${xmlEscape(expression)}/!main.xml"/>
          <FRBRuri value="${xmlEscape(expression)}.akn"/>
          <FRBRdate date="${today}" name="transform"/>
          <FRBRauthor href="#policypal" as="#editor"/>
          <FRBRformat value="application/akn+xml"/>
        </FRBRManifestation>
      </identification>
      <publication date="${exprDate}" name="policypal" showAs="PolicyPal" number="${xmlEscape(label)}"/>
      <lifecycle source="#policypal">
${eventRefs}
      </lifecycle>
      <references source="#policypal">
        <original eId="ro1" href="${xmlEscape(work)}" showAs="${xmlEscape(document.title)}"/>
        <TLCOrganization eId="policypal" href="/ontology/organization/policypal" showAs="PolicyPal"/>
        <TLCRole eId="author" href="/ontology/role/author" showAs="Author"/>
        <TLCRole eId="editor" href="/ontology/role/editor" showAs="Editor"/>
        <TLCConcept eId="status" href="/ontology/concept/status/${xmlEscape(version.status ?? 'draft')}" showAs="${xmlEscape(version.status ?? 'draft')}"/>
      </references>
    </meta>
    <preface>
      <p class="title"><docTitle>${xmlEscape(document.title)}</docTitle></p>
      <p class="version"><docNumber>${xmlEscape(label)}</docNumber></p>
    </preface>
    <mainBody>
${body || '      <p/>\n'}    </mainBody>
  </doc>
</akomaNtoso>
`;
}
