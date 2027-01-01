const path = require('path');
const Database = require('better-sqlite3');
const fs = require('fs');
const crypto = require('crypto');
const i18n = require('./i18n');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'db', 'vault.db');

let db;

function init() {
  const dbDir = path.dirname(DB_PATH);
  if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_filename TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      category TEXT NOT NULL,
      institution TEXT NOT NULL,
      doc_type TEXT NOT NULL,
      doc_date TEXT,
      import_date TEXT NOT NULL,
      raw_text TEXT,
      confidence REAL DEFAULT 1.0,
      status TEXT DEFAULT 'ok',
      notes TEXT,
      file_hash TEXT
    );

    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    );

    CREATE TABLE IF NOT EXISTS institutions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      UNIQUE(name, category)
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
      id UNINDEXED,
      original_filename,
      category,
      institution,
      doc_type,
      raw_text,
      content='documents',
      content_rowid='id'
    );

    CREATE TABLE IF NOT EXISTS deadlines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      description TEXT,
      deadline_date TEXT,
      category TEXT DEFAULT 'other',
      status TEXT DEFAULT 'open',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS document_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL,
      content TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS document_chunks_fts USING fts5(
      document_id UNINDEXED,
      content,
      content=document_chunks,
      content_rowid=id
    );

    CREATE TABLE IF NOT EXISTS chats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT 'New chat',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      doc_refs TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );


  `);

  // Migration: add the file_hash column to existing databases
  try { db.exec(`ALTER TABLE documents ADD COLUMN file_hash TEXT`); } catch (_) {}
  // Migration: web sources of a chat answer (see webService.js)
  try { db.exec(`ALTER TABLE chat_messages ADD COLUMN web_refs TEXT`); } catch (_) {}

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON document_chunks BEGIN
      INSERT INTO document_chunks_fts(rowid, document_id, content)
      VALUES (new.id, new.document_id, new.content);
    END;

    CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON document_chunks BEGIN
      INSERT INTO document_chunks_fts(document_chunks_fts, rowid, document_id, content)
      VALUES ('delete', old.id, old.document_id, old.content);
    END;

    CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON documents BEGIN
      INSERT INTO documents_fts(rowid, id, original_filename, category, institution, doc_type, raw_text)
      VALUES (new.id, new.id, new.original_filename, new.category, new.institution, new.doc_type, new.raw_text);
    END;

    CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON documents BEGIN
      INSERT INTO documents_fts(documents_fts, rowid, id, original_filename, category, institution, doc_type, raw_text)
      VALUES ('delete', old.id, old.id, old.original_filename, old.category, old.institution, old.doc_type, old.raw_text);
    END;

    CREATE TRIGGER IF NOT EXISTS docs_au AFTER UPDATE ON documents BEGIN
      INSERT INTO documents_fts(documents_fts, rowid, id, original_filename, category, institution, doc_type, raw_text)
      VALUES ('delete', old.id, old.id, old.original_filename, old.category, old.institution, old.doc_type, old.raw_text);
      INSERT INTO documents_fts(rowid, id, original_filename, category, institution, doc_type, raw_text)
      VALUES (new.id, new.id, new.original_filename, new.category, new.institution, new.doc_type, new.raw_text);
    END;
  `);

  // Inbox folder: which scans have already been processed (hash of the original scan)
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_log (
      file_hash TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      processed_at TEXT DEFAULT (datetime('now')),
      result TEXT
    );
  `);

  // Hash of the original scan a document was cut from: this is how the inbox
  // tells whether a scan is already in the vault (and documents from it still exist).
  try { db.exec(`ALTER TABLE documents ADD COLUMN source_hash TEXT`); } catch (_) {}

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_documents_hash   ON documents(file_hash);
    CREATE INDEX IF NOT EXISTS idx_documents_source ON documents(source_hash);
    CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);
    CREATE INDEX IF NOT EXISTS idx_documents_cat    ON documents(category, institution);
    CREATE INDEX IF NOT EXISTS idx_chunks_doc       ON document_chunks(document_id);
    CREATE INDEX IF NOT EXISTS idx_deadlines_doc    ON deadlines(document_id);
  `);

  // Backfill: compute hashes for documents that do not have one yet
  const missing = db.prepare(`SELECT id, stored_path FROM documents WHERE file_hash IS NULL`).all();
  if (missing.length > 0) {
    console.log(`[DB] Backfilling file_hash for ${missing.length} documents...`);
    const update = db.prepare(`UPDATE documents SET file_hash = ? WHERE id = ?`);
    for (const doc of missing) {
      try {
        if (fs.existsSync(doc.stored_path)) {
          const hash = crypto.createHash('sha256').update(fs.readFileSync(doc.stored_path)).digest('hex');
          update.run(hash, doc.id);
        }
      } catch (_) {}
    }
    console.log(`[DB] Backfill finished.`);
  }

  // Databases from before the interface became bilingual stored German labels:
  // turn them into the language-neutral values used now.
  db.exec(`UPDATE documents SET status = 'review' WHERE status = 'pruefen'`);
  const legacy = { 'Kündigung': 'cancellation', 'Zahlung': 'payment', 'Verlängerung': 'renewal', 'Steuer': 'tax', 'Sonstiges': 'other' };
  const rename = db.prepare(`UPDATE deadlines SET category = ? WHERE category = ?`);
  for (const [from, to] of Object.entries(legacy)) rename.run(to, from);
}

