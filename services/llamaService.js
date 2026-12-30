// llamaService.js — local language model via llama.cpp (llama-server.exe).
//
// Everything lives in the project: the server in llm/bin, the models (GGUF) in llm/models.
// No Ollama, no background service: the server is started the first time it is
// needed and stopped again after an idle period, so that the graphics card (GPU)
// is free for other programs.
//
// One model for everything: with its projector (mmproj), Qwen3.8-27B reads images
// and PDF scans, classifies, finds deadlines and answers the chat. That way
// the server never has to switch models between OCR and classification.
//
// Public API:
//   chat(messages, opts)          -> string
//   chatJson(messages, schema, o) -> object   (output forced onto the schema by a grammar)
//   readImage(imagePath, system, prompt, opts) -> string
//   getStatus() / listModels() / stopServer() / stopServerSync() / events ('state')

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFile, execFileSync } = require('child_process');
const EventEmitter = require('events');
const configService = require('./configService');
const i18n = require('./i18n');

const LLM_DIR = path.join(__dirname, '..', 'llm');
const BIN = path.join(LLM_DIR, 'bin', 'llama-server.exe');
const MODELS_DIR = path.join(LLM_DIR, 'models');
const PID_FILE = path.join(LLM_DIR, 'server.pid');
const HOST = '127.0.0.1';

const DEFAULTS = {
  llmModel: '',          // GGUF file in llm/models; empty = automatic (Qwen3.8 preferred)
  llmMmproj: 'auto',     // 'auto' | 'off' | file name of the projector
  llmCtxSize: 32768,
  llmIdleMinutes: 10,    // 0 = never unload
  llmPort: 8091,         // not 8080, other local llama servers like to use that
};

const LOAD_TIMEOUT_MS = 10 * 60 * 1000;   // loading 17 GB from disk
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
const SLOW_TPS = 10;   // below this, part of the model sits on the CPU (entirely on the card: around 40)

const events = new EventEmitter();

const state = {
  phase: 'idle',      // idle | loading | ready | error
  child: null,
  key: '',            // model|projector|context of the running server
  model: '',
  mmproj: '',
  ctxSize: 0,
  port: 0,
  speed: null,        // last measured tokens/s while writing
  error: '',
  lines: [],          // last log lines for error messages
};
let inflight = 0;
let idleTimer = null;
let queue = Promise.resolve();

function settings() {
  const c = configService.getConfig();
  const pick = (k) => (c[k] === undefined || c[k] === null || c[k] === '') ? DEFAULTS[k] : c[k];
  const idle = Number(pick('llmIdleMinutes'));
  return {
    llmModel: pick('llmModel'),
    llmMmproj: pick('llmMmproj'),
    llmCtxSize: parseInt(pick('llmCtxSize'), 10) || DEFAULTS.llmCtxSize,
    llmIdleMinutes: Number.isFinite(idle) ? idle : DEFAULTS.llmIdleMinutes,
    llmPort: parseInt(pick('llmPort'), 10) || DEFAULTS.llmPort,
  };
}

/* ── Reading the GGUF header ──────────────────────────────────────────────────
   Only the few keys that are needed to match model ↔ projector.
   The projector states clip.vision.projection_dim, the model
   <arch>.embedding_length; if the two match, the projector belongs to it. */

const metaCache = new Map();

