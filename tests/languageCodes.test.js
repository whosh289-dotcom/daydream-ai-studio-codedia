import { describe, expect, test } from 'bun:test';
import { normalizeCountryCode, normalizeLanguageCode } from '../src/lib/languageCodes.js';

describe('dataset action codes', () => {
  test('turns language names into ISO 639-1 codes', () => {
    expect(normalizeLanguageCode('hindi')).toBe('hi');
    expect(normalizeLanguageCode('Hindi')).toBe('hi');
    expect(normalizeLanguageCode('Spanish')).toBe('es');
    expect(normalizeLanguageCode('German')).toBe('de');
  });

  test('keeps language codes and strips regions', () => {
    expect(normalizeLanguageCode('hi')).toBe('hi');
    expect(normalizeLanguageCode('HI')).toBe('hi');
    expect(normalizeLanguageCode('hi-IN')).toBe('hi');
    expect(normalizeLanguageCode('zh')).toBe('zh-hans');
    expect(normalizeLanguageCode('zh-CN')).toBe('zh-hans');
  });

  test('rejects values that are not languages', () => {
    expect(normalizeLanguageCode('')).toBeNull();
    expect(normalizeLanguageCode('   ')).toBeNull();
    expect(normalizeLanguageCode('not a language')).toBeNull();
  });

  test('turns country names and codes into two-letter codes', () => {
    expect(normalizeCountryCode('India')).toBe('IN');
    expect(normalizeCountryCode('india')).toBe('IN');
    expect(normalizeCountryCode('in')).toBe('IN');
    expect(normalizeCountryCode('')).toBeNull();
    expect(normalizeCountryCode('nowhere')).toBeNull();
  });
});
