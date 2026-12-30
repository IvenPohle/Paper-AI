// i18n.js — interface texts for the desktop window.
//
// The main process hands over the language and all of its strings once, while the
// page loads (see services/i18n.js and locales/*.json). This file must be loaded
// before app.js.

const I18N = (window.vault && window.vault.i18n) || { lang: 'en', locale: 'en-GB', strings: {} };

// Locale for dates and numbers, e.g. new Date().toLocaleDateString(LOCALE)
const LOCALE = I18N.locale;

function t(key, vars) {
  const text = I18N.strings[key] ?? key;
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

// Plural: "<key>.one" for n === 1, otherwise "<key>.other". {n} is always available.
function tn(key, n, vars) {
  return t(`${key}.${n === 1 ? 'one' : 'other'}`, { n, ...vars });
}

// Static texts in index.html name their key in an attribute:
//   data-i18n               text of the element
//   data-i18n-title         tooltip
//   data-i18n-placeholder   placeholder of an input
function applyI18n(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
  root.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.dataset.i18nTitle); });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
}

document.documentElement.lang = I18N.lang;
applyI18n();