function readGgufMeta(file) {
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return null; }
  const cacheKey = `${file}|${stat.size}|${stat.mtimeMs}`;
  if (metaCache.has(cacheKey)) return metaCache.get(cacheKey);

  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(Math.min(stat.size, 8 * 1024 * 1024));
  try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }

  const kv = {};
  let off = 0;
  const need = (n) => { if (off + n > buf.length) throw new RangeError('end of buffer'); };
  const u32 = () => { need(4); const v = buf.readUInt32LE(off); off += 4; return v; };
  const u64 = () => { need(8); const v = Number(buf.readBigUInt64LE(off)); off += 8; return v; };
  const str = () => { const n = u64(); need(n); const s = buf.toString('utf8', off, off + n); off += n; return s; };
  const FIXED = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
  const value = (type) => {
    switch (type) {
      case 0: need(1); return buf.readUInt8(off++);
      case 1: need(1); return buf.readInt8(off++);
      case 2: need(2); off += 2; return buf.readUInt16LE(off - 2);
      case 3: need(2); off += 2; return buf.readInt16LE(off - 2);
      case 4: return u32();
      case 5: need(4); off += 4; return buf.readInt32LE(off - 4);
      case 6: need(4); off += 4; return buf.readFloatLE(off - 4);
      case 7: need(1); return buf.readUInt8(off++) !== 0;
      case 8: return str();
      case 9: {
        const t = u32(); const n = u64();
        if (FIXED[t]) { need(n * FIXED[t]); off += n * FIXED[t]; }
        else for (let i = 0; i < n; i++) value(t);
        return null; // arrays (tokenizer) are not needed
      }
      case 10: return u64();
      case 11: need(8); off += 8; return Number(buf.readBigInt64LE(off - 8));
      case 12: need(8); off += 8; return buf.readDoubleLE(off - 8);
      default: throw new Error(`Unknown GGUF type ${type}`);
    }
  };

  let meta = null;
  try {
    if (buf.toString('ascii', 0, 4) !== 'GGUF') throw new Error('Not a GGUF file');
    off = 4; u32(); u64(); // version, tensor count
    const count = u64();
    for (let i = 0; i < count; i++) {
      const key = str();
      kv[key] = value(u32());
      if (key.startsWith('tokenizer.')) break; // everything needed comes before that
    }
  } catch (e) {
    if (!(e instanceof RangeError) && Object.keys(kv).length === 0) {
      metaCache.set(cacheKey, null);
      return null;
    }
  }
  const arch = kv['general.architecture'] || '';
  const isProjector = arch === 'clip';
  meta = {
    name: kv['general.name'] || '',
    arch,
    isProjector,
    projectionDim: isProjector ? (kv['clip.vision.projection_dim'] || null) : null,
    embeddingLength: !isProjector ? (kv[`${arch}.embedding_length`] || null) : null,
  };
  metaCache.set(cacheKey, meta);
  return meta;
}

/* ── Models in the project folder ─────────────────────────────────────────── */

function listModels() {
  let files = [];
  try { files = fs.readdirSync(MODELS_DIR).filter((f) => f.toLowerCase().endsWith('.gguf')); } catch (_) {}
  const models = [];
  const projectors = [];
  for (const file of files) {
    const full = path.join(MODELS_DIR, file);
    const meta = readGgufMeta(full) || {};
    const sizeGB = Math.round((fs.statSync(full).size / 1e9) * 10) / 10;
    const entry = { file, name: meta.name || file.replace(/\.gguf$/i, ''), sizeGB };
    if (meta.isProjector || /mmproj/i.test(file)) projectors.push({ ...entry, projectionDim: meta.projectionDim });
    else models.push({ ...entry, embeddingLength: meta.embeddingLength });
  }
  models.sort((a, b) => a.file.localeCompare(b.file));
  projectors.sort((a, b) => a.file.localeCompare(b.file));
  return { models, projectors, binary: fs.existsSync(BIN), dir: MODELS_DIR };
}

function pickModel(cfg, models) {
  if (cfg.llmModel && models.some((m) => m.file === cfg.llmModel)) return cfg.llmModel;
  const qwen = models.find((m) => /qwen3\.8/i.test(m.file));
  if (qwen) return qwen.file;
  return models.length ? [...models].sort((a, b) => b.sizeGB - a.sizeGB)[0].file : '';
}

function pickProjector(cfg, model, models, projectors) {
  const setting = String(cfg.llmMmproj || 'auto');
  if (setting === 'off') return '';
  if (setting !== 'auto') return projectors.some((p) => p.file === setting) ? setting : '';
  const m = models.find((x) => x.file === model);
  if (!m) return '';
  const fitting = projectors.filter((p) => p.projectionDim && p.projectionDim === m.embeddingLength);
  if (fitting.length > 1) {
    const sameName = fitting.find((p) => p.name && p.name === m.name);
    if (sameName) return sameName.file;
  }
  if (fitting.length) return fitting[0].file;
  // Without readable header data: a single projector in the folder counts as matching.
  return (projectors.length === 1 && !projectors[0].projectionDim) ? projectors[0].file : '';
}

