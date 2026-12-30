// check-locales.js — verifies that the locale files and the code agree.
//
//   node scripts/check-locales.js        (or: npm run check)
//
// Reports
//   - keys used in the code that are missing in locales/en.json
//   - keys that exist in one language only
//   - placeholders ({name}) that differ between the languages
//   - keys that are not used anywhere
// and exits with code 1 if it finds any of the first three.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LOCALES = path.join(ROOT, 'locales');
const SOURCES = ['main.js', 'preload.js', 'services', 'renderer', 'mobile'];
const REFERENCE = 'en';

function files(entry) {
  const full = path.join(ROOT, entry);
  if (!fs.existsSync(full)) return [];
  if (fs.statSync(full).isFile()) return [full];
  return fs.readdirSync(full)
    .flatMap((name) => files(path.join(entry, name)))
    .filter((f) => /\.(js|html)$/.test(f));
}

const locales = {};
for (const name of fs.readdirSync(LOCALES)) {
  if (name.endsWith('.json')) locales[name.replace('.json', '')] = JSON.parse(fs.readFileSync(path.join(LOCALES, name), 'utf8'));
}
const reference = locales[REFERENCE];
if (!reference) { console.error(`locales/${REFERENCE}.json is missing`); process.exit(1); }

// ── Keys used in the code ────────────────────────────────────────────────────
const used = new Set();      // exact keys
const prefixes = new Set();  // keys built at runtime: t('deadline.cat.' + key)
const missing = new Map();   // key -> file

for (const file of SOURCES.flatMap(files)) {
  const text = fs.readFileSync(file, 'utf8');
  const rel = path.relative(ROOT, file);
  const need = (key) => { used.add(key); if (!(key in reference) && !missing.has(key)) missing.set(key, rel); };

  for (const m of text.matchAll(/\btn\(\s*['"]([\w.]+)['"]/g)) { need(`${m[1]}.one`); need(`${m[1]}.other`); }
  for (const m of text.matchAll(/\b(?:t|variants|subDir)\(\s*['"]([\w.]+)['"]\s*[,)]/g)) need(m[1]);
  for (const m of text.matchAll(/data-i18n(?:-title|-placeholder)?="([\w.]+)"/g)) need(m[1]);
  for (const m of text.matchAll(/\bt\(\s*['"]([\w.]+\.)['"]\s*\+/g)) prefixes.add(m[1]);
  for (const m of text.matchAll(/\bt\(\s*`([\w.]+\.)\$\{/g)) prefixes.add(m[1]);
  // Keys chosen by an expression, e.g. t(cond ? 'a.b' : 'c.d'): any literal that is a known key counts as used
  for (const m of text.matchAll(/['"]([a-z][\w]*(?:\.[\w]+)+)['"]/g)) if (m[1] in reference) used.add(m[1]);
}

// ── Compare ──────────────────────────────────────────────────────────────────
let errors = 0;
const report = (title, lines) => {
  if (!lines.length) return;
  console.log(`\n${title}`);
  for (const l of lines) console.log(`  ${l}`);
};

report('Used in the code but missing in locales/en.json:', [...missing].map(([k, f]) => `${k}  (${f})`));
errors += missing.size;

const placeholders = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
for (const [lang, strings] of Object.entries(locales)) {
  if (lang === REFERENCE) continue;
  const onlyRef = Object.keys(reference).filter((k) => !(k in strings));
  const onlyLang = Object.keys(strings).filter((k) => !(k in reference));
  const differ = Object.keys(reference).filter((k) => k in strings && placeholders(reference[k]) !== placeholders(strings[k]));
  report(`Missing in locales/${lang}.json:`, onlyRef);
  report(`Only in locales/${lang}.json:`, onlyLang);
  report(`Different placeholders in ${REFERENCE} and ${lang}:`, differ);
  errors += onlyRef.length + onlyLang.length + differ.length;
}

const unused = Object.keys(reference).filter((k) => !used.has(k) && ![...prefixes].some((p) => k.startsWith(p)));
report('Not used anywhere (not an error):', unused);

const langs = Object.keys(locales).join(', ');
console.log(`\n${Object.keys(reference).length} keys, languages: ${langs}. ${errors ? errors + ' problem(s).' : 'Locale files and code agree.'}`);
process.exit(errors ? 1 : 0);
