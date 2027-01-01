// webService.js — optional internet access for the chat.
//
// Off by default (config key "webSearch"). When it is on, a chat question can be
// researched on the web: a search service returns links, a few of the pages are read,
// and the passages that matter go to the local model together with the user's own
// documents. Links the user puts into a question are read directly.
//
// What leaves the computer: the search queries (to the search service) and the page
// requests (to the sites that are read). Document text is never sent anywhere; the
// queries are written by the local model and cleaned of numbers and addresses that
// look personal before they go out (see sanitizeQuery).

const dns = require('dns').promises;
const net = require('net');
const configService = require('./configService');
const i18n = require('./i18n');

const DEFAULTS = {
  webSearch: false,
  webProvider: 'tavily', // 'tavily' | 'brave' | 'searxng'
  webTavilyKey: '',      // optional: without a key Tavily answers a limited number of requests
  webBraveKey: '',
  webSearxngUrl: '',
};
const PROVIDERS = ['tavily', 'brave', 'searxng'];

const USER_AGENT = 'Mozilla/5.0 (compatible; PaperAI/1.0)';
const SEARCH_TIMEOUT_MS = 25000;
const PAGE_TIMEOUT_MS = 12000;
const PAGE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_QUERIES = 3;
const MAX_LINKS = 3;           // links taken from the question
const MAX_PAGES = 5;           // search results read per question
const RESULTS_PER_QUERY = 6;
const WEB_BUDGET_CHARS = 28000; // approx. 8k tokens of web text per answer
const MIN_PAGE_CHARS = 200;

// Results from these sites carry no readable text
const SKIP_HOSTS = /(^|\.)(youtube\.com|youtu\.be|facebook\.com|instagram\.com|tiktok\.com|pinterest\.[a-z.]+|x\.com|twitter\.com)$/i;

// code: 'config' (service not set up) | 'auth' (key rejected) | 'limit' (quota used up)
//     | 'service' (unexpected answer) | 'network' | 'blocked' (address not allowed)
class WebError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

function settings() {
  const cfg = { ...DEFAULTS, ...configService.getConfig() };
  if (!PROVIDERS.includes(cfg.webProvider)) cfg.webProvider = DEFAULTS.webProvider;
  return cfg;
}

function isEnabled() {
  return settings().webSearch === true;
}

// Can the chosen search service be asked at all? (Links in a question work either way.)
function canSearch(cfg = settings()) {
  if (cfg.webProvider === 'brave') return !!String(cfg.webBraveKey || '').trim();
  if (cfg.webProvider === 'searxng') return /^https?:\/\//i.test(String(cfg.webSearxngUrl || '').trim());
  return true;
}

/* ── What may go out ──────────────────────────────────────────────────────── */

// A search query is written by the model from the question and the documents. Anything
// that looks like a personal identifier is removed before it leaves the computer:
// e-mail addresses, account numbers (IBAN) and long numbers (customer, contract, tax,
// phone numbers, full dates). Short numbers such as a year, a price or a consumption stay.
function sanitizeQuery(q) {
  let s = String(q || '').replace(/[\r\n\t]+/g, ' ');
  s = s.replace(/\S+@\S+\.\S+/g, ' ');
  s = s.replace(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g, ' ');
  s = s.replace(/\b\d(?:[./-]?\d){6,}\b/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length >= 3 ? s.slice(0, 160).trim() : '';
}

// Links in the text of a question (with or without "https://")
function extractUrls(text) {
  const found = String(text || '').match(/\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi) || [];
  const urls = [];
  for (let raw of found) {
    raw = raw.replace(/[.,;:!?)\]}]+$/, '');
    if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
    try {
      const href = new URL(raw).href;
      if (!urls.includes(href)) urls.push(href);
    } catch (_) {}
  }
  return urls.slice(0, MAX_LINKS);
}

/* ── Search services ──────────────────────────────────────────────────────── */

async function fetchJson(url, init, timeoutMs) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new WebError('network', e.cause?.code || e.message);
  }
  if (res.status === 401 || res.status === 403) throw new WebError('auth', `HTTP ${res.status}`);
  if ([429, 432, 433, 434].includes(res.status)) throw new WebError('limit', `HTTP ${res.status}`);
  if (!res.ok) throw new WebError('service', `HTTP ${res.status}`);
  try {
    return await res.json();
  } catch (_) {
    throw new WebError('service', 'answer is not JSON');
  }
}