function resolveSelection() {
  const cfg = settings();
  const { models, projectors, binary } = listModels();
  const model = pickModel(cfg, models);
  const mmproj = model ? pickProjector(cfg, model, models, projectors) : '';
  const info = models.find((m) => m.file === model);
  return {
    binary, model, mmproj, name: info ? info.name : '',
    ctxSize: cfg.llmCtxSize, port: cfg.llmPort, idleMinutes: cfg.llmIdleMinutes,
    key: `${model}|${mmproj}|${cfg.llmCtxSize}|${cfg.llmPort}`,
  };
}

/* ── Status ───────────────────────────────────────────────────────────────── */

function getStatus() {
  const sel = resolveSelection();
  let phase = state.phase;
  if (!sel.binary || !sel.model) phase = 'missing';
  return {
    state: phase,
    model: sel.model,
    name: sel.name,
    vision: !!sel.mmproj,
    mmproj: sel.mmproj,
    ctxSize: sel.ctxSize,
    speed: state.phase === 'ready' ? state.speed : null,
    slow: isSlow(),
    error: phase === 'missing'
      ? i18n.t(!sel.binary ? 'llm.missingBinary' : 'llm.missingModel')
      : state.error,
  };
}

function setPhase(phase, error = '') {
  state.phase = phase;
  state.error = error;
  events.emit('state', getStatus());
}

/* ── Server lifecycle ─────────────────────────────────────────────────────── */

// All start/stop operations one after another, so that two simultaneous requests
// do not restart the server on each other.
function serialize(fn) {
  const p = queue.then(fn, fn);
  queue = p.catch(() => {});
  return p;
}

// A llama-server from a crashed run would keep holding the graphics memory (VRAM).
function killOrphan() {
  let pid = 0;
  try { pid = parseInt(fs.readFileSync(PID_FILE, 'utf8'), 10); } catch (_) { return; }
  if (pid && (!state.child || state.child.pid !== pid)) {
    try {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      if (/llama-server\.exe/i.test(out)) {
        execFileSync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true, stdio: 'ignore' });
        console.log(`[LLM] Orphaned llama-server (PID ${pid}) terminated`);
      }
    } catch (_) {}
  }
  try { fs.unlinkSync(PID_FILE); } catch (_) {}
}

function httpJson(method, port, pathname, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: HOST, port, path: pathname, method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch (_) {}
        resolve({ status: res.statusCode, json, raw });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(i18n.t('llm.timeoutAfter', { secs: Math.round(timeoutMs / 1000) }))));
    if (data) req.write(data);
    req.end();
  });
}

function lastErrorLine() {
  const bad = state.lines.filter((l) => /error|failed|unable|cannot|out of memory/i.test(l));
  return (bad.length ? bad[bad.length - 1] : state.lines[state.lines.length - 1] || '').trim().slice(0, 300);
}

