// Smoke test: load the built app (vite preview) in headless Chromium and fail on any page/console error.
// Usage: node scripts/smoke-browser.mjs [url]   (default http://localhost:4173/)
import { chromium } from '@playwright/test';

const url = process.argv[2] || 'http://localhost:4173/';
const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
const signIn = await page.locator('text=/sign in/i').count();
console.log(`url=${url} title="${await page.title()}" signInElements=${signIn}`);
await browser.close();
if (errors.length) { console.error('ERRORS:\n' + errors.join('\n')); process.exit(1); }
if (!signIn) { console.error('FAIL: sign-in screen not rendered'); process.exit(1); }
console.log('PASS: app rendered with no runtime errors');
