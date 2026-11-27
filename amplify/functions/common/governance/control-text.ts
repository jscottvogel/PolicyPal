/**
 * Control text: fill the full text of crosswalk "stub" controls (metadata.stub=true).
 *
 *  - HIPAA  (45 CFR Part 164)       — eCFR versioner API, US Government work (public domain).
 *  - GDPR   (Regulation (EU) 2016/679) — EUR-Lex / Publications Office Cellar; reuse permitted with
 *            attribution (Commission Decision 2011/833/EU): "© European Union, https://eur-lex.europa.eu".
 *  - ISO/IEC 27001, PCI DSS, AICPA TSC — COPYRIGHTED. Text must come from the customer's own licensed
 *            copy via CSV/XLSX upload (parseLicensedTable + upsertControlText). Never fetched.
 */
type Sql = { query: (text: string, params?: any[]) => Promise<any> };
const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.rows ?? []);

export interface ControlText { ref: string; title: string; text: string; family?: string }

export const ECFR_TITLES_URL = 'https://www.ecfr.gov/api/versioner/v1/titles.json';
export const ecfrPartUrl = (date: string, title = 45, part = 164) =>
    `https://www.ecfr.gov/api/versioner/v1/full/${date}/title-${title}.xml?part=${part}`;
export const GDPR_CELEX = '32016R0679';
/** EUR-Lex HTML endpoint is behind a bot challenge (HTTP 202); the Publications Office Cellar serves the same OJ XHTML. */
export const GDPR_URLS = [
    `http://publications.europa.eu/resource/celex/${GDPR_CELEX}`,
    `https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:${GDPR_CELEX}`,
];
export const EURLEX_ATTRIBUTION = '© European Union, https://eur-lex.europa.eu/eli/reg/2016/679/oj — Regulation (EU) 2016/679 (GDPR), reused under Commission Decision 2011/833/EU';
export const LICENSED_FRAMEWORKS = ['iso27001-2022', 'pci-dss-4', 'soc2-tsc'];

// ---------------------------------------------------------------- text helpers
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', sect: '§', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };
export const decodeEntities = (s: string) =>
    s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m);
export const stripTags = (s: string) => decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/[\s\u00a0]+/g, ' ').trim();

// ---------------------------------------------------------------- normalizers
/** "45 CFR § 164.308(a)(1)(ii)(A)" / "164.308 (a)(1)" / "§164.308(a)(1)" -> "§ 164.308(a)(1)(ii)(A)". */
export function normalizeHipaaRef(ref: string): string {
    let r = ref.trim().replace(/^45\s*C\.?F\.?R\.?\s*(part\s*)?/i, '').replace(/^§+\s*/, '').replace(/\s+/g, '');
    r = r.replace(/^(\d{3})\.(\d+)/, '$1.$2');
    const m = r.match(/^(\d{3}\.\d+)((?:\([A-Za-z0-9]+\))*)/);
    if (!m) return ref.trim();
    return `§ ${m[1]}${m[2]}`;
}

/** "Art. 5(1)(f)" / "Article 5.1(f)" / "Art 5.1.f" / "GDPR Article 13(2)" -> "Article 5.1(f)". */
export function normalizeGdprRef(ref: string): string {
    const r = ref.trim().replace(/^(EU\s*)?GDPR\s*/i, '').replace(/^art(icle)?\.?\s*/i, '');
    const m = r.match(/^(\d+)\s*(?:[.(]\s*(\d+)\s*\)?)?\s*(?:[.(]?\s*\(?([a-z]{1,2})\)?)?/i);
    if (!m || !/^\d+/.test(r)) return ref.trim();
    return `Article ${m[1]}${m[2] ? `.${m[2]}` : ''}${m[3] ? `(${m[3].toLowerCase()})` : ''}`;
}

/** Loose match key for licensed frameworks: case/space-insensitive ("CC 6.1" == "cc6.1", "A.5.15" == "a 5.15"? no: dots kept). */
export const looseRefKey = (ref: string) => ref.toLowerCase().replace(/^(§|article|art\.?)\s*/, '').replace(/[\s_]+/g, '');

export const normalizerFor = (frameworkKey: string): ((r: string) => string) =>
    frameworkKey === 'hipaa' ? normalizeHipaaRef : frameworkKey === 'gdpr' ? normalizeGdprRef : (r) => r.trim().replace(/\s+/g, ' ');

/** Parent ref (strip last "(x)" group, or ".N" for GDPR "Article 5.1"): "§ 164.308(a)(1)" -> "§ 164.308(a)". */
export function parentRef(ref: string): string | null {
    if (/\([^()]+\)$/.test(ref)) return ref.replace(/\([^()]+\)$/, '');
    const g = ref.match(/^(Article \d+)\.\d+$/);
    return g ? g[1] : null;
}

// ---------------------------------------------------------------- eCFR (HIPAA)
const ROMAN = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'xi', 'xii', 'xiii', 'xiv', 'xv', 'xvi', 'xvii', 'xviii', 'xix', 'xx', 'xxi', 'xxii', 'xxiii', 'xxiv', 'xxv'];
type LevelType = 'lower' | 'digit' | 'roman' | 'upper';
const LEVELS: LevelType[] = ['lower', 'digit', 'roman', 'upper', 'digit', 'roman', 'upper'];
const typeMatches = (t: LevelType, s: string) =>
    t === 'digit' ? /^\d+$/.test(s) : t === 'roman' ? ROMAN.includes(s) : t === 'upper' ? /^[A-Z]{1,2}$/.test(s) : /^[a-z]{1,2}$/.test(s);