async function startServer(sel) {
  killOrphan();
  const env = { ...process.env };
  // Vulkan on Windows: without this variable the card works from host-visible
  // memory and reads prompts many times slower.
  if (env.GGML_VK_DISABLE_HOST_VISIBLE_VIDMEM === undefined) env.GGML_VK_DISABLE_HOST_VISIBLE_VIDMEM = '1';

  const args = [
    '-m', path.join(MODELS_DIR, sel.model),
    '--host', HOST,
    '--port', String(sel.port),
    '-c', String(sel.ctxSize),
    '-np', '1',
    '-fa', 'on',
    '-ctk', 'q8_0', '-ctv', 'q8_0',
    '--jinja',
    '--reasoning-format', 'deepseek',
    '--no-ui',
    '-a', 'paperai',
    // Keep the prompt cache in main memory small (default 8 GB): the RAM is
    // shared with other programs.
    '--cache-ram', '1024',
  ];
  if (sel.mmproj) args.push('--mmproj', path.join(MODELS_DIR, sel.mmproj));

  console.log(`[LLM] Starting llama-server: ${sel.model}${sel.mmproj ? ' + ' + sel.mmproj : ''} | context ${sel.ctxSize} | port ${sel.port}`);
  state.lines = [];
  state.speed = null;
  state.key = sel.key;
  state.model = sel.model;
  state.mmproj = sel.mmproj;
  state.ctxSize = sel.ctxSize;
  state.port = sel.port;
  setPhase('loading');

  const child = spawn(BIN, args, { cwd: path.dirname(BIN), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  state.child = child;
  try { fs.writeFileSync(PID_FILE, String(child.pid)); } catch (_) {}

  const onData = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line.trim()) continue;
      state.lines.push(line);
      if (state.lines.length > 60) state.lines.shift();
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);

  let exited = false;
  child.on('exit', (code) => {
    exited = true;
    if (state.child === child) {
      state.child = null;
      state.key = '';
      try { fs.unlinkSync(PID_FILE); } catch (_) {}
      if (state.phase === 'ready') setPhase('idle');
      console.log(`[LLM] llama-server exited (code ${code})`);
    }
  });

  const started = Date.now();
  while (Date.now() - started < LOAD_TIMEOUT_MS) {
    if (exited) {
      const why = lastErrorLine() || i18n.t('llm.exitedOnLoad');
      setPhase('error', why);
      throw new Error(i18n.t('llm.loadFailed', { why }));
    }
    try {
      const res = await httpJson('GET', sel.port, '/health', null, 3000);
      if (res.status === 200) {
        const secs = Math.round((Date.now() - started) / 1000);
        console.log(`[LLM] Ready after ${secs} s`);
        setPhase('ready');
        return;
      }
    } catch (_) { /* server is not listening yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  try { child.kill(); } catch (_) {}
  setPhase('error', i18n.t('llm.loadTooLong'));
  throw new Error(i18n.t('llm.loadFailed', { why: i18n.t('llm.timeout') }));
}

function stopChild() {
  const child = state.child;
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => resolve();
    child.once('exit', done);
    try { child.kill(); } catch (_) { done(); }
    setTimeout(done, 5000);
  });
}

function ensureServer() {
  return serialize(async () => {
    const sel = resolveSelection();
    if (!sel.binary) throw new Error(i18n.t('llm.noBinary'));
    if (!sel.model) throw new Error(i18n.t('llm.noModel'));
    if (state.child && state.key === sel.key && state.phase === 'ready') return sel;
    if (state.child) await stopChild();
    await startServer(sel);
    return sel;
  });
}

function stopServer() {
  clearIdle();
  return serialize(async () => {
    if (!state.child) return;
    console.log('[LLM] Unloading model');
    await stopChild();
    setPhase('idle');
  });
}

// For before-quit: synchronous, without waiting for the queue.
function stopServerSync() {
  clearIdle();
  if (state.child) { try { state.child.kill(); } catch (_) {} }
  try { fs.unlinkSync(PID_FILE); } catch (_) {}
}

function clearIdle() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
}

function scheduleIdle() {
  clearIdle();
  const minutes = settings().llmIdleMinutes;
  if (!minutes || minutes <= 0 || inflight > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (inflight === 0 && state.child) stopServer().catch(() => {});
  }, minutes * 60 * 1000);
  if (idleTimer.unref) idleTimer.unref();
}

/* ── Graphics card free? ──────────────────────────────────────────────────────
   For work that can wait (inbox folder): only start once the model fits
   entirely on the card and no other program is keeping it busy right now.
   If our own server is already loaded, it already holds its memory. */

function gpuQuery() {
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=memory.total,memory.used,utilization.gpu', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
      (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

async function gpuCheck() {
  if (state.child && state.phase === 'ready' && !isSlow()) return { free: true, reason: 'loaded' };
  const out = await gpuQuery();
  if (out === null) return { free: true, reason: 'no NVIDIA card detected' };
  const [total, used, util] = out.split('\n')[0].split(',').map((v) => parseInt(v, 10));
  if (!Number.isFinite(total)) return { free: true, reason: 'unknown' };

  const sel = resolveSelection();
  let needMiB = 2600; // context and compute buffers
  for (const f of [sel.model, sel.mmproj]) {
    if (!f) continue;
    try { needMiB += fs.statSync(path.join(MODELS_DIR, f)).size / (1024 * 1024); } catch (_) {}
  }
  const freeMiB = total - used;
  if (util >= 40) return { free: false, reason: i18n.t('gpu.busy', { util }) };
  if (freeMiB < needMiB) return { free: false, reason: i18n.t('gpu.memory', { free: Math.round(freeMiB / 1024), need: Math.round(needMiB / 1024) }) };
  return { free: true, reason: 'free' };
}

// If the model was loaded while the graphics card was occupied, part of it sits on
// the CPU and stays there until the server restarts. It shows in the writing speed.
function isSlow() {
  return !!(state.child && state.phase === 'ready' && state.speed !== null && state.speed < SLOW_TPS);
}

// For work that can wait: unload a model that was loaded slow, so that it
// goes entirely onto the card once the graphics card is free.
async function releaseIfSlow() {
  if (!isSlow() || inflight > 0) return false;
  console.log(`[LLM] Model runs at only ${state.speed} tokens/s (partly CPU) — unloading it, to be reloaded once the graphics card is free`);
  await stopServer();
  return true;
}

/* ── Requests ─────────────────────────────────────────────────────────────── */

function requestBody(messages, opts) {
  const body = {
    model: 'paperai',
    messages,
    stream: false,
    temperature: opts.temperature ?? 0.2,
    top_p: opts.topP ?? 0.8,
    top_k: opts.topK ?? 20,
    max_tokens: opts.maxTokens ?? 2048,
    // Qwen3.8 thinks before every answer by default. For transcribing, classifying
    // and chat answers from documents that only costs time.
    chat_template_kwargs: { enable_thinking: opts.think === true },
  };
  if (opts.schema) {
    body.response_format = { type: 'json_schema', json_schema: { name: 'out', schema: opts.schema, strict: true } };
  }
  return body;
}

function serverError(status, json, raw) {
  const msg = json?.error?.message || String(raw || '').slice(0, 300) || `HTTP ${status}`;
  const err = new Error(`llama-server: ${msg}`);
  // 4xx: the server rejects exactly this request (e.g. too long for the context).
  // A new attempt with the same document is pointless then.
  if (status >= 400 && status < 500) err.badRequest = true;
  return err;
}

function logRequest(label, t0, promptTokens, completionTokens, tps, finishReason) {
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`[LLM] ${label || 'request'}: ${promptTokens ?? '?'} → ${completionTokens ?? '?'} tokens in ${secs} s${tps ? ` (${tps.toFixed(1)} tokens/s)` : ''}${finishReason === 'length' ? ' (truncated)' : ''}`);
  // If other programs occupy the graphics card, llama.cpp (--fit) puts part of the
  // model on the CPU. The measured writing speed shows that reliably.
  if (tps && (completionTokens || 0) >= 16) {
    state.speed = Math.round(tps * 10) / 10;
    events.emit('state', getStatus());
  }
}

// Wrapper for every request: counts running requests (idle timer) and marks
// errors where a later attempt is worthwhile (server gone, loading failed,
// timeout) with e.llm.
async function withServer(fn) {
  inflight++;
  clearIdle();
  try {
    return await fn(await ensureServer());
  } catch (e) {
    if (!e.badRequest) e.llm = true;
    throw e;
  } finally {
    inflight--;
    scheduleIdle();
  }
}

function complete(messages, opts = {}) {
  return withServer(async (sel) => {
    const t0 = Date.now();
    const res = await httpJson('POST', sel.port, '/v1/chat/completions', requestBody(messages, opts), opts.timeoutMs || REQUEST_TIMEOUT_MS);
    if (res.status !== 200) throw serverError(res.status, res.json, res.raw);
    const choice = res.json?.choices?.[0] || {};
    const usage = res.json?.usage || {};
    logRequest(opts.label, t0, usage.prompt_tokens, usage.completion_tokens, res.json?.timings?.predicted_per_second, choice.finish_reason);
    return { content: String(choice.message?.content || '').trim(), finishReason: choice.finish_reason };
  });
}

async function chat(messages, opts = {}) {
  return (await complete(messages, opts)).content;
}

// Answer chunk by chunk: onDelta receives each new chunk of text as soon as the
// model writes it. The return value is the whole text.
function httpStream(port, pathname, body, timeoutMs, onEvent) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host: HOST, port, path: pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      res.setEncoding('utf8');
      let buf = '';
      if (res.statusCode !== 200) {
        res.on('data', (c) => { buf += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(buf); } catch (_) {}
          reject(serverError(res.statusCode, json, buf));
        });
        return;
      }
      res.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let ev = null;
          try { ev = JSON.parse(payload); } catch (_) { continue; }
          onEvent(ev);
        }
      });
      res.on('end', resolve);
      res.on('error', reject);
    });
    req.on('error', reject);
    // For a stream, what counts is the silence between two chunks, not the total duration
    req.setTimeout(timeoutMs, () => req.destroy(new Error(i18n.t('llm.timeoutAfter', { secs: Math.round(timeoutMs / 1000) }))));
    req.write(data);
    req.end();
  });
}

