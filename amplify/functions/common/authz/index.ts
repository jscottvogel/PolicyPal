/**
 * Clause-level ABAC using Cedar (@cedar-policy/cedar-wasm).
 *
 * Loading: the `nodejs` build of cedar-wasm reads `${__dirname}/cedar_wasm_bg.wasm`
 * with fs at module-load time. If esbuild bundled it, `__dirname` would point at
 * the Lambda bundle dir where the .wasm is absent and the function would crash
 * on cold start. So we load it lazily through `createRequire` with a non-literal
 * specifier, which esbuild leaves alone. Locally / in tests it resolves from
 * node_modules. In Lambda it resolves only if the package is shipped (Lambda
 * layer at /opt/nodejs/node_modules, or CEDAR_WASM_MODULE pointing at it).
 *
 * If the wasm engine is unavailable we fall back to `evaluateMirror`, a pure-TS
 * evaluator that implements exactly the two policies in policies.ts (tests assert
 * parity on an allow/deny matrix). Set CEDAR_STRICT=1 to deny everything instead.
 * Any per-request evaluation error denies that resource (fail closed).
 */
import { createRequire } from 'node:module';
import type * as CedarNs from '@cedar-policy/cedar-wasm/nodejs';
import { CEDAR_POLICIES, CEDAR_SCHEMA } from './policies';

export { CEDAR_POLICIES, CEDAR_SCHEMA };

export interface Profile {
    userId: string;
    role?: string | null;
    department?: string | null;
    jurisdiction?: string | null;
    hireDate?: string | Date | null;
    tenureMonths?: number | null;
}

/** Anything with applicability info: clause_version.applicability + document fallbacks. */
export interface AuthzCandidate {
    id: string;                                   // clause_version id (entity id)
    applicability?: Record<string, any> | null;   // {jurisdictions, roles, departments, minTenureMonths}
    docJurisdictions?: string[] | null;
    docAudience?: Record<string, any> | null;     // {roles, departments, minTenureMonths}
}

export interface UserAttrs { role: string; department: string; jurisdictions: string[]; tenureMonths: number }
export interface ClauseAttrs { jurisdictions: string[]; roles: string[]; departments: string[]; minTenureMonths: number }

type Cedar = typeof CedarNs;
let cedar: Cedar | null | undefined;
export let engineName: 'cedar-wasm' | 'ts-mirror' | 'none' = 'none';

export function loadCedar(): Cedar | null {
    if (cedar !== undefined) return cedar;
    const spec = process.env.CEDAR_WASM_MODULE || ['@cedar-policy', 'cedar-wasm', 'nodejs'].join('/');
    try {
        const req = createRequire(import.meta.url);
        cedar = req(spec) as Cedar;
        engineName = 'cedar-wasm';
    } catch (e) {
        console.warn('[authz] cedar-wasm unavailable, using TS mirror:', (e as Error).message);
        cedar = null;
        engineName = process.env.CEDAR_STRICT === '1' ? 'none' : 'ts-mirror';
    }
    return cedar;
}

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => x != null && x !== '').map(String) : []);

/** "US-CA" -> ["US", "US-CA"]; ISO-3166-2 prefix closure, upper-cased. */
export function jurisdictionClosure(j?: string | null): string[] {
    if (!j) return [];
    const parts = j.trim().toUpperCase().split('-').filter(Boolean);
    return parts.map((_, i) => parts.slice(0, i + 1).join('-'));
}

export function tenureMonths(p: Profile, now = new Date()): number {
    if (typeof p.tenureMonths === 'number') return Math.max(0, Math.floor(p.tenureMonths));
    if (!p.hireDate) return 0;
    const h = new Date(p.hireDate);
    if (isNaN(h.getTime())) return 0;
    const m = (now.getFullYear() - h.getFullYear()) * 12 + (now.getMonth() - h.getMonth()) - (now.getDate() < h.getDate() ? 1 : 0);
    return Math.max(0, m);
}

export function userAttrs(p: Profile): UserAttrs {
    return {
        role: norm(p.role) || 'employee',
        department: norm(p.department),
        jurisdictions: jurisdictionClosure(p.jurisdiction),
        tenureMonths: tenureMonths(p),
    };
}

export function clauseAttrs(c: AuthzCandidate): ClauseAttrs {
    const a = c.applicability ?? {};
    const d = c.docAudience ?? {};
    const pick = (k: string, fallback: unknown) => (arr(a[k]).length ? arr(a[k]) : arr(fallback));
    return {
        jurisdictions: pick('jurisdictions', c.docJurisdictions).map((j) => j.toUpperCase()),
        roles: pick('roles', d.roles).map(norm),
        departments: pick('departments', d.departments).map(norm),
        minTenureMonths: Math.max(0, Math.floor(Number(a.minTenureMonths ?? d.minTenureMonths ?? 0)) || 0),
    };
}

/** Pure-TS mirror of CEDAR_POLICIES (used only if wasm can't load). */
export function evaluateMirror(u: UserAttrs, r: ClauseAttrs): boolean {
    if (u.role === 'hr' || u.role === 'admin') return true;
    return (r.jurisdictions.length === 0 || r.jurisdictions.some((j) => u.jurisdictions.includes(j)))
        && (r.roles.length === 0 || r.roles.includes(u.role))
        && (r.departments.length === 0 || r.departments.includes(u.department))
        && u.tenureMonths >= r.minTenureMonths;
}

const USER = 'PolicyPal::User';
const CLAUSE = 'PolicyPal::Clause';

/** Batch-authorize `read` on each candidate. Returns a boolean per candidate (same order). */
export function authorizeBatch(profile: Profile, candidates: AuthzCandidate[]): boolean[] {
    const u = userAttrs(profile);
    const engine = loadCedar();
    if (!engine) {
        if (engineName === 'none') return candidates.map(() => false);
        return candidates.map((c) => { try { return evaluateMirror(u, clauseAttrs(c)); } catch { return false; } });
    }
    const principal = { type: USER, id: profile.userId || 'anonymous' };
    const userEntity = { uid: principal, attrs: { ...u }, parents: [] };
    return candidates.map((c) => {
        try {
            const resource = { type: CLAUSE, id: c.id };
            const ans = engine.isAuthorized({
                principal,
                action: { type: 'PolicyPal::Action', id: 'read' },
                resource,
                context: {},
                schema: CEDAR_SCHEMA,
                validateRequest: true,
                policies: { staticPolicies: CEDAR_POLICIES },
                entities: [userEntity, { uid: resource, attrs: { ...clauseAttrs(c) }, parents: [] }] as any,
            });
            if (ans.type !== 'success') {
                console.error('[authz] cedar failure', JSON.stringify(ans.errors).slice(0, 500));
                return false;
            }
            if (ans.response.diagnostics.errors.length) {
                console.error('[authz] policy eval errors', JSON.stringify(ans.response.diagnostics.errors).slice(0, 500));
            }
            return ans.response.decision === 'allow';
        } catch (e) {
            console.error('[authz] evaluation threw; denying', e);
            return false;
        }
    });
}

/** Keep only candidates the profile may read. Fails closed. */
export function filterAuthorized<T extends AuthzCandidate>(profile: Profile, candidates: T[]): T[] {
    if (!candidates.length) return [];
    let decisions: boolean[];
    try { decisions = authorizeBatch(profile, candidates); } catch (e) {
        console.error('[authz] batch failed; denying all', e);
        return [];
    }
    return candidates.filter((_, i) => decisions[i] === true);
}