const FIRST: Record<LevelType, string> = { lower: 'a', digit: '1', roman: 'i', upper: 'A' };
const succ = (t: LevelType, s: string): string => {
    if (t === 'digit') return String(Number(s) + 1);
    if (t === 'roman') return ROMAN[ROMAN.indexOf(s) + 1] ?? '';
    if (s.length === 1 && s !== 'z' && s !== 'Z') return String.fromCharCode(s.charCodeAt(0) + 1);
    return s.length === 1 ? (t === 'lower' ? 'aa' : 'AA') : s[0] === s[1] ? String.fromCharCode(s.charCodeAt(0) + 1).repeat(2) : '';
};

export interface OutlineItem { level: number; label: string }

/** Place a CFR paragraph designation in the outline stack (returns the new stack). */
export function placeLabel(stack: OutlineItem[], label: string): OutlineItem[] {
    const top = stack.length ? stack[stack.length - 1].level : -1;
    // 1) first child of the deepest level
    if (top + 1 < LEVELS.length && label === FIRST[LEVELS[top + 1]]) return [...stack, { level: top + 1, label }];
    // 2) successor sibling at the deepest matching level
    for (let i = stack.length - 1; i >= 0; i--) {
        const t = LEVELS[stack[i].level];
        if (typeMatches(t, label) && succ(t, stack[i].label) === label) return [...stack.slice(0, i), { level: stack[i].level, label }];
    }
    // 3) fallback: shallowest level whose type matches (may skip one level, e.g. "(c)(1)(A)" without a roman level)
    for (let l = 0; l < Math.min(top + 3, LEVELS.length); l++) {
        if (typeMatches(LEVELS[l], label)) return [...stack.filter((s) => s.level < l), { level: l, label }];
    }
    return stack;
}

const LEAD_LABELS = /^((?:\s*\((?:[a-z]{1,2}|[A-Z]{1,2}|\d+|[ivx]+)\))+)\s*/;
const splitLabels = (s: string) => [...s.matchAll(/\(([A-Za-z0-9]+)\)/g)].map((m) => m[1]);

interface Para { path: string[]; heading?: string; text: string }