async function chatStream(messages, opts = {}, onDelta = () => {}) {
  const streamed = await withServer(async (sel) => {
    const t0 = Date.now();
    let text = '';
    let finish = null;
    let timings = null;
    let failure = null;
    await httpStream(sel.port, '/v1/chat/completions', { ...requestBody(messages, opts), stream: true },
      opts.timeoutMs || REQUEST_TIMEOUT_MS, (ev) => {
        if (ev.error) { failure = serverError(500, ev, ''); return; }
        const choice = ev.choices && ev.choices[0];
        const piece = choice && choice.delta && choice.delta.content;
        if (piece) { text += piece; try { onDelta(piece); } catch (_) {} }
        if (choice && choice.finish_reason) finish = choice.finish_reason;
        if (ev.timings) timings = ev.timings;
      });
    if (failure) throw failure;
    logRequest(opts.label, t0, timings?.prompt_n, timings?.predicted_n, timings?.predicted_per_second, finish);
    return text.trim();
  });
  if (streamed) return streamed;
  // Nothing arrived (unexpected stream format): ask once without a stream
  console.warn('[LLM] Stream returned no text, asking again without a stream');
  const full = await chat(messages, opts);
  if (full) { try { onDelta(full); } catch (_) {} }
  return full;
}


function parseJsonLoose(text) {
  const cleaned = String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?/gi, '')
    .trim();
  try { return JSON.parse(cleaned); } catch (_) {}
  const starts = [cleaned.indexOf('{'), cleaned.indexOf('[')].filter((i) => i >= 0);
  if (!starts.length) return null;
  const start = Math.min(...starts);
  const end = Math.max(cleaned.lastIndexOf('}'), cleaned.lastIndexOf(']'));
  try { return JSON.parse(cleaned.slice(start, end + 1)); } catch (_) { return null; }
}

