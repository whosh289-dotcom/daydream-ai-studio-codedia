/**
 * Accept human language and country names in the dataset action fields, but
 * always send the short codes the upstream API expects. This is metadata only:
 * nothing is sent anywhere until the user starts an action.
 */

import { ALL_LOCALES } from './allLanguages.js';

const NAME_TO_LANGUAGE = new Map();
for (const locale of ALL_LOCALES) {
  const code = String(locale.code || '').toLowerCase();
  if (!/^[a-z]{2}$/.test(code)) continue;
  for (const name of [locale.label, locale.native]) {
    if (name) NAME_TO_LANGUAGE.set(String(name).toLowerCase(), code);
  }
}

const LANGUAGE_ALIASES = {
  chinese: 'zh-hans',
  mandarin: 'zh-hans',
  simplifiedchinese: 'zh-hans',
  'zh-cn': 'zh-hans',
};

const NAME_TO_COUNTRY = new Map();
if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
  const display = new Intl.DisplayNames(['en'], { type: 'region' });
  for (let first = 65; first <= 90; first += 1) {
    for (let second = 65; second <= 90; second += 1) {
      const code = String.fromCharCode(first, second);
      const name = display.of(code);
      if (name && name !== code) NAME_TO_COUNTRY.set(name.toLowerCase(), code);
    }
  }
}

/** "hindi", "Hindi", "hi-IN" and "HI" all become "hi". */
export function normalizeLanguageCode(input) {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) return null;
  if (LANGUAGE_ALIASES[raw]) return LANGUAGE_ALIASES[raw];
  if (NAME_TO_LANGUAGE.has(raw)) return NAME_TO_LANGUAGE.get(raw);
  const bare = raw.split(/[-_]/)[0];
  if (!/^[a-z]{2}$/.test(bare)) return null;
  if (bare === 'zh') return 'zh-hans';
  return bare;
}

/** "India", "india" and "in" all become "IN". */
export function normalizeCountryCode(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  if (/^[a-z]{2}$/i.test(raw)) return raw.toUpperCase();
  if (NAME_TO_COUNTRY.has(raw.toLowerCase())) return NAME_TO_COUNTRY.get(raw.toLowerCase());
  return null;
}
