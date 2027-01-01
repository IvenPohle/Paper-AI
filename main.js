const { app, BrowserWindow, ipcMain, dialog, shell, Notification, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const i18n = require('./services/i18n');

function hashFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

let dbService, fileService, configService, llamaService, ocrService, classifyService, deadlineService, chatService, inboxService, webService;
let webServer = null;

// Only one PaperAI at a time: two instances would process the same inbox twice
// and fight over the database and the AI server.
const isPrimary = app.requestSingleInstanceLock();
if (!isPrimary) {
  app.quit();
} else {
  app.on('second-instance', (event, argv) => {
    // "electron . --quit" quits the running PaperAI (even if it is only running in the background)
    if (argv.includes('--quit')) return quitApp();
    // Autostart although PaperAI is already running: do not bring anything to the front
    if (argv.includes('--hidden')) return;
    showWindow();
  });
}

/* ── Autostart with Windows ───────────────────────────────────────────────────
   Entry "PaperAI" among the startup programs of the signed-in user.
   It is started with --hidden: the window stays closed, only the icon in the
   notification area appears (if background mode is off, it opens normally). */
const AUTOSTART_NAME = 'PaperAI';

function autostartCommand() {
  // Unpackaged, the program is electron.exe and the project folder is its first argument
  const args = app.isPackaged ? ['--hidden'] : [path.resolve(__dirname), '--hidden'];
  return { path: process.execPath, args };
}

function getAutostart() {
  try {
    const s = app.getLoginItemSettings(autostartCommand());
    if (s.executableWillLaunchAtLogin || s.openAtLogin) return true;
    return (s.launchItems || []).some((i) => i.name === AUTOSTART_NAME && i.enabled);
  } catch (_) {
    return false;
  }
}

function setAutostart(on) {
  app.setLoginItemSettings({ openAtLogin: !!on, enabled: true, name: AUTOSTART_NAME, ...autostartCommand() });
  console.log(`[Autostart] ${on ? 'registered' : 'removed'}`);
}

/* ── Background mode ──────────────────────────────────────────────────────────
   Closing only hides the window: PaperAI stays as an icon in the notification area
   next to the clock and keeps processing the inbox. Quitting is done through the
   icon's menu. Can be switched off in the settings (runInBackground). */
let mainWindow = null;
let tray = null;
let quitting = false;

function showWindow() {
  const w = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : BrowserWindow.getAllWindows()[0];
  if (!w) { createWindow(); return; }
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
}

function quitApp() {
  quitting = true;
  app.quit();
}

function inboxLine(s) {
  if (s.current) {
    const c = s.current;
    return `${c.file} · ${c.step}${c.pages ? ` ${c.page}/${c.pages}` : ''}${s.queued ? ` · ${i18n.t('inbox.more', { n: s.queued })}` : ''}`;
  }
  if (s.queued) return `${i18n.t('inbox.queued', { n: s.queued })}${s.waiting ? ' · ' + s.waiting : ''}`;
  return i18n.t('tray.inboxEmpty');
}

function trayImage() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
  try {
    img.addRepresentation({ scaleFactor: 2, buffer: fs.readFileSync(path.join(__dirname, 'assets', 'tray-2x.png')) });
  } catch (_) {}
  return img;
}

// Create the icon, remove it, or bring its text up to date with the state of the inbox
function updateTray() {
  const wanted = configService.getConfig().runInBackground !== false;
  if (!wanted) {
    if (tray) { tray.destroy(); tray = null; }
    return;
  }
  if (!tray) {
    try {
      const img = trayImage();
      if (img.isEmpty()) throw new Error('assets/tray.png is missing');
      tray = new Tray(img);
      tray.on('click', showWindow);
      console.log('[Background] Icon created in the notification area');
    } catch (e) {
      // Without the icon there would be no way to get back to a hidden window:
      // in that case closing quits the app, as it used to
      console.warn('[Background] Icon not available, closing quits PaperAI:', e.message);
      tray = null;
      return;
    }
  }
  const s = inboxService.status();
  const line = inboxLine(s);
  tray.setToolTip(`PaperAI · ${line}`.slice(0, 120));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: i18n.t('tray.open'), click: showWindow },
    { type: 'separator' },
    { label: line.slice(0, 80), enabled: false },
    { label: i18n.t('inbox.processNow'), visible: !!(s.queued && s.waiting && !s.current), click: () => inboxService.processNow() },
    { label: i18n.t('tray.openInbox'), click: () => shell.openPath(s.dir) },
    { type: 'separator' },
    { label: i18n.t('tray.quit'), click: quitApp },
  ]));
}

