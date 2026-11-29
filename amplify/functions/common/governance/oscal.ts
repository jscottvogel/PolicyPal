/**
 * NIST OSCAL helpers: catalog parsing/loading and component-definition export.
 */
import { createHash } from 'crypto';

export interface ParsedControl {
    ref: string;          // AC-2, AC-2(1)
    oscalId: string;      // ac-2, ac-2.1
    title: string;
    description: string;
    family: string;
    metadata: Record<string, unknown>;
}

export interface ParsedCatalog {
    title: string;
    version: string;
    controls: ParsedControl[];
}

/** ac-2 -> AC-2 ; ac-2.1 -> AC-2(1) */
export const oscalIdToRef = (id: string): string => {
    const [base, ...enh] = id.split('.');
    return base.toUpperCase() + enh.map((e) => `(${e})`).join('');
};

/**
 * Ref -> valid OSCAL token (control-id): must start with a letter or '_', chars [A-Za-z0-9_.-]; we lowercase.
 * AC-2 -> ac-2 ; AC-2(1) -> ac-2.1 ; IAC-01 -> iac-01 ; 'Art 39' -> art-39 ; '164.308(a)(1)' -> c-164.308.a.1
 */
export const refToOscalId = (ref: string): string => {
    let s = String(ref ?? '').trim().toLowerCase()
        .replace(/\(([^)]*)\)/g, '.$1')       // parentheses -> dotted segments
        .replace(/[\s/,:;]+/g, '-')            // spaces & separators -> '-'
        .replace(/[^a-z0-9_.-]/g, '')          // drop anything else (§, quotes, non-ASCII)
        .replace(/-{2,}/g, '-').replace(/\.{2,}/g, '.').replace(/[-.]+$/g, '').replace(/^[-.]+/g, '');
    if (!s) s = 'unknown';
    return /^[a-z_]/.test(s) ? s : `c-${s}`;
};

/** OSCAL TokenDatatype (ASCII subset we emit). */
export const OSCAL_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** RFC 4122 UUID v5 (SHA-1, name-based) — deterministic, no deps. */
export function uuidv5(name: string, namespace: string = POLICYPAL_UUID_NS): string {
    const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
    if (ns.length !== 16) throw new Error('invalid namespace uuid');
    const h = createHash('sha1').update(ns).update(Buffer.from(name, 'utf8')).digest();
    const b = h.subarray(0, 16);
    b[6] = (b[6] & 0x0f) | 0x50;
    b[8] = (b[8] & 0x3f) | 0x80;
    const x = b.toString('hex');
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
/** Fixed PolicyPal UUID v5 namespace (arbitrary constant; never change it or exported UUIDs change). */
export const POLICYPAL_UUID_NS = 'a3f1c0de-5b7e-5c2a-9d41-0e6f3b2c7a19';

const resolveParams = (prose: string, params: Record<string, string>) =>
    prose.replace(/\{\{\s*insert:\s*param,\s*([\w.-]+)\s*\}\}/g, (_m, id) => params[id] ?? `[${id}]`);

const partProse = (part: any, params: Record<string, string>, depth = 0): string => {
    const lines: string[] = [];
    const label = part.props?.find((p: any) => p.name === 'label')?.value;
    if (part.prose) lines.push(`${'  '.repeat(depth)}${label ? label + ' ' : ''}${resolveParams(part.prose, params)}`);
    for (const sub of part.parts ?? []) lines.push(partProse(sub, params, part.prose ? depth + 1 : depth));
    return lines.filter(Boolean).join('\n');
};

const paramLabel = (p: any) =>
    p.label ? `organization-defined ${p.label}` : p.select?.choice ? p.select.choice.join(' | ') : p.id;

export function parseCatalog(json: any): ParsedCatalog {
    const cat = json.catalog ?? json;
    if (!cat?.metadata) throw new Error('Not an OSCAL catalog (missing catalog.metadata)');
    const out: ParsedControl[] = [];
    const visit = (ctrl: any, family: string, parentRef?: string, inherited: Record<string, string> = {}) => {
        const params = { ...inherited };
        for (const p of ctrl.params ?? []) params[p.id] = `[Assignment: ${paramLabel(p)}]`;
        const statement = (ctrl.parts ?? []).find((p: any) => p.name === 'statement');
        const status = ctrl.props?.find((p: any) => p.name === 'status')?.value;
        const ref = oscalIdToRef(ctrl.id);
        out.push({
            ref,
            oscalId: ctrl.id,
            title: ctrl.title ?? ref,
            description: statement ? partProse(statement, params) : '',
            family,
            metadata: {
                oscalId: ctrl.id,
                class: ctrl.class,
                ...(parentRef ? { parent: parentRef, enhancement: true } : {}),
                ...(status ? { status } : {}),
            },
        });
        for (const sub of ctrl.controls ?? []) visit(sub, family, ref, params);
    };
    const walkGroup = (g: any, family: string) => {
        for (const c of g.controls ?? []) visit(c, family);
        for (const sg of g.groups ?? []) walkGroup(sg, family);
    };
    for (const g of cat.groups ?? []) walkGroup(g, g.title ?? g.id);
    for (const c of cat.controls ?? []) visit(c, 'Ungrouped');
    return { title: cat.metadata.title, version: cat.metadata.version ?? '', controls: out };
}

type Sql = { query: (text: string, params?: any[]) => Promise<any> };
const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.rows ?? []);

