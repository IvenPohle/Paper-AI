// inboxService.js — Inbox folder: drop scans in, PaperAI processes everything.
//
// Steps per file:
//   1. wait until the scanner has finished writing (size stops changing, file not locked)
//   2. wait until the graphics card is free (can be switched off, "Process now" skips it)
//   3. read page by page (text layer or OCR by the model); pages already read are
//      cached, a new attempt resumes from there
//   4. split the stack into documents
//   5. classify each part and look for its deadlines right afterwards — nothing is saved
//      until all parts are done, so that an abort does not file anything halfway
//   6. file it, prepare it for search and chat, record the deadlines
//   7. move the original scan to "Done"
// Uncertain classifications and split points get the status "review".
// Errors: if the cause is the document (damaged, no text), it moves to "Failed".
// If the cause is the AI (not reachable, does not load), it stays in the inbox and is
// retried at growing intervals.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');

const configService = require('./configService');
const dbService = require('./dbService');
const ocrService = require('./ocrService');
const splitService = require('./splitService');
const classifyService = require('./classifyService');
const deadlineService = require('./deadlineService');
const chatService = require('./chatService');
const fileService = require('./fileService');
const llamaService = require('./llamaService');
const i18n = require('./i18n');

const DATA_DIR = path.join(__dirname, '..', 'data');
// Installations from before the English rename keep their "eingang" folder
const LEGACY_DIR = path.join(DATA_DIR, 'eingang');
const DEFAULT_DIR = fs.existsSync(LEGACY_DIR) && !fs.existsSync(path.join(DATA_DIR, 'inbox')) ? LEGACY_DIR : path.join(DATA_DIR, 'inbox');
const CACHE_DIR = path.join(DATA_DIR, 'cache', 'inbox');
const SUPPORTED = /\.(pdf|jpe?g|png)$/i;
const STABLE_MS = 4000;             // a file must have stayed unchanged for this long
const POLL_MS = 15000;              // check the folder regularly in addition to the watcher
const WAIT_MS = 30000;              // check again whether the graphics card is free
const BACKOFF_MIN = [1, 2, 5, 10];  // pauses after AI errors, the last one applies from then on
const MIN_CONFIDENCE = 0.65;
const DAY = 86400000;

const events = new EventEmitter();

// The subfolders for processed and failed scans are named in the interface language.
// A folder that already exists under another language's name keeps being used.
function subDir(key) {
  const names = [i18n.t(key), ...i18n.variants(key)];
  const existing = names.find((n) => { try { return fs.statSync(path.join(st.dir, n)).isDirectory(); } catch (_) { return false; } });
  return existing || names[0];
}
const doneDir = () => subDir('inbox.folder.done');
const failedDir = () => subDir('inbox.folder.failed');

const st = {
  dir: '',
  queue: [],          // absolute paths, waiting
  current: null,      // { path, file, step, page, pages }
  waiting: '',        // why nothing is being processed right now
  force: false,       // "Process now": skip the graphics card check
  failures: 0,        // AI errors in a row
  batch: newBatch(),
};
const seen = new Map();   // path -> { size, mtimeMs, since }
let watcher = null;
let pollTimer = null;
let scanTimer = null;
let wake = null;
let loopActive = false;

function newBatch() { return { files: 0, docs: 0, review: 0, failed: 0, dupes: 0 }; }

function settings() {
  const c = configService.getConfig();
  return {
    dir: c.inboxDir || DEFAULT_DIR,
    waitForGpu: c.inboxWaitForGpu !== false,
  };
}

function countFailed() {
  try { return fs.readdirSync(path.join(st.dir, failedDir())).filter((n) => SUPPORTED.test(n)).length; } catch (_) { return 0; }
}

function status() {
  return {
    dir: st.dir,
    queued: st.queue.length,
    current: st.current ? { file: st.current.file, step: st.current.step, page: st.current.page, pages: st.current.pages } : null,
    waiting: st.waiting,
    review: safe(() => dbService.getReviewCount(), 0),
    failed: countFailed(),
  };
}

function safe(fn, fallback) { try { return fn(); } catch (_) { return fallback; } }
function emit() { events.emit('status', status()); }

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => { wake = null; resolve(); }, ms);
    wake = () => { clearTimeout(t); wake = null; resolve(); };
  });
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/* ── Cache of pages already read ──────────────────────────────────────────────
   OCR is the expensive part. If a stack is interrupted (AI gone, app closed), the
   next attempt only reads the pages that are still missing. */

