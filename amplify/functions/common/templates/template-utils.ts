/**
 * Policy template gallery: pure helpers (no DB) used by scripts/import-templates.ts and actions/templates.ts.
 *
 *  - renderTemplate / assembleTemplate: turn JupiterOne mustache Markdown (policy + its procedures) into one
 *    Markdown document. Company-name variables become COMPANY_MARKER (filled at instantiate time); other
 *    variables become readable bracketed placeholders ("[ticketing system]").
 *  - collectFrameworkRefs / mapRefToFramework: parse JupiterOne standards files + controls-mapping.json into
 *    raw (framework, ref, procedures) refs and map them onto our framework keys.
 *  - templateStats: SCF controls covered and "gaps closed" (covered SCF controls that are currently gaps).
 *  - attributionFooter: the "Source & License" section appended to instantiated policies.
 */
import { looseRefKey, normalizeHipaaRef, parentRef } from '../governance/control-text';

export const COMPANY_MARKER = '{{company}}';
export const COMPANY_VARS = ['companyShortName', 'companyFullName', 'companyName'];

/** Section flags whose default is "off" (content dropped unless enabled). Everything else defaults to on. */
export const DEFAULT_FLAGS: Record<string, boolean> = { supportBYODandMDM: false, haveSecurityScorecard: false };

/** Providers in JupiterOne's config that are not real product names. */
const GENERIC_PROVIDERS = new Set(['', 'jupiterone', 'manual', 'code', 'tbd', 'n/a', 'none']);

export const humanize = (name: string) => (name === 'IdP' ? 'IdP'
    : name.replace(/URL$/, ' URL').replace(/([a-z])([A-Z])/g, '$1 $2').split(/\s+/).filter(Boolean)
        .map((w) => (/^[A-Z]{2,}$/.test(w) ? w : w.toLowerCase())).join(' '));

export interface RenderOptions { flags?: Record<string, boolean>; vars?: Record<string, string> }

/** Convert MkDocs admonitions ("!!! note" + 4-space indented body) into Markdown blockquotes. */
export function convertAdmonitions(md: string): string {
    const lines = md.split('\n');
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^!!!\s+(\w+)(?:\s+"([^"]*)")?\s*$/);
        if (!m) { out.push(lines[i]); continue; }
        const label = m[2] || m[1].charAt(0).toUpperCase() + m[1].slice(1);
        const body: string[] = [];
        let j = i + 1;
        while (j < lines.length && (lines[j].trim() === '' || /^ {4}|^\t/.test(lines[j]))) { body.push(lines[j].replace(/^ {4}|^\t/, '')); j++; }
        while (body.length && !body[body.length - 1].trim()) body.pop();
        while (body.length && !body[0].trim()) body.shift();
        out.push(`> **${label}**`, '>', ...body.map((b) => (b.trim() ? `> ${b}` : '>')), '');
        i = j - 1;
    }
    return out.join('\n');
}

