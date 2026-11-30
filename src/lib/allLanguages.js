/**
 * Language-name catalogue used to normalise the Translate action's language field.
 *
 * Starts with the studio's locale metadata, then adds every language that the
 * browser's own `Intl.DisplayNames` knows about. This is metadata only: no
 * request is made and nothing is sent anywhere.
 */

import { LOCALES } from './languages.js';

const regionByCode = new Map();
for (const locale of LOCALES) {
  if (!regionByCode.has(locale.code)) {
    regionByCode.set(locale.code, { region: locale.region, country: locale.country });
  }
}

function normalize(locale) {
  return {
    id: locale.id,
    code: locale.code,
    region: locale.region || '',
    label: locale.label,
    country: locale.country || '',
    native: locale.native || locale.label,
  };
}

function buildLocales() {
  const seen = new Set();
  const locales = [];
  const add = (locale) => {
    if (!locale?.id || seen.has(locale.id)) return;
    seen.add(locale.id);
    locales.push(normalize(locale));
  };

  LOCALES.forEach(add);

  if (typeof Intl === 'undefined' || typeof Intl.DisplayNames !== 'function') {
    return locales.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  }

  const english = new Intl.DisplayNames(['en'], { type: 'language' });
  for (let first = 97; first <= 122; first += 1) {
    for (let second = 97; second <= 122; second += 1) {
      const code = String.fromCharCode(first, second);
      const label = english.of(code);
      if (!label || label === code) continue;

      const knownRegion = regionByCode.get(code) || {};
      let native = label;
      try {
        native = new Intl.DisplayNames([code], { type: 'language' }).of(code) || label;
      } catch {
        // Keep the English label if the browser cannot display the native one.
      }

      add({
        id: code,
        code,
        region: knownRegion.region || '',
        label,
        country: knownRegion.country || '',
        native,
      });
    }
  }

  return locales.sort(
    (a, b) =>
      a.label.localeCompare(b.label) ||
      a.country.localeCompare(b.country) ||
      a.id.localeCompare(b.id),
  );
}

/** Every locale we can offer, including bare language codes. */
export const ALL_LOCALES = buildLocales();