function cacheFile(hash) { return path.join(CACHE_DIR, `${hash}.json`); }

function loadPages(hash) {
  try {
    const pages = JSON.parse(fs.readFileSync(cacheFile(hash), 'utf8'));
    return Array.isArray(pages) ? pages.filter((p) => p && typeof p.text === 'string') : [];
  } catch (_) { return []; }
}

function savePages(hash, pages) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cacheFile(hash), JSON.stringify(pages), 'utf8');
  } catch (_) {}
}

function clearPages(hash) {
  try { fs.unlinkSync(cacheFile(hash)); } catch (_) {}
}

// Cached progress whose scan was never finished (file taken out of the inbox)
function pruneCache() {
  try {
    for (const name of fs.readdirSync(CACHE_DIR)) {
      const full = path.join(CACHE_DIR, name);
      if (Date.now() - fs.statSync(full).mtimeMs > 30 * DAY) fs.unlinkSync(full);
    }
  } catch (_) {}
}

/* ── Watching the folder ──────────────────────────────────────────────────── */

function start() {
  stop();
  st.dir = settings().dir;
  for (const d of [st.dir, path.join(st.dir, doneDir()), path.join(st.dir, failedDir())]) {
    fs.mkdirSync(d, { recursive: true });
  }
  try {
    watcher = fs.watch(st.dir, { persistent: false }, () => scheduleScan(1000));
    watcher.on('error', (e) => console.warn('[Inbox] Watching interrupted, checking periodically:', e.message));
  } catch (e) {
    console.warn('[Inbox] Folder cannot be watched, checking periodically:', e.message);
  }
  pollTimer = setInterval(scan, POLL_MS);
  if (pollTimer.unref) pollTimer.unref();
  console.log(`[Inbox] Watching ${st.dir}`);
  pruneCache();
  scan();
  emit();
}

function stop() {
  if (watcher) { try { watcher.close(); } catch (_) {} watcher = null; }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
}

function scheduleScan(ms) {
  if (scanTimer) return;
  scanTimer = setTimeout(() => { scanTimer = null; scan(); }, ms);
  if (scanTimer.unref) scanTimer.unref();
}

function scan() {
  let names = [];
  try { names = fs.readdirSync(st.dir); } catch (_) { return; }
  const now = Date.now();
  let added = false;

  for (const name of names) {
    if (!SUPPORTED.test(name) || name.startsWith('~') || name.startsWith('.')) continue;
    const full = path.join(st.dir, name);
    if (st.queue.includes(full) || (st.current && st.current.path === full)) continue;
    let stat;
    try { stat = fs.statSync(full); } catch (_) { continue; }
    if (!stat.isFile() || stat.size === 0) continue;

    // Only take it over once the scanner has finished writing
    const prev = seen.get(full);
    if (!prev || prev.size !== stat.size || prev.mtimeMs !== stat.mtimeMs) {
      seen.set(full, { size: stat.size, mtimeMs: stat.mtimeMs, since: now });
      continue;
    }
    if (now - prev.since < STABLE_MS) continue;
    // Is the scanning program still holding the file open? Then look again later
    try {
      fs.closeSync(fs.openSync(full, 'r+'));
    } catch (e) {
      if (e.code === 'EBUSY') { prev.since = now; continue; }
    }
    seen.delete(full);
    st.queue.push(full);
    added = true;
  }
  for (const p of seen.keys()) if (!fs.existsSync(p)) seen.delete(p);
  if (seen.size) scheduleScan(STABLE_MS + 500);
  if (added) {
    st.queue.sort();
    emit();
    run();
  }
}

// Queue a file from outside (upload from the phone): copy into the inbox, the rest
// runs as for a scan.
function addFile(srcPath, originalName) {
  const clean = String(originalName || 'Upload').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(-80);
  if (!SUPPORTED.test(clean)) throw new Error(i18n.t('inbox.onlyTypes'));
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const target = uniqueTarget(st.dir, `${i18n.t('inbox.mobilePrefix')}_${stamp}_${clean}`);
  fs.copyFileSync(srcPath, target);
  scheduleScan(500);
  return path.basename(target);
}