/** Parse eCFR full-text XML for a part into ref -> {title, text} (sections + every paragraph). */
export function parseEcfrPart(xml: string): ControlText[] {
    const out: ControlText[] = [];
    const sectionRe = /<DIV8\s+N="([\d.]+)"\s+TYPE="SECTION"[^>]*>([\s\S]*?)<\/DIV8>/g;
    for (const sm of xml.matchAll(sectionRe)) {
        const sec = sm[1];
        const body = sm[2];
        const head = stripTags(body.match(/<HEAD>([\s\S]*?)<\/HEAD>/)?.[1] ?? '').replace(/^§\s*[\d.]+\s*/, '');
        const family = `§ ${sec} ${head}`.trim();
        const paras: Para[] = [];
        let stack: OutlineItem[] = [];
        const loose: string[] = [];
        for (const pm of body.matchAll(/<P>([\s\S]*?)<\/P>/g)) {
            // italic designations (paragraph levels 5/6) are written "(<I>1</I>)"
            let rest = decodeEntities(pm[1]).replace(/\(<I>([0-9ivxA-Z]+)<\/I>\)/g, '($1)');
            if (!LEAD_LABELS.test(rest)) {
                const txt = stripTags(rest);
                if (paras.length) paras[paras.length - 1].text += `\n${txt}`; else loose.push(txt);
                continue;
            }
            // "(b)(1) <I>Standard: X.</I> (i) text" and "(e) <I>Heading</I>—(1) <I>Sub.</I> text":
            // a label run, optional italic heading, then possibly a nested label run.
            for (;;) {
                const lead = rest.match(LEAD_LABELS);
                if (!lead) break;
                for (const lab of splitLabels(lead[1])) stack = placeLabel(stack, lab);
                rest = rest.slice(lead[0].length);
                const italic = rest.match(/^\s*<I>([\s\S]*?)<\/I>/);
                const heading = italic ? stripTags(italic[1]).replace(/[.:\u2014\s]+$/, '') : undefined;
                const after = italic ? rest.slice(italic[0].length) : rest;
                const nested = italic ? after.match(/^[\s\u2014:.]*(?=\((?:[a-z]{1,2}|[A-Z]{1,2}|\d+|[ivx]+)\)\s)/) : null;
                if (nested) { paras.push({ path: stack.map((s) => s.label), heading, text: '' }); rest = after.slice(nested[0].length); continue; }
                paras.push({ path: stack.map((s) => s.label), heading, text: stripTags(after) });
                break;
            }
        }
        const ref = (p: string[]) => `§ ${sec}${p.map((x) => `(${x})`).join('')}`;
        // section-level entry
        const secText = [loose.join('\n'), ...paras.filter((p) => p.path.length === 1).map((p) => `(${p.path[0]}) ${p.text}`)].filter(Boolean).join('\n');
        out.push({ ref: `§ ${sec}`, title: head || `§ ${sec}`, text: secText.slice(0, 8000), family });
        const byRef = new Map<string, ControlText>();
        for (const p of paras) {
            const r = ref(p.path);
            const existing = byRef.get(r);
            if (existing) { if (p.text) existing.text += `\n${p.text}`; continue; }
            const title = p.heading || firstSentence(p.text) || r;
            const ct = { ref: r, title, text: p.text, family };
            byRef.set(r, ct);
            out.push(ct);
        }
        // Append descendants' text so parent paragraphs read completely.
        for (const p of paras) {
            for (let k = p.path.length - 1; k >= 1; k--) {
                const anc = byRef.get(ref(p.path.slice(0, k)));
                if (anc && anc.text.length < 8000) anc.text += `\n${'  '.repeat(p.path.length - k)}${p.path.map((x) => `(${x})`).slice(k).join('')} ${p.text}`;
            }
        }
    }
    for (const c of out) c.text = c.text.slice(0, 8000);
    return out;
}

const firstSentence = (t: string) => {
    const s = t.split(/(?<=[.;:])\s/)[0] ?? t;
    return s.length > 140 ? `${s.slice(0, 137)}…` : s;
};

// ---------------------------------------------------------------- EUR-Lex (GDPR)
/** Return top-level <table>…</table> blocks and the html with them removed. */
function topLevelTables(html: string): { tables: string[]; rest: string } {
    const tables: string[] = [];
    let rest = '', i = 0;
    const re = /<\/?table\b[^>]*>/gi;
    let depth = 0, start = -1, m: RegExpExecArray | null;
    while ((m = re.exec(html))) {
        if (m[0][1] !== '/') { if (depth === 0) { rest += html.slice(i, m.index); start = m.index; } depth++; }
        else if (depth > 0) { depth--; if (depth === 0) { tables.push(html.slice(start, re.lastIndex)); i = re.lastIndex; } }
    }
    rest += html.slice(i);
    return { tables, rest };
}