function sendAll(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

// To exactly the window that asked — it may have been closed in the meantime
function sendTo(sender, channel, payload) {
  try { if (sender && !sender.isDestroyed()) sender.send(channel, payload); } catch (_) {}
}

function createWindow({ hidden = false } = {}) {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    show: !hidden,
    frame: false,
    backgroundColor: '#0f1117',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWindow = win;

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  win.on('maximize', () => win.webContents.send('window-state', 'maximized'));
  win.on('unmaximize', () => win.webContents.send('window-state', 'normal'));

  // Closing only hides the window as long as the icon in the notification area exists
  win.on('close', (e) => {
    if (quitting || !tray) return;
    e.preventDefault();
    win.hide();
    // Say once where PaperAI has gone
    if (!configService.getConfig().backgroundHintShown && Notification.isSupported()) {
      configService.saveConfig({ backgroundHintShown: true });
      const n = new Notification({ title: 'PaperAI', body: i18n.t('notify.background') });
      n.on('click', showWindow);
      n.show();
    }
  });
  win.on('closed', () => { if (mainWindow === win) mainWindow = null; });
}

app.whenReady().then(async () => {
  if (!isPrimary) return;
  // "--quit" without a running PaperAI: nothing to quit, so do not start either
  if (process.argv.includes('--quit')) { app.quit(); return; }
  // Without an AppUserModelId, Windows does not show notifications
  if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? 'de.paperai' : process.execPath);

  dbService      = require('./services/dbService');
  fileService    = require('./services/fileService');
  configService  = require('./services/configService');
  llamaService   = require('./services/llamaService');
  ocrService     = require('./services/ocrService');
  classifyService  = require('./services/classifyService');
  deadlineService  = require('./services/deadlineService');
  chatService      = require('./services/chatService');
  inboxService     = require('./services/inboxService');
  webService       = require('./services/webService');

  configService.migrate();
  // Interface language: the setting, or the language of the system
  i18n.init(configService.getConfig().language, app.getLocale());
  dbService.init();

  // Report the state of the local model (loading, active, unloaded) to all windows
  llamaService.events.on('state', (status) => sendAll('llm-state', status));

  // Inbox folder: drop scans in, PaperAI processes them on its own
  inboxService.events.on('status', (status) => {
    sendAll('inbox-status', status);
    if (tray) updateTray();
  });
  inboxService.events.on('documents-changed', () => sendAll('documents-changed'));
  inboxService.events.on('batch-done', (b) => {
    const parts = [];
    if (b.docs) parts.push(i18n.tn('notify.filed', b.docs));
    if (b.review) parts.push(i18n.t('notify.review', { n: b.review }));
    if (b.dupes) parts.push(i18n.t('notify.dupes', { n: b.dupes }));
    if (b.failed) parts.push(i18n.tn('notify.failed', b.failed));
    if (parts.length && Notification.isSupported()) {
      const n = new Notification({ title: 'PaperAI', body: parts.join(' · ') });
      n.on('click', showWindow);
      n.show();
    }
  });
  try { inboxService.start(); } catch (e) { console.error('[Inbox] Start failed:', e.message); }
  updateTray();

  chatService.ensureChunks().catch(e => console.error('[Chat] Migration error:', e.message));

  // Start the web server automatically
  const wsPort = configService.getConfig().webServerPort || 3000;
  startWebServer(wsPort)
    .then(() => console.log(`[WebServer] Auto-start on port ${wsPort}`))
    .catch(e => console.warn('[WebServer] Auto-start failed:', e.message));

  // On autostart the window stays closed — but only if the icon in the notification
  // area exists, through which it can be opened
  createWindow({ hidden: process.argv.includes('--hidden') && !!tray });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ── Window controls ───────────────────────────────────────────────────────────
// Always the window the click came from — not "the focused window", which does not
// exist at the wrong moment
ipcMain.on('window-minimize', (event) => BrowserWindow.fromWebContents(event.sender)?.minimize());
ipcMain.on('window-maximize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  win.isMaximized() ? win.unmaximize() : win.maximize();
});
ipcMain.on('window-close', (event) => BrowserWindow.fromWebContents(event.sender)?.close());

// Interface texts for the window (asked for once, while the page loads)
ipcMain.on('i18n-get', (event) => {
  event.returnValue = { lang: i18n.getLanguage(), locale: i18n.dateLocale(), strings: i18n.strings() };
});

// ── Import ────────────────────────────────────────────────────────────────────
ipcMain.handle('import-files', async (event, filePaths) => {
  const results = [];
  for (const filePath of filePaths) {
    try {
      // Duplicate check via SHA-256 (before OCR, so very fast)
      const hash = hashFile(filePath);
      const existing = dbService.findByHash(hash);
      if (existing) {
        console.log(`[Import] Duplicate skipped: ${path.basename(filePath)} (already stored as "${existing.original_filename}")`);
        results.push({ success: false, duplicate: true, filePath, existingId: existing.id });
        event.sender.send('import-progress', { file: path.basename(filePath), status: 'duplicate' });
        continue;
      }

      event.sender.send('import-progress', { file: path.basename(filePath), status: 'ocr' });
      const rawText = await ocrService.extract(filePath, ({ page, pages }) => {
        if (pages > 1) sendTo(event.sender, 'import-progress', { file: path.basename(filePath), status: 'ocr', page, pages });
      });

      event.sender.send('import-progress', { file: path.basename(filePath), status: 'classify' });
      const classification = await classifyService.classify(rawText, filePath);

      if (classification.confidence >= 0.65) {
        const stored = await fileService.storeDocument(filePath, classification, rawText);
        stored.file_hash = hash;
        const docId = dbService.insertDocument(stored);
        chatService.chunkDocument(docId, rawText);
        results.push({ success: true, ...stored });
        event.sender.send('import-progress', { file: path.basename(filePath), status: 'done' });
      } else {
        results.push({ success: false, needsManual: true, filePath, rawText, classification, fileHash: hash });
        event.sender.send('import-progress', { file: path.basename(filePath), status: 'manual' });
      }
    } catch (err) {
      console.error('Import error:', err);
      results.push({ success: false, error: err.message, filePath });
      event.sender.send('import-progress', { file: path.basename(filePath), status: 'error', error: err.message });
    }
  }
  return results;
});

// ── Manual assignment ─────────────────────────────────────────────────────────
ipcMain.handle('manual-assign', async (event, { filePath, rawText, assignment, fileHash }) => {
  const stored = await fileService.storeDocument(filePath, assignment, rawText);
  stored.file_hash = fileHash || null;
  const docId = dbService.insertDocument(stored);
  chatService.chunkDocument(docId, rawText);
  return stored;
});

// ── Documents ─────────────────────────────────────────────────────────────────
ipcMain.handle('get-documents', async (event, filters) => dbService.getDocuments(filters));
ipcMain.handle('get-documents-by-ids', async (event, ids) => dbService.getDocumentsByIds(ids));
ipcMain.handle('get-tree', async () => dbService.getCategoryTree());
ipcMain.handle('search-documents', async (event, query) => dbService.searchDocuments(query));
ipcMain.handle('open-document', async (event, storedPath) => shell.openPath(storedPath));
ipcMain.handle('open-external', async (event, url) => {
  // Web addresses only: nothing that Windows would launch as a program or file
  if (/^https?:\/\//i.test(String(url || ''))) return shell.openExternal(url);
});
ipcMain.handle('open-file-dialog', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: i18n.t('dialog.documents'), extensions: ['pdf', 'jpg', 'jpeg', 'png'] }]
  });
  return result.filePaths;
});