// Several writes as one unit: either all or none
function transaction(fn) {
  return db.transaction(fn)();
}

function findByHash(hash) {
  return db.prepare(`SELECT id, original_filename, stored_path FROM documents WHERE file_hash = ?`).get(hash);
}

/* ── Inbox folder ─────────────────────────────────────────────────────────── */
function findInboxLog(hash) {
  return db.prepare(`SELECT * FROM inbox_log WHERE file_hash = ?`).get(hash);
}

// Are there still documents from this scan? If all were deleted, the same
// scan may be processed again.
function findBySourceHash(hash) {
  return db.prepare(`SELECT id FROM documents WHERE source_hash = ? OR file_hash = ? LIMIT 1`).get(hash, hash);
}

function deadlineExists(documentId, title, date) {
  return !!db.prepare(`
    SELECT 1 FROM deadlines
    WHERE title = ? AND IFNULL(deadline_date, '') = IFNULL(?, '') AND IFNULL(document_id, 0) = IFNULL(?, 0)
    LIMIT 1
  `).get(title, date || null, documentId || null);
}

function logInbox(hash, filename, result) {
  db.prepare(`INSERT OR REPLACE INTO inbox_log (file_hash, filename, result) VALUES (?, ?, ?)`)
    .run(hash, filename, result || null);
}

function setDocumentStatus(id, status, notes) {
  db.prepare(`UPDATE documents SET status = ?, notes = ? WHERE id = ?`).run(status, notes || null, id);
}

function updateDocumentPath(id, storedPath, relativePath) {
  db.prepare(`UPDATE documents SET stored_path = ?, relative_path = ? WHERE id = ?`).run(storedPath, relativePath, id);
}

function getReviewCount() {
  return db.prepare(`SELECT COUNT(*) as c FROM documents WHERE status = 'review'`).get().c;
}

function insertDocument(doc) {
  const stmt = db.prepare(`
    INSERT INTO documents
      (original_filename, stored_path, relative_path, category, institution, doc_type, doc_date, import_date, raw_text, confidence, status, notes, file_hash, source_hash)
    VALUES
      (@original_filename, @stored_path, @relative_path, @category, @institution, @doc_type, @doc_date, @import_date, @raw_text, @confidence, @status, @notes, @file_hash, @source_hash)
  `);

  const result = stmt.run({
    original_filename: doc.original_filename,
    stored_path: doc.stored_path,
    relative_path: doc.relative_path,
    category: doc.category,
    institution: doc.institution,
    doc_type: doc.doc_type,
    doc_date: doc.doc_date || null,
    import_date: new Date().toISOString(),
    raw_text: doc.raw_text || '',
    confidence: doc.confidence ?? 1.0,
    status: doc.status || 'ok',
    notes: doc.notes || null,
    file_hash: doc.file_hash || null,
    source_hash: doc.source_hash || null
  });

  // Maintain category + institution
  db.prepare(`INSERT OR IGNORE INTO categories (name) VALUES (?)`).run(doc.category);
  db.prepare(`INSERT OR IGNORE INTO institutions (name, category) VALUES (?, ?)`).run(doc.institution, doc.category);

  return result.lastInsertRowid;
}

