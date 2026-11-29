import { useEffect, useState } from 'react';

/** Query params of the hash route, e.g. "#compliance?control=abc" -> { control: 'abc' }. */
export function hashParams(hash = typeof location !== 'undefined' ? location.hash : '') {
  const q = String(hash || '').replace(/^#/, '').split('?')[1] || '';
  return Object.fromEntries(new URLSearchParams(q));
}

export const hashParam = (name, hash) => hashParams(hash)[name] || null;

/** Reactive hash param (updates on hashchange). */
export function useHashParam(name) {
  const [v, setV] = useState(() => hashParam(name));
  useEffect(() => {
    const on = () => setV(hashParam(name));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, [name]);
  return v;
}

/** Remove one param from the hash route without adding a history entry. */
export function clearHashParam(name) {
  const [route, q = ''] = location.hash.replace(/^#/, '').split('?');
  const p = new URLSearchParams(q);
  p.delete(name);
  const s = p.toString();
  history.replaceState(null, '', `#${route}${s ? `?${s}` : ''}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}