// https://docs.tavily.com — works without a key for light use ("keyless"), a free key
// raises the limit. Returns the page text along with the results.
async function searchTavily(query, cfg) {
  const headers = { 'Content-Type': 'application/json' };
  const key = String(cfg.webTavilyKey || '').trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  else headers['X-Tavily-Access-Mode'] = 'keyless';
  const body = { query, max_results: RESULTS_PER_QUERY, search_depth: 'basic', include_raw_content: 'text' };
  const json = await fetchJson('https://api.tavily.com/search', { method: 'POST', headers, body: JSON.stringify(body) }, SEARCH_TIMEOUT_MS);
  return (json.results || []).map((r) => ({ title: r.title || '', url: r.url || '', snippet: r.content || '', text: r.raw_content || '' }));
}

// https://api-dashboard.search.brave.com — needs a key
async function searchBrave(query, cfg) {
  const key = String(cfg.webBraveKey || '').trim();
  if (!key) throw new WebError('config', 'no key');
  const params = new URLSearchParams({ q: query, count: String(RESULTS_PER_QUERY), text_decorations: 'false' });
  const json = await fetchJson(`https://api.search.brave.com/res/v1/web/search?${params}`,
    { headers: { Accept: 'application/json', 'X-Subscription-Token': key } }, SEARCH_TIMEOUT_MS);
  return ((json.web && json.web.results) || []).map((r) => ({
    title: stripTags(r.title || ''),
    url: r.url || '',
    snippet: stripTags([r.description, ...(r.extra_snippets || [])].filter(Boolean).join(' ... ')),
    text: '',
  }));
}

// A SearXNG instance of the user's own (its JSON format must be switched on)
async function searchSearxng(query, cfg) {
  const base = String(cfg.webSearxngUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new WebError('config', 'no address');
  const params = new URLSearchParams({ q: query, format: 'json' });
  const json = await fetchJson(`${base}/search?${params}`, { headers: { Accept: 'application/json' } }, SEARCH_TIMEOUT_MS);
  return (json.results || []).slice(0, RESULTS_PER_QUERY).map((r) => ({ title: r.title || '', url: r.url || '', snippet: r.content || '', text: '' }));
}

// → [{ title, url, snippet, text }]; text is the page content if the service delivers it
async function search(query, cfg = settings()) {
  if (cfg.webProvider === 'brave') return searchBrave(query, cfg);
  if (cfg.webProvider === 'searxng') return searchSearxng(query, cfg);
  return searchTavily(query, cfg);
}

/* ── Reading a page ───────────────────────────────────────────────────────── */

// Addresses that belong to this computer or the local network. Pages are only read
// from the public internet: the address comes from a search result or from a pasted
// link, and must not be able to reach the model server or devices at home.
function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 168 || b === 0))
      || (a === 198 && (b === 18 || b === 19));
  }
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return s === '::' || s === '::1' || /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || s.startsWith('::ffff:') || s.startsWith('64:ff9b:');
  }
  return true;
}

async function assertPublicUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch (_) {
    throw new WebError('blocked', 'not an address');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new WebError('blocked', 'protocol');
  if (u.username || u.password) throw new WebError('blocked', 'address with login');
  if (u.port && u.port !== '80' && u.port !== '443') throw new WebError('blocked', 'port');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || /\.(localhost|local|internal|lan|home|test)$/.test(host)) throw new WebError('blocked', 'local name');
  let addresses;
  if (net.isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await dns.lookup(host, { all: true })).map((a) => a.address);
    } catch (e) {
      throw new WebError('network', `${host}: ${e.code || e.message}`);
    }
  }
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new WebError('blocked', 'local address');
  return u;
}

async function readLimited(res, maxBytes) {
  const chunks = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    size += value.length;
    if (size >= maxBytes) {
      try { await reader.cancel(); } catch (_) {}
      break;
    }
  }
  return Buffer.concat(chunks);
}