// Lists only get the beginning of the text: the full text of all documents would
// be several megabytes on every refresh of the interface. The whole text comes from
// getDocumentById.
const LIST_COLS = `id, original_filename, stored_path, relative_path, category, institution, doc_type,
  doc_date, import_date, confidence, status, notes, file_hash,
  substr(raw_text, 1, 600) AS raw_preview, length(raw_text) AS text_length`;
const LIST_COLS_D = LIST_COLS.replace(/\b(id|original_filename|stored_path|relative_path|category|institution|doc_type|doc_date|import_date|confidence|status|notes|file_hash|raw_text)\b/g, 'd.$1');

// Search words for FTS5: letters and digits only, each word as a prefix.
// Special characters (e-mail, §, brackets) would be syntax errors for FTS5.
function ftsWords(text) {
  return [...new Set(String(text || '').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || [])].slice(0, 16);
}

function getDocuments(filters = {}) {
  let query = `SELECT ${LIST_COLS} FROM documents WHERE 1=1`;
  const params = [];

  if (filters.category) {
    query += ` AND category = ?`;
    params.push(filters.category);
  }
  if (filters.institution) {
    query += ` AND institution = ?`;
    params.push(filters.institution);
  }
  if (filters.year) {
    query += ` AND strftime('%Y', doc_date) = ?`;
    params.push(String(filters.year));
  }
  if (filters.status) {
    query += ` AND status = ?`;
    params.push(filters.status);
  }

  query += ` ORDER BY import_date DESC`;
  return db.prepare(query).all(...params);
}

function getDocumentById(id) {
  return db.prepare(`SELECT * FROM documents WHERE id = ?`).get(id);
}

function getDocumentsByIds(ids) {
  const clean = (ids || []).map(Number).filter(Number.isInteger).slice(0, 50);
  if (!clean.length) return [];
  const rows = db.prepare(`SELECT ${LIST_COLS} FROM documents WHERE id IN (${clean.map(() => '?').join(',')})`).all(...clean);
  return clean.map((id) => rows.find((r) => r.id === id)).filter(Boolean);
}

function searchDocuments(query) {
  if (!query || query.trim().length < 2) return getDocuments();
  const words = ftsWords(query);
  if (words.length) {
    try {
      // All words must occur (each as the start of a word), best hits first
      return db.prepare(`
        SELECT ${LIST_COLS_D} FROM documents_fts
        JOIN documents d ON d.id = documents_fts.rowid
        WHERE documents_fts MATCH ?
        ORDER BY bm25(documents_fts)
      `).all(words.map((w) => `"${w}"*`).join(' '));
    } catch (e) {
      console.warn('[DB] Full-text search failed, using LIKE:', e.message);
    }
  }
  const like = `%${query.trim()}%`;
  return db.prepare(`
    SELECT ${LIST_COLS} FROM documents
    WHERE original_filename LIKE ? OR category LIKE ? OR institution LIKE ?
      OR doc_type LIKE ? OR raw_text LIKE ?
    ORDER BY import_date DESC
  `).all(like, like, like, like, like);
}