/** Parse the OJ XHTML of Regulation 2016/679 into "Article N", "Article N.M", "Article N.M(x)" entries. */
export function parseGdprHtml(html: string): ControlText[] {
    const out: ControlText[] = [];
    const starts = [...html.matchAll(/<div class="eli-subdivision" id="art_(\d+)">/g)];
    for (let a = 0; a < starts.length; a++) {
        const num = starts[a][1];
        const end = a + 1 < starts.length ? starts[a + 1].index! : html.indexOf('</body>') > 0 ? html.indexOf('</body>') : html.length;
        let body = html.slice(starts[a].index!, end);
        // cut at the next chapter/section boundary marker if present
        const cut = body.search(/<div class="eli-subdivision" id="(cpt|tis)_/);
        if (cut > 0) body = body.slice(0, cut);
        const title = stripTags(body.match(/<p class="oj-sti-art">([\s\S]*?)<\/p>/)?.[1] ?? '');
        const family = `Article ${num}${title ? ` – ${title}` : ''}`;
        const artRef = `Article ${num}`;
        const paraRe = new RegExp(`<div id="0*${num}\\.(\\d{3})">`, 'g');
        const pstarts = [...body.matchAll(paraRe)];
        const pieces: { n: string | null; html: string }[] = pstarts.length
            ? pstarts.map((p, i) => ({ n: String(Number(p[1])), html: body.slice(p.index!, i + 1 < pstarts.length ? pstarts[i + 1].index : body.length) }))
            : [{ n: null, html: body.replace(/<p[^>]*class="oj-(ti|sti)-art"[^>]*>[\s\S]*?<\/p>/g, '') }];
        const artLines: string[] = [];
        for (const piece of pieces) {
            const { tables, rest } = topLevelTables(piece.html);
            const lead = stripTags(rest.replace(/<p[^>]*class="oj-(ti|sti)-art"[^>]*>[\s\S]*?<\/p>/g, '')).replace(/^\d+\.\s+/, '');
            const points: { label: string; text: string }[] = [];
            for (const t of tables) {
                const tt = stripTags(t);
                const m = tt.match(/^\(([a-z]{1,2})\)\s*([\s\S]*)$/);
                if (m) points.push({ label: m[1], text: m[2] });
                else if (points.length) points[points.length - 1].text += ` ${tt}`;
            }
            const full = [lead, ...points.map((p) => `(${p.label}) ${p.text}`)].filter(Boolean).join('\n');
            artLines.push(piece.n ? `${piece.n}. ${full}` : full);
            if (piece.n) {
                const pref = `${artRef}.${piece.n}`;
                out.push({ ref: pref, title: `${family} – paragraph ${piece.n}`, text: full.slice(0, 8000), family });
                for (const p of points) out.push({ ref: `${pref}(${p.label})`, title: `${family} – ${piece.n}(${p.label})`, text: `${lead}\n(${p.label}) ${p.text}`.slice(0, 8000), family });
            } else {
                for (const p of points) out.push({ ref: `${artRef}(${p.label})`, title: `${family} – (${p.label})`, text: `${lead}\n(${p.label}) ${p.text}`.slice(0, 8000), family });
            }
        }
        out.unshift({ ref: artRef, title: title || artRef, text: artLines.join('\n').slice(0, 8000), family });
    }
    // keep unique refs (first wins), articles first
    const seen = new Set<string>();
    return out.filter((c) => (seen.has(c.ref) ? false : (seen.add(c.ref), true)));
}

// ---------------------------------------------------------------- licensed CSV / XLSX
/** Minimal RFC-4180 CSV parser (quotes, escaped quotes, CRLF, embedded newlines). */
export function parseCsv(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [], cell = '', q = false;
    const s = text.replace(/^\uFEFF/, '');
    const delim = (s.split(/\r?\n/)[0].match(/;/g)?.length ?? 0) > (s.split(/\r?\n/)[0].match(/,/g)?.length ?? 0) ? ';' : (s.split(/\r?\n/)[0].includes('\t') && !s.split(/\r?\n/)[0].includes(',') ? '\t' : ',');
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (q) {
            if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; }
            else cell += ch;
        } else if (ch === '"') q = true;
        else if (ch === delim) { row.push(cell); cell = ''; }
        else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && s[i + 1] === '\n') i++;
            row.push(cell); cell = '';
            if (row.some((c) => c.trim())) rows.push(row);
            row = [];
        } else cell += ch;
    }
    row.push(cell);
    if (row.some((c) => c.trim())) rows.push(row);
    return rows;
}