ipcMain.handle('open-folder-dialog', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory']
  });
  if (result.canceled || !result.filePaths.length) return [];

  const folderPath = result.filePaths[0];
  const supported = /\.(pdf|jpg|jpeg|png)$/i;

  // Collect all supported files in the folder (not recursive)
  const files = fs.readdirSync(folderPath)
    .filter(f => supported.test(f))
    .map(f => path.join(folderPath, f))
    .sort();

  console.log(`[Batch] Folder: ${folderPath} | ${files.length} files found`);
  return files;
});

// ── Delete ───────────────────────────────────────────────────────────────────
ipcMain.handle('delete-document', async (event, id) => {
  const doc = dbService.getDocumentById(id);

  if (doc && fs.existsSync(doc.stored_path)) {
    try {
      fs.unlinkSync(doc.stored_path);
    } catch (e) {
      // File is still open (PDF viewer): keep the entry, otherwise it would sit
      // in the vault with no way to find it
      return { success: false, error: i18n.t('error.fileOpen') };
    }
    // Clean up empty parent folders (year → institution → category)
    fileService.removeEmptyDirs(path.dirname(doc.stored_path));
  }

  dbService.deleteDocument(id);
  return { success: true };
});

ipcMain.handle('get-categories', async () => dbService.getCategories());