function getCategoryTree() {
  // One query instead of several per category and institution
  const rows = db.prepare(`
    SELECT category, institution, COUNT(*) AS c FROM documents
    GROUP BY category, institution ORDER BY category, institution
  `).all();
  const tree = [];
  for (const r of rows) {
    let cat = tree[tree.length - 1];
    if (!cat || cat.name !== r.category) {
      cat = { name: r.category, institutions: [], count: 0 };
      tree.push(cat);
    }
    cat.institutions.push({ name: r.institution, count: r.c });
    cat.count += r.c;
  }

  // Unsorted
  const unsorted = db.prepare(`SELECT COUNT(*) as c FROM documents WHERE status = 'unsorted'`).get();
  if (unsorted.c > 0) {
    tree.push({ name: i18n.t('tree.unsorted'), institutions: [], count: unsorted.c, special: true, status: 'unsorted' });
  }

  // Review: filed automatically, but assignment or splitting uncertain
  const review = getReviewCount();
  if (review > 0) {
    tree.unshift({ name: i18n.t('tree.review'), institutions: [], count: review, special: true, status: 'review' });
  }

  return tree;
}

function getCategories() {
  return db.prepare(`SELECT DISTINCT category FROM documents ORDER BY category`).all().map(r => r.category);
}

function updateDocument(id, fields) {
  const { category, institution, doc_type, doc_date } = fields;
  db.prepare(`
    UPDATE documents SET category = ?, institution = ?, doc_type = ?, doc_date = ?
    WHERE id = ?
  `).run(category, institution, doc_type, doc_date || null, id);

  // Keep category + institution up to date
  if (category) db.prepare(`INSERT OR IGNORE INTO categories (name) VALUES (?)`).run(category);
  if (institution && category) db.prepare(`INSERT OR IGNORE INTO institutions (name, category) VALUES (?, ?)`).run(institution, category);
}

function deleteDocument(id) {
  transaction(() => {
    // Open deadlines belong to the letter: without the document they would stay
    // in the calendar as ownerless entries (and twice, if it is scanned again).
    // Completed ones are kept as history.
    db.prepare(`DELETE FROM deadlines WHERE document_id = ? AND status = 'open'`).run(id);
    db.prepare(`DELETE FROM documents WHERE id = ?`).run(id);
  });
}

/* ── Deadlines ────────────────────────────────────────────────────────────── */
function getDeadlines(filter = {}) {
  // With origin: which letter the deadline comes from and where it is stored
  let query = `
    SELECT dl.*, d.institution AS doc_institution, d.doc_type AS doc_type, d.stored_path AS doc_path
    FROM deadlines dl LEFT JOIN documents d ON d.id = dl.document_id WHERE 1=1`;
  const params = [];
  if (filter.status && filter.status !== 'all') {
    query += ` AND dl.status = ?`;
    params.push(filter.status);
  }
  query += ` ORDER BY CASE WHEN dl.deadline_date IS NULL THEN 1 ELSE 0 END, dl.deadline_date ASC`;
  return db.prepare(query).all(...params);
}

function insertDeadline(data) {
  const result = db.prepare(`
    INSERT INTO deadlines (document_id, title, description, deadline_date, category, status)
    VALUES (@document_id, @title, @description, @deadline_date, @category, @status)
  `).run({
    document_id: data.document_id || null,
    title: data.title,
    description: data.description || null,
    deadline_date: data.deadline_date || null,
    category: data.category || 'other',
    status: data.status || 'open'
  });
  return result.lastInsertRowid;
}

function updateDeadline(id, fields) {
  const allowed = ['title', 'description', 'deadline_date', 'category', 'status', 'document_id'];
  const sets = Object.keys(fields).filter(k => allowed.includes(k)).map(k => `${k} = @${k}`);
  if (!sets.length) return;
  db.prepare(`UPDATE deadlines SET ${sets.join(', ')} WHERE id = @id`)
    .run({ ...fields, id });
}

function deleteDeadline(id) {
  db.prepare(`DELETE FROM deadlines WHERE id = ?`).run(id);
}

function getOpenDeadlineCount() {
  const today = new Date().toISOString().slice(0, 10);
  return db.prepare(`
    SELECT COUNT(*) as c FROM deadlines
    WHERE status = 'open'
  `).get().c;
}