/** Upsert framework + controls (batched). Returns control count. */
export async function loadCatalog(
    sql: Sql, parsed: ParsedCatalog, key: string, name?: string, source = 'oscal-catalog',
): Promise<{ frameworkId: string; controls: number }> {
    const fw = rowsOf(await sql.query(
        `INSERT INTO control_framework (key, name, version, source) VALUES ($1,$2,$3,$4)
         ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, version = EXCLUDED.version, source = EXCLUDED.source
         RETURNING id`, [key, name ?? parsed.title, parsed.version, source]));
    const frameworkId = fw[0].id;
    const B = 250;
    for (let i = 0; i < parsed.controls.length; i += B) {
        const batch = parsed.controls.slice(i, i + B);
        await sql.query(
            `INSERT INTO control (framework_id, ref, title, description, family, metadata)
             SELECT $1, r, t, d, f, m::jsonb FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS x(r,t,d,f,m)
             ON CONFLICT (framework_id, ref) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description,
               family = EXCLUDED.family, metadata = control.metadata || EXCLUDED.metadata`,
            [frameworkId, batch.map((c) => c.ref), batch.map((c) => c.title), batch.map((c) => c.description),
                batch.map((c) => c.family), batch.map((c) => JSON.stringify(c.metadata))]);
    }
    return { frameworkId, controls: parsed.controls.length };
}

export const NIST_CATALOG_URL =
    'https://raw.githubusercontent.com/usnistgov/oscal-content/main/nist.gov/SP800-53/rev5/json/NIST_SP-800-53_rev5_catalog.json';

// ------------------------- component-definition export -------------------------
// The export documents POLICY coverage: statements say what our written policies require, they are NOT evidence
// that controls are implemented. Only approved mappings on in-force, unchanged clauses are exported (the caller's
// query must filter with countingMapping() from coverage.ts).
export interface MappingRow {
    frameworkKey: string;
    frameworkName: string;
    frameworkVersion?: string | null;
    controlRef: string;
    clauseId: string;
    clauseText: string;
    eid: string;
    documentTitle: string;
    rationale?: string | null;
    approvedBy?: string | null;
    approvedAt?: string | Date | null;
    /** Attribution of the open-source template the policy was instantiated from, if any. */
    templateAttribution?: string | null;
    /** R3a: set only when the control is 'tested' with a passing, non-overdue latest test. */
    testedAt?: string | Date | null;
    testNextDue?: string | Date | null;
}

export const PP_NS = 'https://policypal.example/ns/oscal';
export const SCF_ATTRIBUTION =
    'Secure Controls Framework (SCF) control identifiers and names are (c) Secure Controls Framework Council, LLC, '
    + 'licensed under CC BY-ND 4.0 (https://creativecommons.org/licenses/by-nd/4.0/) and reproduced without modification.';
export const TEMPLATE_ATTRIBUTION =
    'Policy text instantiated from open-source templates (e.g. JupiterOne security-policy-templates) is licensed under '
    + 'CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/); adaptations are shared under the same license.';
export const POLICY_DOC_DISCLAIMER =
    'Policy documentation only: each statement records that an approved, in-force policy clause addresses the control. '
    + 'It is not evidence that the control is implemented or operating effectively.';

/** OSCAL StringDatatype forbids leading/trailing whitespace and empty strings. */
const ostr = (v: unknown, fallback = '-') => {
    const s = String(v ?? '').replace(/\s+/g, ' ').trim();
    return s || fallback;
};