async function chatJson(messages, schema, opts = {}) {
  const text = await chat(messages, { temperature: 0.1, ...opts, schema });
  const json = parseJsonLoose(text);
  if (json === null) throw new Error(`No valid JSON answer: ${text.slice(0, 200)}`);
  return json;
}

async function readImage(imagePath, systemPrompt, userPrompt, opts = {}) {
  const sel = resolveSelection();
  if (!sel.mmproj) throw new Error(i18n.t('llm.noVision'));
  const ext = path.extname(imagePath).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
  const dataUrl = `data:${mime};base64,${fs.readFileSync(imagePath).toString('base64')}`;
  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({
    role: 'user',
    content: [
      { type: 'image_url', image_url: { url: dataUrl } },
      { type: 'text', text: userPrompt },
    ],
  });
  const { content, finishReason } = await complete(messages, { temperature: 0.1, maxTokens: 4096, label: 'OCR', ...opts });
  if (finishReason === 'length') console.warn('[LLM] OCR output truncated at the token limit');
  return content;
}

process.on('exit', () => { if (state.child) { try { state.child.kill(); } catch (_) {} } });

module.exports = {
  chat, chatStream, chatJson, readImage,
  getStatus, listModels, stopServer, stopServerSync, gpuCheck, isSlow, releaseIfSlow,
  events, DEFAULTS, MODELS_DIR,
  _internal: { httpStream },   // for tests
};