function decodeBody(buf, contentType) {
  let charset = (contentType.match(/charset=["']?([\w-]+)/i) || [])[1];
  if (!charset) {
    const head = buf.subarray(0, 4096).toString('latin1');
    charset = (head.match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1];
  }
  try {
    return new TextDecoder(charset || 'utf-8').decode(buf);
  } catch (_) {
    return buf.toString('utf8');
  }
}

// → { url (after redirects), title, text }
async function fetchPage(rawUrl) {
  const deadline = AbortSignal.timeout(PAGE_TIMEOUT_MS);
  const language = i18n.getLanguage() === 'de' ? 'de-DE,de;q=0.9,en;q=0.6' : 'en;q=0.9,*;q=0.5';
  let url = rawUrl;
  // Redirects are followed by hand so that every hop is checked against the local network
  for (let hop = 0; hop < 5; hop++) {
    const u = await assertPublicUrl(url);
    let res;
    try {
      res = await fetch(u, {
        redirect: 'manual',
        signal: deadline,
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml,text/plain;q=0.8', 'Accept-Language': language },
      });
    } catch (e) {
      throw new WebError('network', e.cause?.code || e.message);
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      try { await res.body?.cancel(); } catch (_) {}
      if (!location) throw new WebError('service', 'redirect without a target');
      url = new URL(location, u).href;
      continue;
    }
    if (!res.ok) {
      try { await res.body?.cancel(); } catch (_) {}
      throw new WebError('service', `HTTP ${res.status}`);
    }
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (!/text\/html|application\/xhtml|text\/plain/.test(type)) {
      try { await res.body?.cancel(); } catch (_) {}
      throw new WebError('service', `not a text page (${type || 'unknown type'})`);
    }
    let body;
    try {
      body = decodeBody(await readLimited(res, PAGE_MAX_BYTES), type);
    } catch (e) {
      throw new WebError('network', e.cause?.code || e.message);
    }
    if (type.includes('text/plain')) return { url: u.href, title: '', text: cleanText(body) };
    return { url: u.href, ...htmlToText(body) };
  }
  throw new WebError('service', 'too many redirects');
}

/* ── From a page to the passages that matter ──────────────────────────────── */

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '', euro: '€', pound: '£',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß',
  eacute: 'é', egrave: 'è', agrave: 'à', ccedil: 'ç',
  ndash: '–', mdash: '—', hellip: '…', middot: '·', bull: '•', times: '×', deg: '°',
  laquo: '«', raquo: '»', bdquo: '„', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', sbquo: '‚',
  copy: '©', reg: '®', trade: '™', sup2: '²', sup3: '³', frac12: '½', permil: '‰',
};

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
    }
    if (e in ENTITIES) return ENTITIES[e];
    const low = e.toLowerCase();
    return low in ENTITIES ? ENTITIES[low] : m;
  });
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// Tidy lines: one space between words, no empty lines, no repeated lines
function cleanText(s) {
  const out = [];
  for (const raw of String(s || '').split('\n')) {
    const line = raw.replace(/[\s\u00a0]+/g, ' ').replace(/(?:\s*\|\s*)+$/, '').trim();
    if (!line || /^[-|•·\s]+$/.test(line)) continue;
    if (out[out.length - 1] === line) continue;
    out.push(line);
  }
  return out.join('\n');
}

// Plain text of an HTML page. Tables keep their rows (cells separated by "|"), because
// prices and conditions usually sit in tables.
function htmlToText(html) {
  let s = String(html || '');
  const title = stripTags((s.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').slice(0, 200);
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|noscript|svg|template|iframe|head|nav|footer|button|select|aside|video|audio|canvas|dialog)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  // The main part of the page, if it is marked as such
  const main = (s.match(/<main\b[^>]*>([\s\S]*?)<\/main\s*>/i) || [])[1];
  if (main && main.length > 1500) s = main;
  s = s
    .replace(/<\/(td|th)\s*>/gi, ' | ')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<h[1-6]\b[^>]*>/gi, '\n## ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/?(p|div|section|article|main|header|tr|table|thead|tbody|ul|ol|dl|dt|dd|h[1-6]|blockquote|pre|figure|figcaption|details|summary|address|form)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return { title, text: cleanText(decodeEntities(s)) };
}

// Words of the question and the queries that a passage is rated by
function termsOf(...texts) {
  const words = texts.join(' ').toLowerCase().match(/[\p{L}\d][\p{L}\d-]{3,}/gu) || [];
  return [...new Set(words)].slice(0, 30);
}

// A long page is cut down to its beginning and the passages that match the question
// best (passages with prices are preferred), in the order of the page. Room that is left
// is filled from the top.
function pickPassages(text, terms, budget) {
  if (text.length <= budget) return text;
  const blocks = [];
  let cur = '';
  const push = () => { if (cur) { blocks.push(cur); cur = ''; } };
  for (let line of text.split('\n')) {
    while (line.length > 1200) {
      push();
      blocks.push(line.slice(0, 1200));
      line = line.slice(1200);
    }
    if (cur && cur.length + line.length > 700) push();
    cur += (cur ? '\n' : '') + line;
  }
  push();

  const rated = blocks.map((b, i) => {
    const low = b.toLowerCase();
    let score = 0;
    for (const term of terms) if (low.includes(term)) score += 2;
    if (/[€$£%]|\d[.,]\d{2}\b|\bkwh\b|\beur\b/i.test(b)) score += 1;
    return { i, score };
  });
  const keep = new Set([0]);
  let used = blocks[0].length;
  for (const r of rated.sort((a, b) => b.score - a.score || a.i - b.i)) {
    if (keep.has(r.i)) continue;
    if (used + blocks[r.i].length > budget) continue;
    keep.add(r.i);
    used += blocks[r.i].length;
  }
  let out = '';
  let prev = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (prev >= 0) out += i === prev + 1 ? '\n' : '\n[...]\n';
    out += blocks[i];
    prev = i;
  }
  return out.slice(0, budget);
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch (_) {
    return '';
  }
}