const H_REF = /^(ref(erence)?|id|#|no\.?|number|control(\s*(id|ref|#|no\.?|number|identifier))?|requirement(\s*(id|#|no\.?|number))?|criteri(a|on)(\s*(id|ref|#|no\.?|number))?|clause|section|annex\s*a\s*(control|ref)?|tsc\s*(ref|id)?|pci\s*dss\s*(ref|requirement)?)$/i;
const H_TITLE = /^(title|name|heading|short\s*name|control\s*(name|title)|requirement\s*(name|title)|criteri(a|on)\s*(name|title)|point\s*of\s*focus)$/i;
const H_TEXT = /(text|description|statement|requirement|criteria|criterion|guidance|detail|objective|control)/i;
const H_FAMILY = /(family|domain|category|group|theme|chapter|principle|section\s*name|series)/i;

export interface HeaderMap { headerRow: number; ref: number; title: number; text: number; family: number }

/** Detect (ref, title, text, family) columns among the first 10 rows. */
export function detectHeaders(rows: string[][]): HeaderMap | null {
    for (let r = 0; r < Math.min(10, rows.length); r++) {
        const h = rows[r].map((x) => String(x ?? '').trim());
        const ref = h.findIndex((x) => H_REF.test(x));
        if (ref < 0) continue;
        const used = new Set([ref]);
        const pick = (re: RegExp) => { const i = h.findIndex((x, j) => !used.has(j) && re.test(x)); if (i >= 0) used.add(i); return i; };
        const title = pick(H_TITLE);
        const family = pick(H_FAMILY);
        const text = pick(H_TEXT);
        if (text < 0 && title < 0) continue;
        return { headerRow: r, ref, title, text, family };
    }
    return null;
}

/** Turn a parsed table (CSV rows or XLSX cell text) into ControlText rows. */
export function tableToControls(rows: string[][]): ControlText[] {
    const hm = detectHeaders(rows);
    if (!hm) throw new Error('Could not detect columns: need a ref column (e.g. Ref/Control/Requirement/Criteria) and a text or title column (e.g. Description/Text)');
    const out: ControlText[] = [];
    for (const r of rows.slice(hm.headerRow + 1)) {
        const ref = String(r[hm.ref] ?? '').trim();
        if (!ref) continue;
        const text = hm.text >= 0 ? String(r[hm.text] ?? '').trim() : '';
        const title = hm.title >= 0 ? String(r[hm.title] ?? '').trim() : '';
        out.push({ ref, title: title || firstSentence(text) || ref, text, family: hm.family >= 0 ? String(r[hm.family] ?? '').trim() || undefined : undefined });
    }
    return out;
}

export async function parseXlsxTable(buf: ArrayBuffer | Buffer): Promise<ControlText[]> {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as any);
    const cell = (v: any): string => v == null ? '' : typeof v === 'object' ? (v.richText ? v.richText.map((x: any) => x.text).join('') : v.text ?? (v.result != null ? String(v.result) : '')) : String(v);
    let lastErr: any;
    for (const ws of wb.worksheets) {
        const rows: string[][] = [];
        ws.eachRow((row) => { rows.push((row.values as any[]).slice(1).map(cell)); });
        try { const r = tableToControls(rows); if (r.length) return r; } catch (e) { lastErr = e; }
    }
    throw lastErr ?? new Error('No rows found');
}

// ---------------------------------------------------------------- DB upsert
export interface UpsertOptions {
    frameworkKey: string;
    frameworkName?: string;
    source: string;                       // ecfr | eur-lex | licensed-upload
    meta?: Record<string, unknown>;       // merged into metadata (retrieved, attribution, licenseNote…)
    insertUnmatched?: boolean | ((c: ControlText) => boolean);
    ancestorFallback?: boolean;           // fill unmatched stubs from nearest ancestor's text
    normalize?: (ref: string) => string;
}
export interface UpsertResult {
    frameworkKey: string; parsed: number; dbControls: number; stubsBefore: number;
    matched: number; ancestorFilled: number; inserted: number; unmatchedDb: string[]; matchRate: number;
}

