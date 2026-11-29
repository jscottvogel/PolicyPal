/** Parser for PolicyPal-original HR handbook templates (templates/hr/*.md). Pure; used by scripts/import-hr-templates.ts. */
export interface HrTemplate {
    key: string; title: string; summary: string; scf: string[];
    sections: Record<string, string>; markdown: string; placeholders: string[];
}

export function parseHrTemplate(txt: string): HrTemplate {
    const m = txt.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---\n?/);
    if (!m) throw new Error('missing frontmatter');
    const fm = m[1];
    const field = (k: string) => fm.match(new RegExp(`^${k}:\\s*(.*)$`, 'm'))?.[1].trim() ?? '';
    const key = field('key'), title = field('title');
    if (!key || !title) throw new Error('frontmatter requires key and title');
    const scfRaw = field('scf').replace(/^\[|\]$/g, '');
    const scf = scfRaw.split(',').map((s) => s.trim()).filter(Boolean);
    const sections: Record<string, string> = {};
    const sm = fm.match(/^sections:\s*\n((?:[ \t]+.+\n?)*)/m);
    for (const line of (sm?.[1] ?? '').split('\n')) {
        const lm = line.match(/^\s+([A-Z]{3}-\d+(?:\.\d+)?):\s*(.+)$/);
        if (lm) sections[lm[1]] = lm[2].trim();
    }
    const markdown = txt.slice(m[0].length).trim() + '\n';
    const headings = new Set([...markdown.matchAll(/^##\s+(.+)$/gm)].map((h) => h[1].trim()));
    for (const [ref, h] of Object.entries(sections)) {
        if (!scf.includes(ref)) throw new Error(`${key}: section ref ${ref} not in scf`);
        if (!headings.has(h)) throw new Error(`${key}: heading "${h}" not found`);
    }
    const placeholders = [...new Set([...markdown.matchAll(/\[[a-z][a-zA-Z ]{2,40}\]/g)].map((p) => p[0]))];
    return { key, title, summary: field('summary').slice(0, 300), scf, sections, markdown, placeholders };
}

export const HR_SOURCE = {
    sourceKeyPrefix: 'policypal-hr', repo: 'PolicyPal', license: 'PolicyPal-original',
    attribution: 'PolicyPal original HR template. Not legal advice; review with qualified counsel before use.',
} as const;