// ── Edit ──────────────────────────────────────────────────────────────────────
ipcMain.handle('update-document', async (event, { id, fields }) => {
  dbService.updateDocument(id, fields);
  // Move the file to the place that matches the corrected assignment
  const doc = dbService.getDocumentById(id);
  try {
    const moved = fileService.relocate(doc && doc.stored_path, fields);
    if (moved) dbService.updateDocumentPath(id, moved.stored_path, moved.relative_path);
  } catch (e) {
    console.warn('[Vault] File could not be moved:', e.message);
  }
  // Whoever corrects and saves has checked the document
  if (doc && doc.status === 'review') dbService.setDocumentStatus(id, 'ok', null);
  return { success: true, document: dbService.getDocumentById(id) };
});

// Confirm an automatically filed document as correct
ipcMain.handle('confirm-document', async (event, id) => {
  dbService.setDocumentStatus(id, 'ok', null);
  return { success: true };
});

// ── Inbox folder ─────────────────────────────────────────────────────────────
ipcMain.handle('inbox-status', async () => inboxService.status());
ipcMain.handle('inbox-open-folder', async (event, sub) => {
  const dir = inboxService.status().dir;
  return shell.openPath(sub === 'failed' ? inboxService.failedPath() : dir);
});
ipcMain.handle('inbox-process-now', async () => { inboxService.processNow(); return inboxService.status(); });
ipcMain.handle('inbox-choose-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: inboxService.status().dir
  });
  if (result.canceled || !result.filePaths.length) return inboxService.status();
  configService.saveConfig({ inboxDir: result.filePaths[0] });
  inboxService.start();
  return inboxService.status();
});

// ── Deadlines ─────────────────────────────────────────────────────────────────
ipcMain.handle('get-deadlines', async (event, filter) => dbService.getDeadlines(filter || {}));
ipcMain.handle('get-deadline-count', async () => dbService.getOpenDeadlineCount());

ipcMain.handle('add-deadline', async (event, data) => {
  const id = dbService.insertDeadline(data);
  return { success: true, id };
});

ipcMain.handle('update-deadline', async (event, { id, fields }) => {
  dbService.updateDeadline(id, fields);
  return { success: true };
});

ipcMain.handle('delete-deadline', async (event, id) => {
  dbService.deleteDeadline(id);
  return { success: true };
});

ipcMain.handle('extract-deadlines', async (event, { docId, rawText, docInfo }) => {
  // The interface only knows the beginning of the text: load the full text here
  const doc = docId ? dbService.getDocumentById(docId) : null;
  return deadlineService.extractDeadlines(doc ? doc.raw_text : rawText, docInfo);
});

// ── Local model (llama.cpp) / Settings ──────────────────────────────────────
ipcMain.handle('llm-status', async () => llamaService.getStatus());
ipcMain.handle('llm-models', async () => llamaService.listModels());
ipcMain.handle('llm-open-folder', async () => shell.openPath(llamaService.MODELS_DIR));
ipcMain.handle('llm-unload', async () => { await llamaService.stopServer(); return llamaService.getStatus(); });

ipcMain.handle('get-settings', async () => {
  // Autostart is not part of the configuration: what counts is what Windows has registered
  return { language: 'auto', ...llamaService.DEFAULTS, ...webService.DEFAULTS, ...configService.getConfig(), autostart: getAutostart() };
});

ipcMain.handle('save-settings', async (event, settings) => {
  const { autostart, ...rest } = settings || {};
  if (typeof autostart === 'boolean' && autostart !== getAutostart()) {
    try { setAutostart(autostart); } catch (e) { console.warn('[Autostart] failed:', e.message); }
  }
  const ok = configService.saveConfig(rest);
  // New language: load the window again so that every text is redrawn
  const before = i18n.getLanguage();
  if (i18n.init(configService.getConfig().language, app.getLocale()) !== before) {
    setTimeout(() => { for (const w of BrowserWindow.getAllWindows()) w.webContents.reload(); }, 150);
  }
  updateTray(); // background mode may just have been switched on or off
  return ok;
});

// ── Chat ──────────────────────────────────────────────────────────────────
ipcMain.handle('chat-list', async () => dbService.getChatList());