/* ── Processing ───────────────────────────────────────────────────────────── */

function processNow() {
  st.force = true;
  if (wake) wake();
  scan();
  run();
}

async function run() {
  if (loopActive) return;
  loopActive = true;
  try {
    while (st.queue.length) {
      const llm = llamaService.getStatus();
      if (llm.state === 'missing') {
        st.waiting = llm.error || i18n.t('inbox.noModel');
        emit();
        await sleep(WAIT_MS);
        continue;
      }
      if (settings().waitForGpu && !st.force) {
        // Unload a model that was loaded slowly (card was busy) first, otherwise
        // the whole stack would run at a crawl
        await llamaService.releaseIfSlow();
        const gpu = await llamaService.gpuCheck();
        if (!gpu.free) {
          st.waiting = gpu.reason;
          emit();
          await sleep(WAIT_MS);
          continue;
        }
      }
      st.waiting = '';

      const file = st.queue.shift();
      if (!fs.existsSync(file)) continue;
      st.current = { path: file, file: path.basename(file), step: i18n.t('inbox.step.read'), page: 0, pages: 0 };
      emit();

      try {
        const r = await processFile(file);
        st.failures = 0;
        st.batch.files++;
        st.batch.docs += r.docs;
        st.batch.review += r.review;
        if (r.dupe) st.batch.dupes++;
        events.emit('documents-changed');
      } catch (e) {
        st.current = null;
        if (e.llm) {
          // The AI is not reachable: the scan stays in the inbox and gets another turn
          st.failures++;
          const mins = BACKOFF_MIN[Math.min(st.failures, BACKOFF_MIN.length) - 1];
          console.warn(`[Inbox] ${path.basename(file)}: AI error, retrying in ${mins} min: ${e.message}`);
          st.queue.unshift(file);
          st.waiting = i18n.t('inbox.retry', { mins });
          emit();
          await sleep(mins * 60000);
          continue;
        }
        console.error(`[Inbox] ${path.basename(file)} failed:`, e.message);
        st.batch.failed++;
        moveTo(file, failedDir(), e.message);
      }
      st.current = null;
      emit();
    }

    const b = st.batch;
    if (b.files || b.failed) {
      events.emit('batch-done', { ...b });
      st.batch = newBatch();
    }
    st.force = false;
    st.waiting = '';
  } finally {
    loopActive = false;
    emit();
  }
}

function setStep(step, page = 0, pages = 0) {
  if (!st.current) return;
  Object.assign(st.current, { step, page, pages });
  emit();
}

function uniqueTarget(dir, name) {
  let target = path.join(dir, name);
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  for (let n = 2; fs.existsSync(target); n++) target = path.join(dir, `${base} (${n})${ext}`);
  return target;
}

function moveTo(file, sub, note) {
  try {
    const target = uniqueTarget(path.join(st.dir, sub), path.basename(file));
    try {
      fs.renameSync(file, target);
    } catch (e) {
      // Different drive (inbox on the NAS, target local or similar): copy and delete
      if (e.code !== 'EXDEV') throw e;
      fs.copyFileSync(file, target);
      fs.unlinkSync(file);
    }
    if (note) fs.writeFileSync(target + '.txt', `${new Date().toLocaleString(i18n.dateLocale())}\n${note}\n`, 'utf8');
    return target;
  } catch (e) {
    console.error('[Inbox] Move failed:', e.message);
    return null;
  }
}

// Deadlines that would only be noise when scanning old papers: expired for more than
// a month, or without a date from a letter that is more than a year old.
function stillRelevant(deadline, docDate) {
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  if (deadline.deadline_date) return deadline.deadline_date >= iso(Date.now() - 30 * DAY);
  return !docDate || docDate >= iso(Date.now() - 365 * DAY);
}

