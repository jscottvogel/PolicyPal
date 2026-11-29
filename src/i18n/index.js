/**
 * Lightweight i18n (no dependencies): JSON dictionaries + t(key, vars) with English fallback.
 * The current language lives in a tiny store (localStorage 'pp.lang'); components re-render via useI18n().
 * English remains the authoritative language for policy text; UI chrome only is translated here.
 */
import { useSyncExternalStore } from 'react';
import en from './en.json';
import es from './es.json';

export const DICTS = { en, es };
export const LANGS = [
  { code: 'en', label: 'English' },
  { code: 'es', label: 'Español' },
];
const KEY = 'pp.lang';
const listeners = new Set();

function initial() {
  try {
    const saved = globalThis.localStorage?.getItem(KEY);
    if (saved && DICTS[saved]) return saved;
  } catch { /* storage unavailable */ }
  return 'en';
}

let current = initial();

export const getLang = () => current;

export function setLang(lang) {
  const next = DICTS[lang] ? lang : 'en';
  if (next === current) return;
  current = next;
  try { globalThis.localStorage?.setItem(KEY, next); } catch { /* ignore */ }
  if (globalThis.document?.documentElement) globalThis.document.documentElement.lang = next;
  listeners.forEach((l) => l());
}

const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };

/** Lookup with dotted keys; falls back to English, then to the key itself. `{name}` placeholders are interpolated. */
export function translate(lang, key, vars) {
  const get = (d) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), d);
  let s = get(DICTS[lang]);
  if (typeof s !== 'string') s = get(DICTS.en);
  if (typeof s !== 'string') return key;
  return vars ? s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m)) : s;
}

export const t = (key, vars) => translate(current, key, vars);

/** React hook: { t, lang, setLang } — re-renders on language change. */
export function useI18n() {
  const lang = useSyncExternalStore(subscribe, getLang, getLang);
  return { lang, setLang, t: (key, vars) => translate(lang, key, vars) };
}

/** Pure: every key in `base` exists (as a string) in `other`. Used by the dictionary parity test. */
export function missingKeys(base, other, prefix = '') {
  const out = [];
  for (const [k, v] of Object.entries(base)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') out.push(...missingKeys(v, other?.[k] ?? {}, path));
    else if (typeof other?.[k] !== 'string') out.push(path);
  }
  return out;
}