ipcMain.handle('chat-create', async (event, title) => {
  const id = dbService.createChat(title || i18n.t('chat.new'));
  return { id };
});

ipcMain.handle('chat-get-messages', async (event, chatId) => dbService.getChatMessages(chatId));

ipcMain.handle('chat-rename', async (event, { id, title }) => {
  dbService.updateChatTitle(id, title);
  return { success: true };
});

ipcMain.handle('chat-delete', async (event, id) => {
  dbService.deleteChat(id);
  return { success: true };
});

// web: research this question on the internet (only if it is switched on in the settings)
ipcMain.handle('chat-send', async (event, { chatId, message, history, web }) => {
  try {
    // Set the title from the first message
    const existing = dbService.getChatMessages(chatId);
    if (existing.length === 0) {
      const title = message.length > 55 ? message.slice(0, 52).trim() + '...' : message.trim();
      dbService.updateChatTitle(chatId, title);
    }

    // Search and answer; the answer goes to the window piece by piece
    const { text: responseText, docGroups, web: webInfo } = await chatService.answer(message, history || [], {
      web: web === true,
      onStage: (stage) => sendTo(event.sender, 'chat-progress', { chatId, stage }),
      onDelta: (delta) => sendTo(event.sender, 'chat-progress', { chatId, delta }),
    });

    // Save the messages
    const docIds = docGroups.map(d => d.docId);
    dbService.insertChatMessage(chatId, 'user', message, null);
    dbService.insertChatMessage(chatId, 'assistant', responseText, docIds.length > 0 ? JSON.stringify(docIds) : null, webInfo ? JSON.stringify(webInfo) : null);

    // 5. Return document objects for the UI
    const docs = docGroups.map(d => ({
      id: d.docId,
      original_filename: d.filename,
      category: d.category,
      institution: d.institution,
      doc_type: d.docType,
      doc_date: d.date,
      stored_path: d.storedPath
    }));

    return { success: true, text: responseText, docs, web: webInfo };
  } catch (err) {
    console.error('[Chat] Error:', err.message);
    return { success: false, error: err.message };
  }
});