/** Render JupiterOne mustache Markdown. */
export function renderTemplate(src: string, o: RenderOptions = {}): string {
    const flags = { ...DEFAULT_FLAGS, ...(o.flags ?? {}) };
    let s = src.replace(/\r\n/g, '\n');
    // sections, innermost first
    const re = /\{\{([#^])(\w+)\}\}([\s\S]*?)\{\{\/\2\}\}/;
    for (let guard = 0; guard < 500 && re.test(s); guard++) {
        s = s.replace(re, (_m, kind: string, name: string, body: string) => {
            const on = flags[name] ?? true;
            return (kind === '#' ? on : !on) ? body : '';
        });
    }
    s = s.replace(/^[ \t]*`?\{\{defaultRevision\}\}`?[ \t]*\n?/gm, '');
    s = s.replace(/\{\{\s*&?\s*(\w+)\s*\}\}/g, (_m, name: string) => {
        if (COMPANY_VARS.includes(name)) return COMPANY_MARKER;
        const v = o.vars?.[name];
        return v ? v : `[${humanize(name)}]`;
    });
    s = convertAdmonitions(s);
    s = s.replace(/\[([^\]]+)\]\((?![a-z]+:)[^)]*?\.md(?:#[^)]*)?\)/gi, '$1');
    return s.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** Shift ATX headings so the shallowest one becomes `level`. */
export function shiftHeadings(md: string, level: number): string {
    const levels = [...md.matchAll(/^(#{1,6})\s/gm)].map((m) => m[1].length);
    if (!levels.length) return md;
    const d = level - Math.min(...levels);
    if (!d) return md;
    return md.replace(/^(#{1,6})(\s)/gm, (_m, h: string, sp: string) => `${'#'.repeat(Math.min(6, Math.max(1, h.length + d)))}${sp}`);
}

export interface ProcedureInput { id: string; name: string; markdown: string; provider?: string }
export interface AssembleInput { title: string; policyMarkdown: string; procedures: ProcedureInput[]; flags?: Record<string, boolean> }

/**
 * Policy + procedures -> one Markdown document (no "#" title; title is stored separately).
 * Each procedure becomes a "###" section under "## Controls and Procedures" headed by its name.
 */
export function assembleTemplate(i: AssembleInput): { markdown: string; sections: { procedureId: string; heading: string }[] } {
    let policy = renderTemplate(i.policyMarkdown, { flags: i.flags });
    policy = policy.replace(/^#\s+.*\n+/, '');             // drop the H1 title
    policy = shiftHeadings(policy, 2);
    const parts = [policy];
    const sections: { procedureId: string; heading: string }[] = [];
    const procs = i.procedures.filter((p) => p.markdown.trim());
    if (procs.length) parts.push('## Controls and Procedures');
    for (const p of procs) {
        const provider = p.provider && !GENERIC_PROVIDERS.has(p.provider.trim().toLowerCase()) ? p.provider.trim() : '';
        let body = renderTemplate(p.markdown, { flags: i.flags, vars: provider ? { provider } : {} });
        body = body.replace(/^#{1,6}\s+.*\n+/, '');         // procedure's own heading -> replaced by its configured name
        body = shiftHeadings(body, 4);
        parts.push(`### ${p.name}`, body);
        sections.push({ procedureId: p.id, heading: p.name });
    }
    return { markdown: parts.filter((x) => x.trim()).join('\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n', sections };
}

/** Fill the company marker. */
export const fillCompany = (md: string, company: string) => md.split(COMPANY_MARKER).join(company.trim() || 'the Company');

/** Remaining bracketed placeholders the author still needs to fill, e.g. "[ticketing system]". */
export const listPlaceholders = (md: string) => [...new Set([...md.matchAll(/\[([a-z][a-zA-Z ]{2,40})\](?!\()/g)].map((m) => m[1]))];

// ------------------------------------------------------------------ framework refs

export interface RawRef { standard: string; ref: string; procedures: string[] }

/** Our framework key for a JupiterOne standard name (null = keep raw only). */
export function frameworkFor(standard: string): string | null {
    const s = standard.toLowerCase();
    if (/^soc\s*2/.test(s)) return 'soc2-tsc';
    if (/^hipaa/.test(s)) return 'hipaa';
    if (/800-53\s*r(ev)?\.?\s*5/.test(s)) return 'nist-800-53r5';
    if (/800-53/.test(s)) return 'nist-800-53r5';  // rev4 refs are matched exactly; withdrawn ones stay unmapped
    return null;                                   // PCI DSS 3.2.1 (we load v4), NIST CSF (not loaded), ISO 27002:2013, CIS...
}

/** Canonical standard label for raw refs (merges "SOC 2 Security" etc.). */
export function standardLabel(standard: string): string {
    const s = standard.trim();
    if (/^soc\s*2/i.test(s)) return 'SOC 2';
    if (/^hipaa/i.test(s)) return 'HIPAA';
    if (/^pci/i.test(s)) return 'PCI DSS 3.2.1';
    if (/^(nist\s*)?csf\s*v?2/i.test(s)) return 'NIST CSF 2.0';
    if (/^(nist\s*)?csf/i.test(s)) return 'NIST CSF 1.1';
    if (/800-53/i.test(s)) return 'NIST 800-53r4';
    return s;
}

/**
 * Walk a JupiterOne standard file. Two shapes are supported:
 *  - requirement objects `{ ref, mappedControls: [procId...] }`
 *  - domains whose title embeds the ref (`【CC1.1】 ...`) and whose `controls` are procedures `{ ref: procId }`.
 */
export function refsFromStandardFile(doc: any): RawRef[] {
    const standard = standardLabel(String(doc?.standard ?? ''));
    const out: RawRef[] = [];
    const walk = (n: any) => {
        if (Array.isArray(n)) { n.forEach(walk); return; }
        if (!n || typeof n !== 'object') return;
        if (typeof n.ref === 'string' && Array.isArray(n.mappedControls)) {
            const procs = n.mappedControls.map(String).filter((x: string) => x.startsWith('cp-'));
            if (procs.length) out.push({ standard, ref: n.ref.trim(), procedures: procs });
        }
        const t = typeof n.title === 'string' ? n.title.match(/【([^】]+)】/) : null;
        if (t && Array.isArray(n.controls)) {
            const procs = n.controls.map((c: any) => String(c?.ref ?? '')).filter((x: string) => x.startsWith('cp-'));
            if (procs.length) out.push({ standard, ref: t[1].trim(), procedures: procs });
        }
        for (const v of Object.values(n)) if (v && typeof v === 'object') walk(v);
    };
    walk(doc);
    return out;
}

/** controls-mapping.json: `{ procedures: [{ id, implements: [{ standard, requirements: [] }] }] }`. */
export function refsFromControlsMapping(doc: any): RawRef[] {
    const out: RawRef[] = [];
    for (const p of doc?.procedures ?? []) {
        for (const imp of p.implements ?? []) {
            for (const r of imp.requirements ?? []) out.push({ standard: standardLabel(String(imp.standard)), ref: String(r).trim(), procedures: [String(p.id)] });
        }
    }
    return out;
}

/** Merge refs by (standard, ref), unioning procedures. */
export function mergeRefs(refs: RawRef[]): RawRef[] {
    const m = new Map<string, RawRef>();
    for (const r of refs) {
        if (!r.ref) continue;
        const k = `${r.standard}|${r.ref}`;
        const e = m.get(k);
        if (e) { for (const p of r.procedures) if (!e.procedures.includes(p)) e.procedures.push(p); }
        else m.set(k, { ...r, procedures: [...r.procedures] });
    }
    return [...m.values()];
}

/** Normalise a raw ref into our ref format for a framework. */
export function normalizeRef(frameworkKey: string, ref: string): string {
    const r = ref.trim();
    if (frameworkKey === 'hipaa') return normalizeHipaaRef(r);
    if (frameworkKey === 'nist-800-53r5') return r.toUpperCase().replace(/\s+/g, '').replace(/\((\d+)\)/g, '($1)');
    if (frameworkKey === 'soc2-tsc') return r.toUpperCase().replace(/\s+/g, '');
    return r;
}

/**
 * Find our control for a raw ref. `index` maps looseRefKey(ref) -> control id for one framework.
 * HIPAA falls back to the nearest ancestor paragraph present in our catalogue.
 */
export function mapRefToFramework(frameworkKey: string, ref: string, index: Map<string, string>): string | null {
    let r: string | null = normalizeRef(frameworkKey, ref);
    while (r) {
        const id = index.get(looseRefKey(r));
        if (id) return id;
        r = frameworkKey === 'hipaa' ? parentRef(r) : null;
    }
    return null;
}

// ------------------------------------------------------------------ coverage stats

export interface TemplateControlRow { controlId: string; ref: string; framework: string; via: 'direct' | 'crosswalk' }

/**
 * scfCovered = distinct SCF controls the template addresses (directly or via crosswalk);
 * gapsClosed = those that are currently NOT covered (same definition as coverage.ts: a clause maps to the control
 * directly or via a crosswalked control). `uncoveredScfRefs` comes from COVERAGE_SQL rows with covered=false.
 */
export function templateStats(rows: TemplateControlRow[], uncoveredScfRefs: Set<string>) {
    const scf = new Set(rows.filter((r) => r.framework === 'scf').map((r) => r.ref));
    const byFramework: Record<string, number> = {};
    for (const r of rows) if (r.via === 'direct') byFramework[r.framework] = (byFramework[r.framework] ?? 0) + 1;
    let gapsClosed = 0;
    for (const ref of scf) if (uncoveredScfRefs.has(ref)) gapsClosed++;
    return { scfCovered: scf.size, gapsClosed, byFramework };
}

/** Count raw refs per standard label (framework_refs jsonb). */
export function rawRefCounts(refs: { standard: string; mapped?: boolean }[]) {
    const out: Record<string, { total: number; mapped: number }> = {};
    for (const r of refs ?? []) {
        const e = (out[r.standard] ??= { total: 0, mapped: 0 });
        e.total++; if (r.mapped) e.mapped++;
    }
    return out;
}

// ------------------------------------------------------------------ attribution

export interface AttributionInput {
    license: string; attribution: string; sourceRepo: string; sourcePath?: string | null; sourceCommit?: string | null; tailored?: boolean;
}

export const LICENSE_URLS: Record<string, string> = {
    'CC-BY-SA-4.0': 'https://creativecommons.org/licenses/by-sa/4.0/',
    'Apache-2.0': 'https://www.apache.org/licenses/LICENSE-2.0',
};

export function buildAttribution(o: { title: string; author: string; repo: string; path?: string; commit: string; license: string }): string {
    const url = `https://github.com/${o.repo}`;
    return `"${o.title}" is adapted from ${o.author}'s ${o.repo.split('/')[1]} (${url}${o.path ? `/tree/${o.commit.slice(0, 7)}/${o.path}` : ''}, commit ${o.commit.slice(0, 7)}), `
        + `licensed under ${o.license === 'CC-BY-SA-4.0' ? 'CC BY-SA 4.0' : 'Apache License 2.0'} (${LICENSE_URLS[o.license] ?? o.license}).`;
}

/** The "Source & License" section appended to every instantiated policy. */
export function attributionFooter(a: AttributionInput): string {
    const changes = ['the policy and its procedures were assembled into one document', 'template variables were replaced'];
    if (a.tailored) changes.push('the text was rewritten with AI assistance to match our house tone');
    const share = a.license === 'CC-BY-SA-4.0'
        ? 'This adapted document is shared under the same licence (CC BY-SA 4.0).'
        : 'Modified from the original; the Apache License 2.0 notice is retained.';
    return `## Source & License\n\n${a.attribution.trim()}\n\nChanges: ${changes.join('; ')}. ${share}\n`;
}

export function appendFooter(md: string, a: AttributionInput): string {
    const body = md.replace(/\n## Source & License\n[\s\S]*$/, '').trimEnd();
    return `${body}\n\n${attributionFooter(a)}`;
}

// ------------------------------------------------------------------ tone tailoring helpers

/** Split Markdown into chunks at headings, each at most `max` chars (long sections split at blank lines). */
export function chunkMarkdown(md: string, max = 2000): string[] {
    const secs = md.split(/\n(?=#{2,6}\s)/);
    const out: string[] = [];
    for (const s of secs) {
        if (s.length <= max) { if (s.trim()) out.push(s.trim()); continue; }
        let cur = '';
        for (const p of s.split(/\n\n+/)) {
            if (cur && cur.length + p.length + 2 > max) { out.push(cur.trim()); cur = ''; }
            cur += (cur ? '\n\n' : '') + p;
        }
        if (cur.trim()) out.push(cur.trim());
    }
    return out;
}

export const normHeading = (s: string | null | undefined) => String(s ?? '').replace(/[#*_`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Plan clause -> control mappings for an instantiated template. Each control is mapped once: to the clause whose
 * heading matches one of the control's template sections (procedure names), else to the first clause.
 */
export function planClauseMappings(
    clauses: { clauseId: string; heading?: string | null }[],
    controls: { controlId: string; sections: string[] }[],
): { clauseId: string; controlId: string }[] {
    if (!clauses.length) return [];
    const byHeading = new Map<string, string>();
    for (const c of clauses) { const h = normHeading(c.heading); if (h && !byHeading.has(h)) byHeading.set(h, c.clauseId); }
    return controls.map((ct) => {
        const hit = ct.sections.map((s) => byHeading.get(normHeading(s))).find(Boolean);
        return { clauseId: hit ?? clauses[0].clauseId, controlId: ct.controlId };
    });
}
