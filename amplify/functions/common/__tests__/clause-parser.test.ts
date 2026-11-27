import { describe, it, expect } from 'vitest';
import { pdfTextToMarkdown, parseMarkdownToClauses, detectModality, extractReferences, extractTitle } from '../clause-parser';

const MD = `# Information Security Policy

## 1 Purpose

This policy defines security requirements.

## 2 Access Control

### 2.1 Passwords

Users must use strong passwords. See Section 3 for exceptions.

- Passwords shall be 12+ characters
- Users shall not share passwords
  - including with IT staff
- Managers may approve exceptions

### 2.2 Definitions

"Privileged account" means an account with admin rights.

## 3 Exceptions

Exceptions are documented per 2.1.
`;

describe('parseMarkdownToClauses', () => {
    const clauses = parseMarkdownToClauses(MD);
    const byEid = Object.fromEntries(clauses.map((c) => [c.eid, c]));

    it('drops the document title and nests sections by heading depth', () => {
        expect(extractTitle(MD)).toBe('Information Security Policy');
        expect(byEid['sec_1'].heading).toBe('Purpose');
        expect(byEid['sec_1'].num).toBe('1');
        expect(byEid['sec_2__subsec_1'].parentEid).toBe('sec_2');
        expect(byEid['sec_2__subsec_1'].num).toBe('2.1');
        expect(byEid['sec_2__subsec_1'].depth).toBe(1);
        expect(byEid['sec_3'].parentEid).toBeNull();
    });

    it('builds AKN eIds for paragraphs and list items', () => {
        expect(byEid['sec_1__para_1'].text).toBe('This policy defines security requirements.');
        expect(byEid['sec_2__subsec_1__list_1'].nodeType).toBe('list');
        expect(byEid['sec_2__subsec_1__list_1__item_3'].text).toBe('Managers may approve exceptions');
        expect(byEid['sec_2__subsec_1__list_1__item_2__list_1__item_1'].text).toBe('including with IT staff');
        expect(byEid['sec_2__subsec_1__list_1__item_2'].parentEid).toBe('sec_2__subsec_1__list_1');
        clauses.forEach((c, i) => expect(c.ordinal).toBe(i));
        expect(new Set(clauses.map((c) => c.eid)).size).toBe(clauses.length);
    });

    it('produces stable eids and hashes across parses and unrelated edits', () => {
        const again = parseMarkdownToClauses(MD);
        expect(again.map((c) => [c.eid, c.contentHash])).toEqual(clauses.map((c) => [c.eid, c.contentHash]));
        const edited = parseMarkdownToClauses(MD.replace('Managers may approve exceptions', 'Directors may approve exceptions'));
        const e = Object.fromEntries(edited.map((c) => [c.eid, c]));
        expect(e['sec_1__para_1'].contentHash).toBe(byEid['sec_1__para_1'].contentHash);
        expect(e['sec_2__subsec_1__list_1__item_3'].contentHash).not.toBe(byEid['sec_2__subsec_1__list_1__item_3'].contentHash);
        // whitespace/case normalisation
        expect(parseMarkdownToClauses('Hello   World')[0].contentHash).toBe(parseMarkdownToClauses('hello world')[0].contentHash);
    });

    it('tags modality', () => {
        expect(byEid['sec_2__subsec_1__para_1'].modality).toBe('obligation');
        expect(byEid['sec_2__subsec_1__list_1__item_2'].modality).toBe('prohibition');
        expect(byEid['sec_2__subsec_1__list_1__item_3'].modality).toBe('permission');
        expect(byEid['sec_2__subsec_2__para_1'].modality).toBe('definition');
        expect(byEid['sec_1__para_1'].modality).toBe('informative');
        expect(detectModality('Use of personal devices is prohibited.')).toBe('prohibition');
        expect(detectModality('Employees must not disclose data.')).toBe('prohibition');
    });

    it('extracts references', () => {
        expect(byEid['sec_2__subsec_1__para_1'].references).toEqual([{ targetNum: '3' }]);
        expect(byEid['sec_3__para_1'].references).toEqual([]); // "per 2.1" is not a reference pattern
        expect(extractReferences('see 3.1 and Section 4.2; also § 5', null).map((r) => r.targetNum)).toEqual(['3.1', '4.2', '5']);
        expect(extractReferences('Section 2 applies', '2')).toEqual([]);
    });
});

describe('pdfTextToMarkdown', () => {
    it('detects numbered, Section, ALL CAPS headings and bullets', () => {
        const text = [
            'ACCEPTABLE USE POLICY',
            '',
            '1. Scope',
            'This policy applies to all staff and',
            'contractors.',
            '',
            '1.1 Devices',
            '• Laptops must be encrypted • Phones must use a PIN',
            '',
            'Section 2 Enforcement',
            'Violations may result in discipline.',
        ].join('\n');
        const md = pdfTextToMarkdown(text);
        expect(md).toContain('# ACCEPTABLE USE POLICY');
        expect(md).toContain('## 1 Scope');
        expect(md).toContain('### 1.1 Devices');
        expect(md).toContain('## Section 2 Enforcement');
        expect(md).toContain('This policy applies to all staff and contractors.');
        expect(md).toContain('- Laptops must be encrypted\n- Phones must use a PIN');
        const clauses = parseMarkdownToClauses(md);
        const eids = clauses.map((c) => c.eid);
        expect(eids).toEqual(['sec_1', 'sec_1__para_1', 'sec_1__subsec_1', 'sec_1__subsec_1__list_1',
            'sec_1__subsec_1__list_1__item_1', 'sec_1__subsec_1__list_1__item_2', 'sec_2', 'sec_2__para_1']);
        expect(clauses.find((c) => c.eid === 'sec_2')!.num).toBe('2');
    });

    it('uses Title Case lines as headings', () => {
        const md = pdfTextToMarkdown('Sample Vacation Policy\nPurpose\nThis policy outlines PTO.\n\nEligibility\nAll employees are eligible.');
        const clauses = parseMarkdownToClauses(md);
        expect(clauses.filter((c) => c.nodeType === 'section').map((c) => c.heading)).toEqual(['Purpose', 'Eligibility']);
    });
});