function urlKey(url) {
  try {
    const u = new URL(url);
    return (u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/+$/, '') + u.search).toLowerCase();
  } catch (_) {
    return String(url);
  }
}

/* ── Research for one chat question ───────────────────────────────────────── */

// queries: search queries written by the model; urls: links from the question;
// budget: characters of web text the answer has room for.
// → { queries (as they were sent), sources: [{ n, title, url, host, text }], error }
//   error: '' or the code of what went wrong: 'limit', 'auth', 'config', 'network',
//   'service' (the search failed), 'page', 'blocked' (a link from the question could not
//   be read), 'empty' (nothing usable found)
async function research({ queries = [], urls = [], question = '', budget = WEB_BUDGET_CHARS } = {}) {
  const api = module.exports; // looked up late so that tests can replace search and fetchPage
  const cfg = settings();
  const errors = [];
  const sent = [];
  const lists = [];

  const wanted = [...new Set(queries.map(sanitizeQuery).filter(Boolean))].slice(0, MAX_QUERIES);
  for (const q of wanted) {
    try {
      lists.push(await api.search(q, cfg));
      sent.push(q);
    } catch (e) {
      const code = e.code || 'service';
      errors.push(code);
      console.warn(`[Web] Search failed (${code}): ${e.message}`);
      if (code !== 'network' && code !== 'service') break; // key or quota: the next query fails the same way
    }
  }

  const given = urls.slice(0, MAX_LINKS).map((url) => ({ title: '', url, snippet: '', text: '', given: true }));
  const seen = new Set(given.map((c) => urlKey(c.url)));
  const found = [];
  for (let i = 0; i < RESULTS_PER_QUERY; i++) {
    for (const list of lists) {
      const r = list[i];
      if (!r || !/^https?:\/\//i.test(r.url || '')) continue;
      const key = urlKey(r.url);
      if (seen.has(key) || SKIP_HOSTS.test(hostOf(r.url))) continue;
      seen.add(key);
      found.push({ ...r, given: false });
    }
  }
  const picked = [...given, ...found.slice(0, MAX_PAGES)];

  await Promise.all(picked.map(async (c) => {
    if (c.text && c.text.length >= MIN_PAGE_CHARS) {
      c.text = cleanText(c.text);
      return;
    }
    try {
      const page = await api.fetchPage(c.url);
      c.text = page.text || '';
      if (!c.title) c.title = page.title || '';
    } catch (e) {
      c.text = '';
      console.warn(`[Web] ${hostOf(c.url)}: ${e.message}`);
      if (c.given) errors.push(e.code === 'blocked' ? 'blocked' : 'page');
    }
  }));

  const usable = picked.filter((c) => c.text.length >= MIN_PAGE_CHARS || String(c.snippet || '').length >= 60);
  const terms = termsOf(question, ...sent);
  const each = Math.max(1500, Math.floor(budget / Math.max(1, usable.length)));
  const sources = usable.map((c, i) => ({
    n: i + 1,
    title: String(c.title || '').replace(/\s+/g, ' ').trim().slice(0, 160) || hostOf(c.url),
    url: c.url,
    host: hostOf(c.url),
    text: c.text.length >= MIN_PAGE_CHARS ? pickPassages(c.text, terms, each) : String(c.snippet).trim(),
  }));

  const tried = wanted.length > 0 || given.length > 0;
  console.log(`[Web] ${sent.length} queries, ${picked.length} pages, ${sources.length} usable`);
  const pageErrors = errors.filter((e) => e === 'page' || e === 'blocked');
  const shown = sent.length ? pageErrors : errors;
  return { queries: sent, sources, error: shown[0] || (tried && !sources.length ? 'empty' : '') };
}

module.exports = {
  DEFAULTS, PROVIDERS, WEB_BUDGET_CHARS, WebError,
  settings, isEnabled, canSearch,
  sanitizeQuery, extractUrls,
  search, fetchPage, research,
  _internal: { isPrivateAddress, assertPublicUrl, htmlToText, pickPassages, termsOf, searchTavily, searchBrave, searchSearxng },
};