export async function upsertControlText(sql: Sql, items: ControlText[], o: UpsertOptions): Promise<UpsertResult> {
    const norm = o.normalize ?? normalizerFor(o.frameworkKey);
    const key = (r: string) => looseRefKey(norm(r));
    await sql.query(`INSERT INTO control_framework (key, name, source) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING`,
        [o.frameworkKey, o.frameworkName ?? o.frameworkKey, o.source]);
    const [fw] = rowsOf(await sql.query(`SELECT id FROM control_framework WHERE key = $1`, [o.frameworkKey]));
    const db = rowsOf(await sql.query(`SELECT id, ref, metadata FROM control WHERE framework_id = $1`, [fw.id]));
    const byKey = new Map<string, ControlText>();
    for (const it of items) { const k = key(it.ref); if (!byKey.has(k)) byKey.set(k, it); }
    const meta = { source: o.source, ...(o.meta ?? {}) };
    const upd: { id: string; title: string; text: string; family: string | null; meta: any }[] = [];
    const seenKeys = new Set<string>();
    const unmatched: string[] = [];
    let ancestorFilled = 0;
    const stubsBefore = db.filter((d) => d.metadata?.stub).length;
    for (const d of db) {
        const k = key(d.ref);
        seenKeys.add(k);
        const hit = byKey.get(k);
        if (hit) { upd.push({ id: d.id, title: hit.title, text: hit.text, family: hit.family ?? null, meta }); continue; }
        if (o.ancestorFallback && d.metadata?.stub) {
            let p = parentRef(norm(d.ref)), anc: ControlText | undefined;
            while (p && !(anc = byKey.get(key(p)))) p = parentRef(p);
            if (anc) {
                ancestorFilled++;
                upd.push({ id: d.id, title: `${norm(d.ref)} (see ${anc.ref}: ${anc.title})`, text: anc.text, family: anc.family ?? null, meta: { ...meta, textFrom: anc.ref } });
                continue;
            }
        }
        if (d.metadata?.stub) unmatched.push(d.ref);
    }
    const matched = upd.filter((u) => !u.meta.textFrom).length;
    for (let i = 0; i < upd.length; i += 200) {
        const b = upd.slice(i, i + 200);
        await sql.query(`
            UPDATE control c SET title = u.title, description = u.text, family = COALESCE(u.family, c.family),
                   metadata = (c.metadata - 'stub') || u.meta
            FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::jsonb[]) AS u(id, title, text, family, meta)
            WHERE c.id = u.id`,
            [b.map((x) => x.id), b.map((x) => x.title), b.map((x) => x.text), b.map((x) => x.family), b.map((x) => JSON.stringify(x.meta))]);
    }
    let inserted = 0;
    if (o.insertUnmatched) {
        const pred = typeof o.insertUnmatched === 'function' ? o.insertUnmatched : () => true;
        const ins = items.filter((it) => !seenKeys.has(key(it.ref)) && pred(it));
        const dedup = [...new Map(ins.map((x) => [key(x.ref), x])).values()];
        for (let i = 0; i < dedup.length; i += 200) {
            const b = dedup.slice(i, i + 200);
            const r = rowsOf(await sql.query(`
                INSERT INTO control (framework_id, ref, title, description, family, metadata)
                SELECT $1, u.ref, u.title, u.text, u.family, $6::jsonb
                FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS u(ref, title, text, family)
                ON CONFLICT (framework_id, ref) DO NOTHING RETURNING id`,
                [fw.id, b.map((x) => norm(x.ref)), b.map((x) => x.title), b.map((x) => x.text), b.map((x) => x.family ?? null), JSON.stringify({ ...meta, inserted: true })]));
            inserted += r.length;
        }
    }
    return {
        frameworkKey: o.frameworkKey, parsed: items.length, dbControls: db.length, stubsBefore,
        matched, ancestorFilled, inserted, unmatchedDb: unmatched,
        matchRate: stubsBefore ? Math.round((matched / db.length) * 1000) / 10 : 0,
    };
}

// ---------------------------------------------------------------- fetchers (scripts only)
export async function fetchHipaa(): Promise<{ date: string; xml: string }> {
    const t: any = await (await fetch(ECFR_TITLES_URL)).json();
    const date = t.titles.find((x: any) => x.number === 45)?.up_to_date_as_of;
    if (!date) throw new Error('eCFR: title 45 date not found');
    const r = await fetch(ecfrPartUrl(date));
    if (!r.ok) throw new Error(`eCFR fetch failed: ${r.status}`);
    return { date, xml: await r.text() };
}

export async function fetchGdpr(): Promise<{ url: string; html: string }> {
    for (const url of GDPR_URLS) {
        const r = await fetch(url, { headers: { Accept: 'application/xhtml+xml,text/html', 'Accept-Language': 'eng,en' } });
        const html = await r.text();
        if (r.ok && r.status === 200 && html.includes('id="art_1"')) return { url: r.url || url, html };
    }
    throw new Error('GDPR text could not be fetched from EUR-Lex / Cellar');
}