/* ── Chunks ───────────────────────────────────────────────────────────────── */
function insertChunks(docId, chunks) {
  const insert = db.prepare(`INSERT INTO document_chunks (document_id, chunk_index, content) VALUES (?, ?, ?)`);
  const insertMany = db.transaction((items) => {
    for (let i = 0; i < items.length; i++) insert.run(docId, i, items[i]);
  });
  insertMany(chunks);
}

function deleteChunks(docId) {
  db.prepare(`DELETE FROM document_chunks WHERE document_id = ?`).run(docId);
}

function getDocumentsWithoutChunks() {
  return db.prepare(`
    SELECT id, raw_text FROM documents
    WHERE id NOT IN (SELECT DISTINCT document_id FROM document_chunks)
    AND raw_text IS NOT NULL AND length(trim(raw_text)) > 20
  `).all();
}

// Words that occur in almost every question and tell the search nothing
const STOPWORDS = new Set(('der die das den dem des ein eine einen einem einer und oder aber nicht kein keine ' +
  'ich du er sie es wir ihr mein meine meinen meinem dein ist sind war waren wird werden hat habe haben hatte ' +
  'was wie wo wann wer warum welche welcher welches wieviel viel für von mit bei im in an auf aus zu zum zur ' +
  'über unter nach vor bis ab seit als auch noch nur schon mal bitte gibt es man kann muss soll alle alles ' +
  'dokument dokumente dokumenten unterlagen zeig zeige liste finde ' +
  // English
  'the a an and or but not no i you he she it we they my your is are was were be been will has have had do does did ' +
  'what how where when who why which much many for of with at in on from to by about under after before until since as ' +
  'also still only already please there can must should all any document documents papers show list find me').split(' '));

// Finds the chunks the chat answers from.
// - Search words joined with OR and sorted by hit quality (bm25): a chunk
//   does not have to contain all words, the best ones come first.
// - Institution and year are preferences, not hard filters: if they yield nothing,
//   the search runs without them. The year also matches if it only occurs in the text
//   (a letter from 2026 about the prices from 2027 on).
function searchChunks(params = {}) {
  const { searchTerms, institution, year } = params;
  // Category is deliberately not used as a filter — too many misclassifications
  // Normalize the institution: remove dots + spaces for a tolerant comparison
  // e.g. "Sample Telecom" and "sampletelecom" both become "sampletelecom"
  const instNorm = institution ? institution.replace(/[\s.]/g, '').toLowerCase() : null;
  const yearOk = year && /^\d{4}$/.test(String(year)) ? String(year) : null;
  const words = ftsWords(searchTerms).filter((w) => !STOPWORDS.has(w));
  const match = words.map((w) => `"${w}"*`).join(' OR ');

  const COLS = `c.id, c.document_id, c.chunk_index, c.content,
    d.original_filename, d.category, d.institution, d.doc_type, d.doc_date, d.stored_path`;

  function filters(useInst, useYear, qp) {
    let q = '';
    if (useInst) {
      q += " AND LOWER(REPLACE(REPLACE(d.institution, '.', ''), ' ', '')) LIKE '%' || ? || '%'";
      qp.push(instNorm);
    }
    if (useYear) {
      q += " AND (strftime('%Y', d.doc_date) = ? OR c.content LIKE '%' || ? || '%')";
      qp.push(yearOk, yearOk);
    }
    return q;
  }

  function byRelevance(useInst, useYear) {
    const qp = [match];
    const q = `
      SELECT ${COLS} FROM document_chunks_fts
      JOIN document_chunks c ON c.id = document_chunks_fts.rowid
      JOIN documents d ON d.id = c.document_id
      WHERE document_chunks_fts MATCH ?${filters(useInst, useYear, qp)}
      ORDER BY bm25(document_chunks_fts) LIMIT 60`;
    return db.prepare(q).all(...qp);
  }

  function newest(useInst, useYear) {
    const qp = [];
    const q = `
      SELECT ${COLS} FROM document_chunks c
      JOIN documents d ON d.id = c.document_id
      WHERE c.chunk_index < 2${filters(useInst, useYear, qp)}
      ORDER BY d.doc_date DESC, c.chunk_index ASC LIMIT 40`;
    return db.prepare(q).all(...qp);
  }

  // From strict to loose; the first step with hits wins
  const steps = [[!!instNorm, !!yearOk], [!!instNorm, false], [false, !!yearOk], [false, false]]
    .filter(([i, y], n, all) => all.findIndex(([a, b]) => a === i && b === y) === n);

  let chunks = [];
  if (match) {
    try {
      for (const [i, y] of steps) {
        chunks = byRelevance(i, y);
        if (chunks.length) break;
      }
    } catch (e) {
      console.error('[DB] searchChunks FTS error:', e.message);
    }
  }
  // No search words or no hit: the newest documents that match institution/year
  if (chunks.length === 0) {
    for (const [i, y] of steps) {
      chunks = newest(i, y);
      if (chunks.length) break;
    }
  }

  // Group by document (order = best hit first), up to 3 chunks
  // per document, at most 8 documents
  const byDoc = new Map();
  for (const c of chunks) {
    if (!byDoc.has(c.document_id)) {
      if (byDoc.size >= 8) continue;
      byDoc.set(c.document_id, {
        docId: c.document_id,
        filename: c.original_filename,
        category: c.category,
        institution: c.institution,
        docType: c.doc_type,
        date: c.doc_date,
        storedPath: c.stored_path,
        parts: []
      });
    }
    const doc = byDoc.get(c.document_id);
    if (doc.parts.length < 3) doc.parts.push(c);
  }
  return [...byDoc.values()].map(({ parts, ...doc }) => ({
    ...doc,
    // in reading order within the document
    chunks: parts.sort((a, b) => a.chunk_index - b.chunk_index).map((p) => p.content)
  }));
}


