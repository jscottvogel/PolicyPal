/**
 * NIST OSCAL helpers: catalog parsing/loading and component-definition export.
 */
import { randomUUID } from 'crypto';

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

/** AC-2 -> ac-2 ; AC-2(1) -> ac-2.1 ; SCF refs (IAC-01) -> iac-01 */
export const refToOscalId = (ref: string): string =>
    ref.trim().toLowerCase().replace(/\((\w+)\)/g, '.$1').replace(/\s+/g, '-');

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
}

export function buildComponentDefinition(rows: MappingRow[], opts: { title?: string; sourceUri?: (k: string) => string } = {}) {
    const now = new Date().toISOString();
    const bySource = new Map<string, MappingRow[]>();
    for (const r of rows) bySource.set(r.frameworkKey, [...(bySource.get(r.frameworkKey) ?? []), r]);
    const sourceUri = opts.sourceUri ?? ((k: string) => (k === 'nist-800-53r5' ? NIST_CATALOG_URL : `urn:policypal:framework:${k}`));
    const controlImplementations = [...bySource.entries()].map(([key, list]) => {
        const byCtrl = new Map<string, MappingRow[]>();
        for (const r of list) byCtrl.set(r.controlRef, [...(byCtrl.get(r.controlRef) ?? []), r]);
        return {
            uuid: randomUUID(),
            source: sourceUri(key),
            description: `PolicyPal policy clauses implementing ${list[0].frameworkName}${list[0].frameworkVersion ? ' ' + list[0].frameworkVersion : ''}`,
            props: [{ name: 'framework', ns: 'https://policypal.example/ns/oscal', value: key }],
            'implemented-requirements': [...byCtrl.entries()].map(([ref, ms]) => ({
                uuid: randomUUID(),
                'control-id': refToOscalId(ref),
                description: ms.map((m) => `[${m.documentTitle} §${m.eid}] ${m.clauseText}`).join('\n\n'),
                props: ms.flatMap((m) => [
                    { name: 'policy-document', ns: 'https://policypal.example/ns/oscal', value: m.documentTitle },
                    { name: 'clause-eid', ns: 'https://policypal.example/ns/oscal', value: m.eid },
                    { name: 'clause-id', ns: 'https://policypal.example/ns/oscal', value: m.clauseId },
                ]),
                ...(ms.some((m) => m.rationale) ? { remarks: ms.map((m) => m.rationale).filter(Boolean).join('\n') } : {}),
            })),
        };
    });
    return {
        'component-definition': {
            uuid: randomUUID(),
            metadata: {
                title: opts.title ?? 'PolicyPal Policy Control Implementations',
                'last-modified': now,
                version: now.slice(0, 10),
                'oscal-version': '1.1.2',
            },
            components: [{
                uuid: randomUUID(),
                type: 'policy',
                title: 'PolicyPal Corporate Policies',
                description: 'Organizational policy clauses managed in PolicyPal, mapped to control frameworks.',
                ...(controlImplementations.length ? { 'control-implementations': controlImplementations } : {}),
            }],
        },
    };
}
