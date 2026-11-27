import { getDocumentProxy } from 'unpdf';

interface Line { y: number; height: number; text: string; page: number }

/**
 * Extracts layout-aware text from a PDF using unpdf (pdf.js).
 * Reconstructs lines from text item positions, inserts blank lines on large vertical
 * gaps (paragraph breaks) and prefixes lines set in a larger-than-body font with
 * Markdown `#` markers (largest size = `#`, next = `##`, ...), so that
 * `pdfTextToMarkdown` can build a heading hierarchy.
 */
export async function extractPdfText(data: Uint8Array): Promise<string> {
    const pdf = await getDocumentProxy(new Uint8Array(data));
    const lines: Line[] = [];
    for (let p = 1; p <= pdf.numPages; p++) {
        const page = await pdf.getPage(p);
        const content = await page.getTextContent();
        let cur: { y: number; height: number; parts: { x: number; w: number; s: string }[] } | null = null;
        const flush = () => {
            if (!cur) return;
            cur.parts.sort((a, b) => a.x - b.x);
            let text = '';
            let lastEnd = -Infinity;
            for (const part of cur.parts) {
                if (text && part.x - lastEnd > cur.height * 0.15 && !text.endsWith(' ') && !part.s.startsWith(' ')) text += ' ';
                text += part.s;
                lastEnd = part.x + part.w;
            }
            if (text.trim()) lines.push({ y: cur.y, height: cur.height, text: text.replace(/\s+/g, ' ').trim(), page: p });
            cur = null;
        };
        for (const item of content.items as any[]) {
            if (typeof item.str !== 'string') continue;
            const y = item.transform[5];
            const x = item.transform[4];
            const h = Math.abs(item.height || item.transform[3] || 0);
            if (cur && Math.abs(cur.y - y) > Math.max(2, h * 0.4)) flush();
            if (!cur) cur = { y, height: h, parts: [] };
            if (item.str) { cur.parts.push({ x, w: item.width || 0, s: item.str }); cur.height = Math.max(cur.height, h); }
            if (item.hasEOL) flush();
        }
        flush();
    }
    if (!lines.length) return '';

    // Body font height = most common height weighted by characters.
    const weight = new Map<number, number>();
    for (const l of lines) {
        const k = Math.round(l.height * 2) / 2;
        weight.set(k, (weight.get(k) ?? 0) + l.text.length);
    }
    const body = [...weight.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const headingSizes = [...new Set(lines.map((l) => Math.round(l.height * 2) / 2).filter((h) => h > body * 1.15))]
        .sort((a, b) => b - a);

    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        const prev = lines[i - 1];
        if (prev && (prev.page !== l.page || prev.y - l.y > Math.max(prev.height, l.height) * 1.7)) out.push('');
        const size = Math.round(l.height * 2) / 2;
        const level = headingSizes.indexOf(size);
        if (level >= 0 && l.text.length <= 120) {
            out.push('', `${'#'.repeat(Math.min(6, level + 1))} ${l.text}`, '');
        } else out.push(l.text);
    }
    return out.join('\n');
}

/** Backwards-compatible alias returning plain layout text for a PDF buffer. */
export async function extractTextFromPDF(pdfBuffer: Buffer | Uint8Array): Promise<string> {
    return extractPdfText(new Uint8Array(pdfBuffer));
}

/** True if the buffer starts with the `%PDF` magic number. */
export const isPdf = (buf: Uint8Array) => buf.length > 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46;