/* ── Chats ────────────────────────────────────────────────────────────────── */
function createChat(title) {
  return db.prepare(`INSERT INTO chats (title) VALUES (?)`).run(title || i18n.t('chat.new')).lastInsertRowid;
}

function getChatList() {
  return db.prepare(`SELECT id, title, created_at, updated_at FROM chats ORDER BY updated_at DESC`).all();
}

function getChatById(id) {
  return db.prepare(`SELECT id FROM chats WHERE id = ?`).get(id) || null;
}

function getChatMessages(chatId) {
  return db.prepare(`SELECT id, role, content, doc_refs, web_refs, created_at FROM chat_messages WHERE chat_id = ? ORDER BY id ASC`).all(chatId);
}

// webRefs: JSON of what was searched and read on the internet for this answer, or null
function insertChatMessage(chatId, role, content, docRefs, webRefs) {
  const result = db.prepare(`INSERT INTO chat_messages (chat_id, role, content, doc_refs, web_refs) VALUES (?, ?, ?, ?, ?)`).run(chatId, role, content, docRefs || null, webRefs || null);
  db.prepare(`UPDATE chats SET updated_at = datetime('now') WHERE id = ?`).run(chatId);
  return result.lastInsertRowid;
}

function updateChatTitle(chatId, title) {
  db.prepare(`UPDATE chats SET title = ? WHERE id = ?`).run(title, chatId);
}

function deleteChat(chatId) {
  db.prepare(`DELETE FROM chats WHERE id = ?`).run(chatId);
}

function close() {
  if (db) {
    try { db.close(); } catch (_) {}
    db = null;
  }
}

module.exports = {
  init, close, transaction, insertDocument, findByHash, updateDocument,
  findInboxLog, logInbox, setDocumentStatus, updateDocumentPath, getReviewCount,
  findBySourceHash, deadlineExists, getDocumentsByIds,
  getDocuments, getDocumentById, searchDocuments, getCategoryTree, getCategories, deleteDocument,
  getDeadlines, insertDeadline, updateDeadline, deleteDeadline, getOpenDeadlineCount,
  insertChunks, deleteChunks, getDocumentsWithoutChunks, searchChunks,
  createChat, getChatList, getChatById, getChatMessages, insertChatMessage, updateChatTitle, deleteChat
};
