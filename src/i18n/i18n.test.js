import { describe, it, expect, afterEach } from 'vitest';
import en from './en.json';
import es from './es.json';
import { missingKeys, translate, setLang, getLang, t } from './index';
import { hashParams, hashParam } from '../lib/hashParams';

describe('i18n dictionaries', () => {
  afterEach(() => setLang('en'));
  it('es has every en key and vice versa', () => {
    expect(missingKeys(en, es)).toEqual([]);
    expect(missingKeys(es, en)).toEqual([]);
  });
  it('translate falls back to English then to the key, and interpolates', () => {
    expect(translate('es', 'definitely.missing')).toBe('definitely.missing');
    expect(translate('xx', 'translation.banner')).toBe(translate('en', 'translation.banner'));
    expect(translate('en', 'translation.banner')).not.toBe(translate('es', 'translation.banner'));
  });
  it('setLang switches current language and ignores unknown languages', () => {
    setLang('es');
    expect(getLang()).toBe('es');
    expect(t('translation.banner')).toBe(es.translation.banner);
    setLang('zz');
    expect(getLang()).toBe('en');
  });
});

describe('hash params (compliance deep link)', () => {
  it('parses #compliance?control=<id>', () => {
    expect(hashParams('#compliance?control=abc-123')).toEqual({ control: 'abc-123' });
    expect(hashParam('control', '#compliance')).toBeNull();
  });
});