// ── Mobile web server ──────────────────────────────────────────────────────────
async function startWebServer(port) {
  const express = require('express');
  const multer = require('multer');

  const storage = multer.diskStorage({
    destination: os.tmpdir(),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
      cb(null, `web_${Date.now()}${ext}`);
    }
  });
  const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

  const expressApp = express();

  // Reachable only from your own network: this computer, home network, Tailscale.
  // Access has no password, so it must not answer requests from the internet.
  expressApp.use((req, res, next) => {
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const [a, b] = ip.split('.').map(Number);
    const local = ip === '::1' || a === 127 || a === 10 || (a === 192 && b === 168)
      || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)
      || /^f[cde]/i.test(ip);
    if (local) return next();
    console.warn(`[WebServer] Access from outside rejected: ${ip}`);
    res.status(403).end();
  });

  expressApp.use(express.json({ limit: '1mb' }));

  expressApp.get('/', (req, res) =>
    res.sendFile(path.join(__dirname, 'mobile', 'index.html')));
  // Icons for the browser tab and the phone's home screen
  expressApp.use('/icons', express.static(path.join(__dirname, 'mobile', 'icons')));

  // Interface texts for the mobile page (same language as the desktop window)
  expressApp.get('/api/i18n', (req, res) => {
    res.json({ lang: i18n.getLanguage(), locale: i18n.dateLocale(), strings: i18n.strings(), web: webService.isEnabled() });
  });

  expressApp.post('/api/chat/new', (req, res) => {
    const id = dbService.createChat(`${i18n.t('chat.mobileTitle')} ${new Date().toLocaleDateString(i18n.dateLocale())}`);
    res.json({ chatId: id });
  });

  expressApp.get('/api/chat/:chatId/messages', (req, res) => {
    try {
      const chatId = parseInt(req.params.chatId);
      if (!dbService.getChatById(chatId))
        return res.status(404).json({ error: i18n.t('web.chatNotFound') });
      const msgs = dbService.getChatMessages(chatId);
      res.json(msgs);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  expressApp.post('/api/chat', async (req, res) => {
    const { chatId, message, web } = req.body;
    if (!chatId || !message)
      return res.status(400).json({ error: 'chatId and message are required' });
    try {
      const allMessages = dbService.getChatMessages(chatId);
      const history = allMessages.slice(-20).map(m => ({ role: m.role, content: m.content }));

      if (allMessages.length === 0) {
        const title = message.length > 55 ? message.slice(0, 52).trim() + '...' : message.trim();
        dbService.updateChatTitle(chatId, title);
      }

      const { text: responseText, docGroups, web: webInfo } = await chatService.answer(message, history, { web: web === true });

      dbService.insertChatMessage(chatId, 'user', message, null);
      dbService.insertChatMessage(chatId, 'assistant', responseText,
        docGroups.length > 0 ? JSON.stringify(docGroups.map(d => d.docId)) : null,
        webInfo ? JSON.stringify(webInfo) : null);

      res.json({ text: responseText, sources: docGroups.map(d => d.filename), web: webInfo });
    } catch (e) {
      console.error('[WebServer] Chat error:', e.message);
      res.status(500).json({ error: e.message });
    }
  });

  expressApp.get('/api/deadlines', (req, res) => {
    try {
      const deadlines = dbService.getDeadlines({ status: 'open' });
      res.json(deadlines);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Upload from the phone: the file goes into the inbox and is processed there like a
  // scan (waits for the graphics card, splits, classifies, records deadlines).
  // The phone gets an answer right away and does not have to hold the connection for minutes.
  expressApp.post('/api/upload', upload.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: i18n.t('web.noFile') });
    try {
      const name = inboxService.addFile(req.file.path, req.file.originalname);
      res.json({ queued: true, name });
    } catch (e) {
      res.status(400).json({ error: e.message });
    } finally {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
    }
  });

  expressApp.get('/api/inbox', (req, res) => {
    const s = inboxService.status();
    res.json({ queued: s.queued, current: s.current, waiting: s.waiting, review: s.review, failed: s.failed });
  });

  return new Promise((resolve, reject) => {
    const server = expressApp.listen(port, '0.0.0.0', () => {
      webServer = server;
      webServer.timeout = 15 * 60 * 1000; // chat incl. loading the model
      console.log(`[WebServer] Running on port ${port}`);
      resolve();
    }).on('error', reject);
  });
}

ipcMain.handle('webserver-get-settings', async () => {
  const config = configService.getConfig();
  return { port: config.webServerPort || 3000 };
});

ipcMain.handle('webserver-save-settings', async (event, { port }) => {
  configService.saveConfig({ webServerPort: Number(port) });
  return { success: true };
});

ipcMain.handle('webserver-start', async () => {
  if (webServer) return { success: false, error: i18n.t('web.alreadyRunning') };
  const port = configService.getConfig().webServerPort || 3000;
  try {
    await startWebServer(port);
    return { success: true, port };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('webserver-stop', async () => {
  if (!webServer) return { success: false, error: i18n.t('web.notRunning') };
  return new Promise((resolve) => {
    // Open connections (the phone keeps them alive) would otherwise hold up stopping
    if (webServer.closeAllConnections) webServer.closeAllConnections();
    webServer.close(() => {
      webServer = null;
      console.log('[WebServer] Stopped');
      resolve({ success: true });
    });
  });
});

// Address at which the phone reaches PaperAI: Tailscale (100.64.0.0/10) preferred over the home network
function mobileAddress() {
  const found = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const [x, y] = a.address.split('.').map(Number);
      const tailscale = /tailscale/i.test(name) || (x === 100 && y >= 64 && y <= 127);
      found.push({ ip: a.address, tailscale });
    }
  }
  found.sort((a, b) => b.tailscale - a.tailscale);
  return found[0] || null;
}

ipcMain.handle('webserver-status', async () => {
  const port = configService.getConfig().webServerPort || 3000;
  const addr = mobileAddress();
  return {
    running: !!webServer, port,
    url: addr ? `http://${addr.ip}:${port}` : null,
    via: addr ? (addr.tailscale ? 'Tailscale' : i18n.t('web.homeNetwork')) : null
  };
});

app.on('before-quit', () => {
  quitting = true; // from now on the window may really close
  if (tray) { tray.destroy(); tray = null; }
  // Stop the Express web server
  if (webServer) { webServer.close(); webServer = null; }
  // Stop llama-server and free the graphics memory
  if (inboxService) inboxService.stop();
  if (llamaService) llamaService.stopServerSync();
  // Close the SQLite database cleanly (prevents leftover WAL journal files)
  if (dbService) { try { dbService.close(); } catch (_) {} }
});
