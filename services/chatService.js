const llamaService = require('./llamaService');
const dbService = require('./dbService');
const prompts = require('./prompts');
const i18n = require('./i18n');
const configService = require('./configService');
const webService = require('./webService');

const CHUNK_SIZE = 600;    // words per chunk
const CHUNK_OVERLAP = 100; // words of overlap between chunks
const CONTEXT_BUDGET_CHARS = 60000; // approx. 17k tokens of document excerpts per answer

/* ── Text chunking ────────────────────────────────────────────────────────── */
function chunkText(text) {
  const words = text.split(/\s+/).filter(w => w.length > 0);
  if (words.length === 0) return [];
  if (words.length <= CHUNK_SIZE) return [words.join(' ')];

  const chunks = [];
  let start = 0;
  while (start < words.length) {
    const end = Math.min(start + CHUNK_SIZE, words.length);
    chunks.push(words.slice(start, end).join(' '));
    if (end === words.length) break;
    start += CHUNK_SIZE - CHUNK_OVERLAP;
  }
  return chunks;
}

function chunkDocument(docId, rawText) {
  if (!rawText || rawText.trim().length < 20) return;
  dbService.deleteChunks(docId);
  const chunks = chunkText(rawText);
  if (chunks.length > 0) dbService.insertChunks(docId, chunks);
  console.log(`[Chat] Doc ${docId}: ${chunks.length} chunks`);
}

// Process existing documents without chunks once
async function ensureChunks() {
  const docs = dbService.getDocumentsWithoutChunks();
  if (docs.length === 0) return;
  console.log(`[Chat] Migration: chunking ${docs.length} documents...`);
  for (const doc of docs) chunkDocument(doc.id, doc.raw_text);
  console.log(`[Chat] Migration finished`);
}

/* ── Query parsing ────────────────────────────────────────────────────────── */
const QUERY_SCHEMA = {
  type: 'object',
  properties: {
    searchTerms: { type: 'string' },
    institution: { type: 'string' },
    year: { type: 'string' }
  },
  required: ['searchTerms', 'institution', 'year'],
  additionalProperties: false
};

async function parseQuery(message, history) {
  const p0 = prompts.get().chat;
  const context = history.length > 0
    ? p0.queryContext(history.slice(-3).map(m => `${m.role}: ${String(m.content || '').slice(0, 160)}`).join('\n'))
    : '';
  const systemPrompt = p0.querySystem;
  const prompt = p0.queryTask({ context, message });

  try {
    const p = await llamaService.chatJson([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: prompt }
    ], QUERY_SCHEMA, { maxTokens: 200, label: 'Search query' });

    const clean = (v) => (typeof v === 'string' && v.trim() && v.trim().toLowerCase() !== 'null') ? v.trim() : null;
    const year = clean(p.year);
    return {
      searchTerms: clean(p.searchTerms) || message,
      institution: clean(p.institution),
      year: year && /^\d{4}$/.test(year) ? year : null
    };
  } catch (e) {
    console.error('[Chat] parseQuery error:', e.message);
  }
  return { searchTerms: message, institution: null, year: null };
}

/* ── Retrieval ────────────────────────────────────────────────────────────── */
function retrieveChunks(params) {
  return dbService.searchChunks(params);
}

/* ── Response generation ─────────────────────────────────────────────────── */
// Document excerpts in ranked order until the budget is used up
function docContext(docGroups, budget) {
  const p = prompts.get().chat;
  const contextParts = [];
  for (const d of docGroups) {
    if (budget <= 500) break;
    const head = p.docHeader(d);
    let text = d.chunks.join('\n[...]\n');
    if (head.length + text.length > budget) text = text.slice(0, Math.max(0, budget - head.length)) + ' [...]';
    contextParts.push(head + text);
    budget -= head.length + text.length;
  }
  return contextParts.length > 0 ? contextParts.join('\n\n') : p.noDocuments;
}

function today() {
  return new Date().toLocaleDateString(i18n.dateLocale());
}

// The last 6 messages (3 turns) of the conversation
function historyMessages(history, maxChars) {
  const out = [];
  for (const msg of history.slice(-6)) {
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    // without the source numbers of earlier answers: they would be mixed up with the new ones
    out.push({ role: msg.role, content: String(msg.content || '').replace(/ ?\[W\d+(?:\s*[,;]\s*W\d+)*\]/g, '').slice(0, maxChars) });
  }
  return out;
}

