const llamaService = require('./llamaService');
const dbService = require('./dbService');
const prompts = require('./prompts');
const i18n = require('./i18n');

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
// onDelta(textPiece): called with every new piece of the answer as soon as the
// model writes it. Without onDelta the answer arrives in one piece.
async function generateResponse(message, docGroups, history, onDelta) {
  // Context budget: the server runs with 32k tokens. Documents in ranked order
  // until the budget is used up; the rest is left for history and answer.
  const p = prompts.get().chat;
  const contextParts = [];
  let budget = CONTEXT_BUDGET_CHARS;
  for (const d of docGroups) {
    if (budget <= 500) break;
    const head = p.docHeader(d);
    let text = d.chunks.join('\n[...]\n');
    if (head.length + text.length > budget) text = text.slice(0, Math.max(0, budget - head.length)) + ' [...]';
    contextParts.push(head + text);
    budget -= head.length + text.length;
  }

  const contextStr = contextParts.length > 0
    ? contextParts.join('\n\n')
    : p.noDocuments;

  const systemPrompt = p.system({ today: new Date().toLocaleDateString(i18n.dateLocale()) });

  const messages = [{ role: 'system', content: systemPrompt }];

  // Append the last 6 messages (3 turns) from the history
  for (const msg of history.slice(-6)) {
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    messages.push({ role: msg.role, content: String(msg.content || '').slice(0, 4000) });
  }

  messages.push({
    role: 'user',
    content: p.question({ context: contextStr, message })
  });

  const opts = { temperature: 0.5, maxTokens: 2048, label: 'Chat' };
  const response = onDelta
    ? await llamaService.chatStream(messages, opts, onDelta)
    : await llamaService.chat(messages, opts);
  return response.trim();
}

// The whole path of a chat question: determine search terms, fetch text pieces, answer.
//   hooks.onStage('search' | 'answer')   where the request currently stands
//   hooks.onDelta(textPiece)              the answer as it takes shape
async function answer(message, history, hooks = {}) {
  const stage = hooks.onStage || (() => {});
  stage('search');
  const params = await parseQuery(message, history);
  console.log('[Chat] Search parameters:', JSON.stringify(params));
  const docGroups = retrieveChunks(params);
  console.log(`[Chat] ${docGroups.length} documents found`);
  stage('answer');
  const text = await generateResponse(message, docGroups, history, hooks.onDelta);
  return { text, docGroups };
}

module.exports = { chunkText, chunkDocument, ensureChunks, parseQuery, retrieveChunks, generateResponse, answer };