export function buildComponentDefinition(
    rows: MappingRow[],
    opts: { title?: string; sourceUri?: (k: string) => string; now?: string } = {},
) {
    const now = opts.now ?? new Date().toISOString();
    const bySource = new Map<string, MappingRow[]>();
    for (const r of rows) bySource.set(r.frameworkKey, [...(bySource.get(r.frameworkKey) ?? []), r]);
    const keys = [...bySource.keys()].sort();
    const sourceUri = opts.sourceUri ?? ((k: string) => (k === 'nist-800-53r5' ? NIST_CATALOG_URL : `urn:policypal:framework:${encodeURIComponent(k)}`));
    const controlImplementations = keys.map((key) => {
        const list = bySource.get(key)!;
        const byCtrl = new Map<string, MappingRow[]>();
        for (const r of list) {
            const id = refToOscalId(r.controlRef);
            byCtrl.set(id, [...(byCtrl.get(id) ?? []), r]);
        }
        return {
            uuid: uuidv5(`control-implementation:${key}`),
            source: sourceUri(key),
            description: `Documented policy coverage (policy documentation, not implementation evidence) of ${list[0].frameworkName}${list[0].frameworkVersion ? ' ' + list[0].frameworkVersion : ''} by PolicyPal-managed policy clauses.`,
            props: [
                { name: 'framework', ns: PP_NS, value: ostr(key) },
                { name: 'coverage-basis', ns: PP_NS, value: 'policy-documented' },
            ],
            'implemented-requirements': [...byCtrl.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([controlId, ms]) => ({
                uuid: uuidv5(`implemented-requirement:${key}:${controlId}`),
                'control-id': controlId,
                description: ms.map((m) => `Policy states [${ostr(m.documentTitle)} §${ostr(m.eid)}]: ${ostr(m.clauseText, '(no text)')}`).join('\n\n'),
                props: [
                    // Policy documentation alone stays 'planned'; 'implemented' only when the control passed an independent test (R3a).
                    { name: 'implementation-status', ns: PP_NS, value: ms.some((m) => m.testedAt) ? 'implemented' : 'planned' },
                    { name: 'evidence-type', ns: PP_NS, value: 'policy-documented' },
                    ...(() => {
                        const t = ms.find((m) => m.testedAt);
                        const d = (v: any) => ostr(v instanceof Date ? v.toISOString() : v);
                        return t ? [{ name: 'control-tested-at', ns: PP_NS, value: d(t.testedAt) },
                            ...(t.testNextDue ? [{ name: 'control-test-next-due', ns: PP_NS, value: d(t.testNextDue) }] : [])] : [];
                    })(),
                    { name: 'control-ref', ns: PP_NS, value: ostr(ms[0].controlRef) },
                    ...ms.flatMap((m) => [
                        { name: 'policy-document', ns: PP_NS, value: ostr(m.documentTitle) },
                        { name: 'clause-eid', ns: PP_NS, value: ostr(m.eid) },
                        { name: 'clause-id', ns: PP_NS, value: ostr(m.clauseId) },
                        ...(m.approvedAt ? [{ name: 'mapping-approved-at', ns: PP_NS, value: ostr(m.approvedAt instanceof Date ? m.approvedAt.toISOString() : m.approvedAt) }] : []),
                    ]),
                ],
                remarks: [POLICY_DOC_DISCLAIMER, ...ms.map((m) => m.rationale).filter(Boolean).map((r) => ostr(r))].join('\n\n'),
            })),
        };
    });
    const templateAttrs = [...new Set(rows.map((r) => r.templateAttribution).filter(Boolean).map((a) => ostr(a)))].sort();
    return {
        'component-definition': {
            uuid: uuidv5(`component-definition:${keys.join(',') || 'empty'}`),
            metadata: {
                title: opts.title ?? 'PolicyPal Policy Documentation (control mapping)',
                'last-modified': now,
                version: now.slice(0, 10),
                'oscal-version': '1.1.2',
                props: [
                    { name: 'document-type', ns: PP_NS, value: 'policy-documentation' },
                    { name: 'scf-license', ns: PP_NS, value: 'CC-BY-ND-4.0' },
                    { name: 'template-license', ns: PP_NS, value: 'CC-BY-SA-4.0' },
                ],
                remarks: [POLICY_DOC_DISCLAIMER, SCF_ATTRIBUTION, TEMPLATE_ATTRIBUTION, ...templateAttrs].join('\n\n'),
            },
            components: [{
                uuid: uuidv5('component:policypal-policies'),
                type: 'policy',
                title: 'PolicyPal Corporate Policies',
                description: 'Organizational policy clauses managed in PolicyPal, mapped to control frameworks. Describes documented policy, not implementation.',
                props: [{ name: 'coverage-basis', ns: PP_NS, value: 'policy-documented' }],
                ...(controlImplementations.length ? { 'control-implementations': controlImplementations } : {}),
            }],
        },
    };
}
