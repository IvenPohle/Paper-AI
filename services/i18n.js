// i18n.js — interface language for the main process, the desktop window and the mobile page.
//
// Strings live in locales/<lang>.json as a flat "key": "text" map. English is the
// reference and the fallback: a key missing in another language falls back to English.
// The language also selects the prompt set (see prompts.js), so categories, document
// types and deadline titles come out in the same language as the interface.

const fs = require('fs');
const path = require('path');

const LOCALES_DIR = path.join(__dirname, '..', 'locales');
const SUPPORTED = ['en', 'de'];
const FALLBACK = 'en';
const DATE_LOCALES = { en: 'en-GB', de: 'de-DE' };

const cache = {};
function load(lang) {
  if (!cache[lang]) {
    try {
      cache[lang] = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, `${lang}.json`), 'utf8'));
    } catch (e) {
      console.error(`[i18n] Cannot read locales/${lang}.json:`, e.message);
      cache[lang] = {};
    }
  }
  return cache[lang];
}

let current = FALLBACK;

// setting: 'auto' | 'en' | 'de' (config key "language"); systemLocale: e.g. app.getLocale()
function resolve(setting, systemLocale) {
  if (SUPPORTED.includes(setting)) return setting;
  const sys = String(systemLocale || '').toLowerCase().split(/[-_]/)[0];
  return SUPPORTED.includes(sys) ? sys : FALLBACK;
}

function init(setting, systemLocale) {
  current = resolve(setting, systemLocale);
  return current;
}

function getLanguage() {
  return current;
}

function fill(text, vars) {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

function t(key, vars) {
  const text = load(current)[key] ?? load(FALLBACK)[key] ?? key;
  return fill(text, vars);
}

// Plural: "<key>.one" for n === 1, otherwise "<key>.other". {n} is always available.
function tn(key, n, vars) {
  return t(`${key}.${n === 1 ? 'one' : 'other'}`, { n, ...vars });
}

// All strings of the current language (English filled in for missing keys),
// handed to the desktop window and the mobile page.
function strings() {
  return { ...load(FALLBACK), ...load(current) };
}

// Every translation of one key, e.g. to recognise a folder created under another language.
function variants(key) {
  return SUPPORTED.map((l) => load(l)[key]).filter(Boolean);
}

// Locale for dates and numbers shown to the user
function dateLocale() {
  return DATE_LOCALES[current] || DATE_LOCALES[FALLBACK];
}

module.exports = { SUPPORTED, init, resolve, getLanguage, t, tn, strings, variants, dateLocale };