async function processFile(file) {
  const name = path.basename(file);
  const ext = path.extname(file).toLowerCase();
  const hash = sha256(file);

  if (dbService.findBySourceHash(hash)) {
    console.log(`[Inbox] ${name}: already filed`);
    moveTo(file, doneDir());
    clearPages(hash);
    return { docs: 0, review: 0, dupe: true };
  }

  try {
    // 1. Read page by page, reuse pages already read in an earlier attempt
    const pages = await ocrService.extractPages(file, {
      resume: loadPages(hash),
      onProgress: ({ page, pages: total }) => setStep(i18n.t('inbox.step.read'), page, total),
      onPage: (done) => savePages(hash, done),
    });
    if (!pages.some((p) => p.text.trim())) throw new Error(i18n.t('inbox.noText'));

    // 2. Split the stack
    let groups = [pages.map((_, i) => i)];
    let uncertain = [];
    if (ext === '.pdf' && pages.length > 1) {
      setStep(i18n.t('inbox.step.split'), 0, pages.length);
      ({ groups, uncertain } = await splitService.findDocuments(pages));
      console.log(`[Inbox] ${name}: ${pages.length} pages → ${groups.length} document(s)`);
    }

    // 3. Classify each part and look for its deadlines right afterwards (the same text
    //    is then still in the model's cache). Nothing is saved yet.
    const items = [];
    for (let g = 0; g < groups.length; g++) {
      setStep(i18n.t('inbox.step.classify'), g + 1, groups.length);
      const idx = groups[g];
      const text = ocrService.joinPages(idx.map((i) => pages[i]));
      const cls = await classifyService.classify(text, file, { strict: true });
      const deadlines = await deadlineService.extractDeadlines(text, {
        category: cls.category, institution: cls.institution, doc_type: cls.docType, doc_date: cls.date,
      }, { strict: true });
      const notes = [];
      if (cls.confidence < MIN_CONFIDENCE) notes.push(i18n.t('inbox.note.unsureClass', { pct: Math.round(cls.confidence * 100) }));
      const unsure = uncertain.filter((p) => idx.includes(p - 1));
      if (unsure.length) notes.push(i18n.t('inbox.note.unsureSplit', { pages: unsure.join(', ') }));
      items.push({ idx, text, cls, notes, deadlines });
    }

    // 4. Write the parts and file them
    setStep(i18n.t('inbox.step.store'), 0, 0);
    const tmpDir = path.join(os.tmpdir(), `paperai_inbox_${process.pid}_${Date.now()}`);
    const base = path.basename(file, ext);
    const parts = groups.length > 1 ? await splitService.splitPdf(file, groups, tmpDir, base) : [file];
    const docs = [];
    try {
      for (let g = 0; g < items.length; g++) {
        const { text, cls, notes } = items[g];
        const doc = await fileService.storeDocument(parts[g], cls, text);
        doc.file_hash = parts[g] === file ? hash : sha256(parts[g]);
        doc.source_hash = hash;
        doc.status = notes.length ? 'review' : 'ok';
        doc.notes = notes.join(' · ') || null;
        docs.push(doc);
      }

      // 5. Record all documents, their search chunks and deadlines in one go:
      //    either the whole scan is in the database or none of it. Otherwise a
      //    half-filed stack would count as "already there" on the next attempt.
      dbService.transaction(() => {
        docs.forEach((doc, g) => {
          const { text, cls, deadlines } = items[g];
          const id = dbService.insertDocument(doc);
          chatService.chunkDocument(id, text);
          let added = 0;
          for (const d of deadlines) {
            if (!stillRelevant(d, cls.date) || dbService.deadlineExists(id, d.title, d.deadline_date)) continue;
            dbService.insertDeadline({ ...d, document_id: id });
            added++;
          }
          if (added) console.log(`[Inbox] Doc ${id}: ${added} deadline(s) recorded`);
        });
        dbService.logInbox(hash, name, `${docs.length} document(s)`);
      });
    } catch (e) {
      // Take files already copied into the vault back out
      for (const doc of docs) {
        try { fs.unlinkSync(doc.stored_path); fileService.removeEmptyDirs(path.dirname(doc.stored_path)); } catch (_) {}
      }
      throw e;
    } finally {
      if (parts[0] !== file) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} }
    }

    // 6. Take the original out of the inbox
    moveTo(file, doneDir());
    clearPages(hash);
    return { docs: docs.length, review: docs.filter((d) => d.status === 'review').length };
  } catch (e) {
    // If the cause is the document, the cached progress is of no use any more
    if (!e.llm) clearPages(hash);
    throw e;
  }
}

// Folder with the scans that could not be processed
function failedPath() {
  return path.join(st.dir, failedDir());
}

module.exports = { start, stop, status, processNow, addFile, failedPath, events, DEFAULT_DIR };