// onDelta(textPiece): called with every new piece of the answer as soon as the
// model writes it. Without onDelta the answer arrives in one piece.
// web: result of researchWeb(), if the question was researched on the internet.
async function generateResponse(message, docGroups, history, onDelta, web) {
  const p = prompts.get().chat;
  let messages;
  if (web && web.sources && web.sources.length > 0) {
    const webText = web.sources.map((s) => p.webHeader(s) + s.text).join('\n\n');
    messages = webMessages(history, docGroups, p.webQuestion({ web: webText, message }));
  } else {
    // Context budget: the server runs with 32k tokens. Documents until the budget
    // is used up; the rest is left for history and answer.
    messages = [
      { role: 'system', content: p.system({ today: today() }) },
      ...historyMessages(history, 4000),
      { role: 'user', content: p.question({ context: docContext(docGroups, CONTEXT_BUDGET_CHARS), message }) },
    ];
  }

  const opts = { temperature: 0.5, maxTokens: 2048, label: 'Chat' };
  const response = onDelta
    ? await llamaService.chatStream(messages, opts, onDelta)
    : await llamaService.chat(messages, opts);
  return response.trim();
}

/* ── Internet research (optional, see webService.js) ─────────────────────── */
// With web sources the documents share the context with the pages. The sizes fit a
// 32k context and are scaled with the configured context size.
const WEB_DOC_BUDGET_CHARS = 34000;
const WEB_HISTORY_CHARS = 2500;

function contextScale() {
  const ctx = parseInt(configService.getConfig().llmCtxSize, 10) || llamaService.DEFAULTS.llmCtxSize;
  return Math.min(1.5, Math.max(0.4, ctx / 32768));
}

// A request with internet access. The request for the search queries and the request
// for the answer share everything up to and including the documents, so llama-server
// reads the documents only once.
function webMessages(history, docGroups, task) {
  const p = prompts.get().chat;
  const scale = contextScale();
  return [
    { role: 'system', content: p.webSystem({ today: today() }) },
    ...historyMessages(history, Math.round(WEB_HISTORY_CHARS * scale)),
    { role: 'user', content: p.docsBlock(docContext(docGroups, Math.round(WEB_DOC_BUDGET_CHARS * scale))) + task },
  ];
}

const WEB_PLAN_SCHEMA = {
  type: 'object',
  properties: {
    queries: { type: 'array', items: { type: 'string' }, maxItems: 3 }
  },
  required: ['queries'],
  additionalProperties: false
};

// The model reads the question and the documents and writes the search queries;
// webService sends them and reads the pages. Links in the question are read directly.
// → { queries, sources: [{ n, title, url, host, text }], error }
async function researchWeb(message, history, docGroups) {
  const p = prompts.get().chat;
  const urls = webService.extractUrls(message);
  let queries = [];
  if (webService.canSearch()) {
    try {
      const out = await llamaService.chatJson(
        webMessages(history, docGroups, p.webPlanTask({ message, links: urls.join(' ') })),
        WEB_PLAN_SCHEMA, { maxTokens: 300, label: 'Web queries' });
      queries = Array.isArray(out.queries) ? out.queries.filter((q) => typeof q === 'string') : [];
    } catch (e) {
      console.error('[Chat] Web query error:', e.message);
    }
  } else if (urls.length === 0) {
    return { queries: [], sources: [], error: 'config' };
  }
  if (queries.length === 0 && urls.length === 0) return { queries: [], sources: [], error: '' };
  return webService.research({
    queries, urls, question: message,
    budget: Math.round(webService.WEB_BUDGET_CHARS * contextScale()),
  });
}

// The whole path of a chat question: determine search terms, fetch text pieces,
// research on the internet if asked for, answer.
//   hooks.web                                     research this question on the internet
//   hooks.onStage('search' | 'web' | 'answer')   where the request currently stands
//   hooks.onDelta(textPiece)                      the answer as it takes shape
// → { text, docGroups, web }; web is null or { queries, sources: [{ n, title, url, host }], error }
async function answer(message, history, hooks = {}) {
  const stage = hooks.onStage || (() => {});
  stage('search');
  const params = await parseQuery(message, history);
  console.log('[Chat] Search parameters:', JSON.stringify(params));
  const docGroups = retrieveChunks(params);
  console.log(`[Chat] ${docGroups.length} documents found`);

  let web = null;
  if (hooks.web && webService.isEnabled()) {
    stage('web');
    try {
      web = await researchWeb(message, history, docGroups);
    } catch (e) {
      console.error('[Chat] Web research error:', e.message);
      web = { queries: [], sources: [], error: 'service' };
    }
  }

  stage('answer');
  const text = await generateResponse(message, docGroups, history, hooks.onDelta, web);

  // For the interface: what was searched and which pages were read, without their text
  const webInfo = web && (web.queries.length > 0 || web.sources.length > 0 || web.error)
    ? { queries: web.queries, sources: web.sources.map(({ n, title, url, host }) => ({ n, title, url, host })), error: web.error || '' }
    : null;
  return { text, docGroups, web: webInfo };
}

module.exports = { chunkText, chunkDocument, ensureChunks, parseQuery, retrieveChunks, generateResponse, researchWeb, answer };
