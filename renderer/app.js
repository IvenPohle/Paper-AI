/* ── State ───────────────────────────────────────────────────────────────── */
const state = {
  documents: [],
  filteredDocs: [],
  activeFilter: { type: 'all' },
  selectedDoc: null,
  manualQueue: [],
  isProcessing: false,
  tab: 'upload',          // 'upload' | 'docs' | 'kalender' | 'chat'
  fristenFilter: 'open',
  deadlines: [],          // all (unfiltered) – for the calendar and the handlers
  editingDeadlineId: null,
  extractTargetDoc: null,
  calYear: new Date().getFullYear(),
  calMonth: new Date().getMonth(),
  calFilter: null,        // 'YYYY-MM-DD' when a calendar day is selected
  // Chat
  activeChatId: null,
  chatHistory: [],        // { role, content } of the current chat
  chatPending: null,      // answer in progress: { chatId, el, text, stage, frame }
  webEnabled: false,      // web search is switched on in the settings
  chatWeb: false,         // the globe in the chat: research the next question on the web
  llm: null               // last known state of the model
};

// Category colours (assigned on first use)
const catColors = {};
const COLOR_PALETTE = [
  ['#818cf8', 'rgba(99, 102, 241, 0.18)'],
  ['#34d399', 'rgba(52, 211, 153, 0.15)'],
  ['#fbbf24', 'rgba(251, 191, 36, 0.15)'],
  ['#f87171', 'rgba(248, 113, 113, 0.15)'],
  ['#a78bfa', 'rgba(167, 139, 250, 0.15)'],
  ['#22d3ee', 'rgba(34, 211, 238, 0.15)'],
  ['#fb923c', 'rgba(251, 146, 60, 0.15)'],
  ['#94a3b8', 'rgba(148, 163, 184, 0.14)']
];
let colorIndex = 0;

function getCatColor(cat) {
  if (!catColors[cat]) {
    catColors[cat] = COLOR_PALETTE[colorIndex % COLOR_PALETTE.length];
    colorIndex++;
  }
  return catColors[cat];
}

/* ── Init ────────────────────────────────────────────────────────────────── */
document.addEventListener('DOMContentLoaded', async () => {
  initWindowControls();
  initTabs();
  initDropzone();
  initSearch();
  initImportButton();
  initFolderImportButton();
  initDetailPanel();
  initManualDialog();
  initDeleteDialog();
  initSettings();
  initDeadlineDialog();
  initExtractDialog();
  initChat();
  initLangSwitch();

  window.vault.onLlmState(renderLlmStatus);
  window.vault.onChatProgress(onChatProgress);
  await checkLlm();
  await loadAll();
  await initInbox();

  // Register the progress events
  window.vault.onImportProgress(handleImportProgress);

  await refreshWebToggle();
  await restoreView();
});

/* ── Language switch in the header ───────────────────────────────────────── */
function initLangSwitch() {
  for (const btn of document.querySelectorAll('#lang-switch button')) {
    const active = btn.dataset.lang === I18N.lang;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
    btn.addEventListener('click', () => switchLanguage(btn.dataset.lang));
  }
}

// The window is loaded again in the new language. Tab and chat are remembered so that
// it opens where it was.
async function switchLanguage(lang) {
  if (lang === I18N.lang || state.isProcessing || state.chatPending) return;
  const draft = document.getElementById('chat-input').value;
  sessionStorage.setItem('view', JSON.stringify({ tab: state.tab, chatId: state.activeChatId, web: state.chatWeb, draft }));
  await window.vault.saveSettings({ language: lang });
}

// Reloading would cut off a running import or an answer that is being written
function updateLangSwitch() {
  const busy = state.isProcessing || !!state.chatPending;
  for (const btn of document.querySelectorAll('#lang-switch button')) btn.disabled = busy;
}

async function restoreView() {
  let view = null;
  try { view = JSON.parse(sessionStorage.getItem('view')); } catch (_) {}
  sessionStorage.removeItem('view');
  if (!view) return;
  if (view.tab && view.tab !== state.tab) switchTab(view.tab);
  if (view.chatId) await selectChat(view.chatId);
  if (view.draft) document.getElementById('chat-input').value = view.draft;
  setChatWeb(view.web === true);
}

/* ── Inbox folder ────────────────────────────────────────────────────────── */
let docsReloadTimer = null;

async function initInbox() {
  document.getElementById('btn-inbox-open').addEventListener('click', () => window.vault.inboxOpenFolder());
  document.getElementById('btn-inbox-now').addEventListener('click', async () => {
    renderInbox(await window.vault.inboxProcessNow());
  });
  document.getElementById('btn-inbox-review').addEventListener('click', showReviewList);
  document.getElementById('btn-inbox-failed').addEventListener('click', () => window.vault.inboxOpenFolder('failed'));

  window.vault.onInboxStatus(renderInbox);
  // New documents from the inbox: refresh vault, tree and deadlines
  window.vault.onDocumentsChanged(() => {
    clearTimeout(docsReloadTimer);
    docsReloadTimer = setTimeout(() => loadAll(), 800);
  });
  renderInbox(await window.vault.inboxStatus());
}

function renderInbox(s) {
  const card = document.getElementById('inbox-card');
  const text = document.getElementById('inbox-state');
  const btnNow = document.getElementById('btn-inbox-now');
  const btnReview = document.getElementById('btn-inbox-review');
  card.title = s.dir || '';

  let label;
  if (s.current) {
    const c = s.current;
    label = `${c.file} · ${c.step}${c.pages ? ` ${c.page}/${c.pages}` : ''}`;
    if (s.queued) label += ` · ${t('inbox.more', { n: s.queued })}`;
  } else if (s.queued) {
    label = `${t('inbox.queued', { n: s.queued })}${s.waiting ? ' · ' + s.waiting : ''}`;
  } else {
    label = t('app.inbox.empty');
  }
  text.textContent = label;
  card.classList.toggle('busy', !!s.current);
  card.classList.toggle('waiting', !s.current && !!s.queued);
  btnNow.classList.toggle('hidden', !(s.queued && s.waiting && !s.current));

  btnReview.classList.toggle('hidden', !s.review);
  btnReview.textContent = t('app.inbox.review', { n: s.review });

  // Scans that could not be processed are in the folder of failed scans
  const btnFailed = document.getElementById('btn-inbox-failed');
  btnFailed.classList.toggle('hidden', !s.failed);
  btnFailed.textContent = t('app.inbox.failed', { n: s.failed });
}

async function showReviewList() {
  switchTab('docs');
  await setFilter({ type: 'status', value: 'review', label: t('tree.review') });
}

/* ── Window Controls ─────────────────────────────────────────────────────── */
function initWindowControls() {
  document.getElementById('btn-min').addEventListener('click', () => window.vault.minimize());
  document.getElementById('btn-max').addEventListener('click', () => window.vault.maximize());
  document.getElementById('btn-close').addEventListener('click', () => window.vault.close());
}

/* ── Local model: status ────────────────────────────────────────────────── */
function renderLlmStatus(status) {
  const dot = document.getElementById('llm-dot');
  const text = document.getElementById('llm-status-text');
  const indicator = document.getElementById('llm-status-indicator');
  const banner = document.getElementById('llm-banner');
  const name = status.name || t('app.llm.fallbackName');

  // Slow: part of the model runs on the CPU (the graphics card was busy while loading)
  const slow = status.slow;
  state.llm = status;
  updateChatWaitLabel();
  const views = {
    ready:   ['online',   slow ? t('app.llm.slow', { name }) : name],
    loading: ['checking', t('app.llm.loading', { name })],
    idle:    ['idle',     name],
    error:   ['offline',  t('app.llm.error', { name })],
    missing: ['offline',  t('app.llm.noModel')],
  };
  const [cls, label] = views[status.state] || views.idle;
  dot.className = cls;
  text.textContent = label;

  const tip = [status.model, status.vision ? t('app.llm.imagesYes') : t('app.llm.imagesNo'), t('app.llm.context', { n: Math.round((status.ctxSize || 0) / 1024) })];
  if (status.speed) tip.push(t('app.llm.speed', { n: Math.round(status.speed) }));
  if (status.state === 'idle') tip.push(t('app.llm.notLoaded'));
  indicator.title = tip.filter(Boolean).join(' · ');

  if (status.state === 'missing' || status.state === 'error') {
    document.getElementById('llm-banner-text').textContent = status.error || t('app.llm.unavailable');
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

async function checkLlm() {
  document.getElementById('llm-dot').className = 'checking';
  document.getElementById('llm-status-text').textContent = t('app.llm.checking');
  renderLlmStatus(await window.vault.llmStatus());
}

document.getElementById('btn-recheck-llm')?.addEventListener('click', checkLlm);

/* ── Load Data ───────────────────────────────────────────────────────────── */
async function loadAll() {
  await Promise.all([
    loadTree(), loadDocuments(), updateFristenBadge(),
    window.vault.inboxStatus().then(renderInbox).catch(() => {})
  ]);
}

async function loadDocuments(filters) {
  const docs = await window.vault.getDocuments(filters || {});
  state.documents = docs;
  state.filteredDocs = docs;
  renderDocList(docs);
}

async function loadTree() {
  const tree = await window.vault.getTree();
  renderTree(tree);
}

/* ── Tree ────────────────────────────────────────────────────────────────── */
function renderTree(tree) {
  const container = document.getElementById('category-tree');
  container.innerHTML = '';

  // "All documents" link
  const allItem = document.createElement('div');
  allItem.className = 'tree-all' + (state.activeFilter.type === 'all' ? ' active' : '');
  allItem.innerHTML = `
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
    </svg>
    ${t('app.docs.all')}
    <span class="tree-count">${tree.filter(c => !c.special).reduce((n, c) => n + c.count, 0)}</span>
  `;
  allItem.addEventListener('click', () => {
    setFilter({ type: 'all' });
    document.querySelectorAll('.tree-all, .tree-category-header, .tree-institution')
      .forEach(el => el.classList.remove('active'));
    allItem.classList.add('active');
  });
  container.appendChild(allItem);

  // Categories
  for (const cat of tree) {
    const item = document.createElement('div');
    item.className = 'tree-item';

    const isSpecial = cat.special;
    const header = document.createElement('div');
    header.className = 'tree-category-header' + (isSpecial ? ' tree-special' : '');

    const [fg, bg] = getCatColor(cat.name);

    header.innerHTML = `
      <svg class="tree-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <polyline points="9 18 15 12 9 6"/>
      </svg>
      <span style="flex:1">${escHtml(cat.name)}</span>
      <span class="tree-count">${cat.count}</span>
    `;

    const children = document.createElement('div');
    children.className = 'tree-children';

    header.addEventListener('click', () => {
      const chevron = header.querySelector('.tree-chevron');
      const isOpen = children.classList.toggle('open');
      chevron.classList.toggle('open', isOpen);

      if (cat.special) {
        setFilter({ type: 'status', value: cat.status || 'unsorted', label: cat.name });
      } else {
        setFilter({ type: 'category', value: cat.name });
      }
      document.querySelectorAll('.tree-all, .tree-category-header, .tree-institution')
        .forEach(el => el.classList.remove('active'));
      header.classList.add('active');
    });

    // Institutions
    for (const inst of cat.institutions || []) {
      const instEl = document.createElement('div');
      instEl.className = 'tree-institution';
      instEl.innerHTML = `
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>
        </svg>
        ${escHtml(inst.name)}
        <span class="tree-count">${inst.count}</span>
      `;
      instEl.addEventListener('click', (e) => {
        e.stopPropagation();
        setFilter({ type: 'institution', value: inst.name, category: cat.name });
        document.querySelectorAll('.tree-all, .tree-category-header, .tree-institution')
          .forEach(el => el.classList.remove('active'));
        instEl.classList.add('active');
      });
      children.appendChild(instEl);
    }

    item.appendChild(header);
    item.appendChild(children);
    container.appendChild(item);
  }
}

async function setFilter(filter) {
  state.activeFilter = filter;
  const title = document.getElementById('view-title');

  let docs;
  if (filter.type === 'all') {
    title.textContent = t('app.docs.all');
    docs = await window.vault.getDocuments({});
  } else if (filter.type === 'category') {
    title.textContent = filter.value;
    docs = await window.vault.getDocuments({ category: filter.value });
  } else if (filter.type === 'institution') {
    title.textContent = `${filter.category} / ${filter.value}`;
    docs = await window.vault.getDocuments({ category: filter.category, institution: filter.value });
  } else if (filter.type === 'status') {
    title.textContent = filter.label || t('tree.unsorted');
    docs = await window.vault.getDocuments({ status: filter.value });
  }

  state.filteredDocs = docs || [];
  renderDocList(state.filteredDocs);
  document.getElementById('search-input').value = '';
}

document.getElementById('btn-refresh-tree').addEventListener('click', loadAll);

/* ── Document List ───────────────────────────────────────────────────────── */
function renderDocList(docs) {
  const tbody = document.getElementById('doc-tbody');
  const empty = document.getElementById('doc-empty');
  const count = document.getElementById('view-count');

  count.textContent = tn('app.docs.count', docs.length);

  if (!docs.length) {
    tbody.innerHTML = '';
    empty.classList.remove('hidden');
    return;
  }

  empty.classList.add('hidden');

  tbody.innerHTML = docs.map(doc => {
    const conf = doc.confidence;
    const confClass = conf >= 0.8 ? 'high' : conf >= 0.6 ? 'mid' : 'low';
    const [fg, bg] = getCatColor(doc.category);
    const dateStr = doc.doc_date ? doc.doc_date.slice(0, 10) : '-';
    const filename = doc.stored_path ? doc.stored_path.split(/[\\/]/).pop() : doc.original_filename;

    const rowClass = [state.selectedDoc?.id === doc.id ? 'selected' : '', doc.status === 'review' ? 'needs-review' : ''].join(' ').trim();

    return `<tr data-id="${doc.id}" class="${rowClass}"${doc.status === 'review' ? ` title="${escHtml(doc.notes || t('tree.review'))}"` : ''}>
      <td class="td-date">${escHtml(dateStr)}</td>
      <td class="td-category">
        <span class="cat-tag" style="color:${fg};background:${bg}">${escHtml(doc.category)}</span>
      </td>
      <td class="td-institution">${escHtml(doc.institution)}</td>
      <td class="td-type">${escHtml(doc.doc_type)}</td>
      <td class="td-file">${escHtml(filename)}</td>
      <td style="text-align:center">
        <span class="conf-dot ${confClass}" title="${escHtml(t('app.docs.confidence', { pct: Math.round(conf * 100) }))}"></span>
      </td>
      <td>
        <div class="row-actions">
          <button class="row-btn" data-action="open" data-id="${doc.id}" title="${escHtml(t('app.common.open'))}">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
              <polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
            </svg>
          </button>
          <button class="row-btn delete" data-action="delete" data-id="${doc.id}" title="${escHtml(t('app.common.delete'))}">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/>
              <path d="M10 11v6m4-6v6m-5-10V4h6v3"/>
            </svg>
          </button>
        </div>
      </td>
    </tr>`;
  }).join('');

  // Row click -> Detail
  tbody.querySelectorAll('tr').forEach(row => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.row-btn')) return;
      const id = parseInt(row.dataset.id);
      const doc = docs.find(d => d.id === id);
      if (doc) showDetail(doc);
    });
  });

  // Action buttons
  tbody.querySelectorAll('.row-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = parseInt(btn.dataset.id);
      const doc = docs.find(d => d.id === id);
      if (!doc) return;
      if (btn.dataset.action === 'open') window.vault.openDocument(doc.stored_path);
      if (btn.dataset.action === 'delete') promptDelete(doc);
    });
  });
}

/* ── Detail Panel ────────────────────────────────────────────────────────── */
function initDetailPanel() {
  document.getElementById('btn-close-detail').addEventListener('click', () => {
    document.getElementById('detail-panel').classList.add('hidden');
    state.selectedDoc = null;
    document.querySelectorAll('#doc-tbody tr').forEach(r => r.classList.remove('selected'));
  });

  document.getElementById('btn-edit-detail').addEventListener('click', () => {
    if (state.selectedDoc) showDetailEdit(state.selectedDoc);
  });
}

function showDetail(doc) {
  state.selectedDoc = doc;

  // Mark the active row
  document.querySelectorAll('#doc-tbody tr').forEach(r => {
    r.classList.toggle('selected', parseInt(r.dataset.id) === doc.id);
  });

  const panel = document.getElementById('detail-panel');
  const content = document.getElementById('detail-content');
  panel.classList.remove('hidden');

  const [fg, bg] = getCatColor(doc.category);
  const filename = doc.stored_path ? doc.stored_path.split(/[\\/]/).pop() : doc.original_filename;
  const conf = Math.round((doc.confidence || 0) * 100);

  const review = doc.status === 'review' ? `
    <div class="detail-review">
      <span>${escHtml(doc.notes || t('tree.review'))}</span>
      <button class="btn-secondary btn-sm" id="detail-btn-confirm">${t('app.detail.confirm')}</button>
    </div>` : '';

  content.innerHTML = `${review}
    <div class="detail-field">
      <div class="detail-label">${t('app.field.category')}</div>
      <div class="detail-value">
        <span class="cat-tag" style="color:${fg};background:${bg}">${escHtml(doc.category)}</span>
      </div>
    </div>
    <div class="detail-field">
      <div class="detail-label">${t('app.field.institution')}</div>
      <div class="detail-value">${escHtml(doc.institution)}</div>
    </div>
    <div class="detail-field">
      <div class="detail-label">${t('app.field.docType')}</div>
      <div class="detail-value">${escHtml(doc.doc_type)}</div>
    </div>
    <div class="detail-field">
      <div class="detail-label">${t('app.field.date')}</div>
      <div class="detail-value mono">${doc.doc_date || '-'}</div>
    </div>
    <div class="detail-field">
      <div class="detail-label">${t('app.detail.imported')}</div>
      <div class="detail-value mono">${doc.import_date ? doc.import_date.slice(0, 10) : '-'}</div>
    </div>
    <div class="detail-field">
      <div class="detail-label">${t('app.detail.fileName')}</div>
      <div class="detail-value mono">${escHtml(filename)}</div>
    </div>
    <div class="detail-field">
      <div class="detail-label">${t('app.detail.confidence')}</div>
      <div class="detail-value">${conf}%</div>
    </div>
    <div class="detail-field">
      <div class="detail-label">${t('app.detail.originalName')}</div>
      <div class="detail-value mono">${escHtml(doc.original_filename)}</div>
    </div>
    ${doc.raw_preview ? `
    <div class="detail-field">
      <div class="detail-label">${t('app.detail.extractedText')}</div>
      <div class="detail-raw-text">${escHtml(doc.raw_preview.slice(0, 500))}${doc.text_length > 500 ? '...' : ''}</div>
    </div>` : ''}
    <div class="detail-actions">
      <button class="btn-primary" id="detail-btn-open">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
          <polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
        </svg>
        ${t('app.common.open')}
      </button>
      ${doc.text_length ? `
      <button class="btn-secondary" id="detail-btn-extract">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
          <line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/>
          <line x1="3" y1="10" x2="21" y2="10"/>
        </svg>
        ${t('app.detail.deadlines')}
      </button>` : ''}
      <button class="btn-danger" id="detail-btn-delete">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/>
        </svg>
        ${t('app.common.delete')}
      </button>
    </div>
  `;

  document.getElementById('detail-btn-open')?.addEventListener('click', () => {
    window.vault.openDocument(doc.stored_path);
  });
  document.getElementById('detail-btn-extract')?.addEventListener('click', () => {
    openExtractDialog(doc);
  });
  document.getElementById('detail-btn-delete')?.addEventListener('click', () => {
    promptDelete(doc);
  });
  document.getElementById('detail-btn-confirm')?.addEventListener('click', async () => {
    await window.vault.confirmDocument(doc.id);
    const confirmed = { ...doc, status: 'ok', notes: null };
    state.selectedDoc = confirmed;
    await loadAll();
    if (state.activeFilter.type === 'status') await setFilter(state.activeFilter);
    showDetail(confirmed);
  });
}

function showDetailEdit(doc) {
  const content = document.getElementById('detail-content');
  document.getElementById('btn-edit-detail').style.display = 'none';

  content.innerHTML = `
    <div class="detail-edit-form">
      <div class="form-row">
        <label>${t('app.field.category')}</label>
        <input id="edit-category" type="text" value="${escHtml(doc.category)}" placeholder="${escHtml(t('app.edit.categoryHint'))}">
      </div>
      <div class="form-row">
        <label>${t('app.field.institution')}</label>
        <input id="edit-institution" type="text" value="${escHtml(doc.institution)}" placeholder="${escHtml(t('app.edit.institutionHint'))}">
      </div>
      <div class="form-row">
        <label>${t('app.field.docType')}</label>
        <input id="edit-doctype" type="text" value="${escHtml(doc.doc_type)}" placeholder="${escHtml(t('app.edit.docTypeHint'))}">
      </div>
      <div class="form-row">
        <label>${t('app.field.date')}</label>
        <input id="edit-date" type="date" value="${doc.doc_date ? doc.doc_date.slice(0, 10) : ''}">
      </div>
      <div class="detail-edit-actions">
        <button id="btn-edit-cancel" class="btn-secondary">${t('app.common.cancel')}</button>
        <button id="btn-edit-save" class="btn-primary">${t('app.common.save')}</button>
      </div>
    </div>
  `;

  document.getElementById('btn-edit-cancel').addEventListener('click', () => {
    document.getElementById('btn-edit-detail').style.display = '';
    showDetail(doc);
  });

  document.getElementById('btn-edit-save').addEventListener('click', () => saveDetailEdit(doc));
}

async function saveDetailEdit(doc) {
  const catEl   = document.getElementById('edit-category');
  const instEl  = document.getElementById('edit-institution');
  const typeEl  = document.getElementById('edit-doctype');
  const dateEl  = document.getElementById('edit-date');

  const category    = catEl.value.trim();
  const institution = instEl.value.trim();
  const doc_type    = typeEl.value.trim();
  const doc_date    = dateEl.value || null;

  // Validation
  catEl.style.borderColor  = category    ? '' : 'var(--red)';
  instEl.style.borderColor = institution ? '' : 'var(--red)';
  typeEl.style.borderColor = doc_type    ? '' : 'var(--red)';
  if (!category || !institution || !doc_type) return;

  const res = await window.vault.updateDocument(doc.id, { category, institution, doc_type, doc_date });

  document.getElementById('btn-edit-detail').style.display = '';

  // The file was moved to match the correction; the status "review" is settled
  const updatedDoc = (res && res.document) || { ...doc, category, institution, doc_type, doc_date };
  state.selectedDoc = updatedDoc;

  await loadAll();
  showDetail(updatedDoc);
}

/* ── Dropzone ────────────────────────────────────────────────────────────── */
function initDropzone() {
  const dropzone = document.getElementById('dropzone');

  // App-wide drag & drop — dropping works on any tab
  document.body.addEventListener('dragover', (e) => {
    e.preventDefault();
    // Dragging over another tab: switch to the upload tab
    if (state.tab !== 'upload') switchTab('upload');
    dropzone.classList.add('drag-over');
  });

  document.body.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget || e.relatedTarget === document.documentElement) {
      dropzone.classList.remove('drag-over');
    }
  });

  document.body.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');

    const files = Array.from(e.dataTransfer.files)
      .filter(f => /\.(pdf|jpg|jpeg|png)$/i.test(f.name))
      .map(f => f.path);

    if (files.length > 0) await startImport(files);
  });
}

function initImportButton() {
  document.getElementById('btn-import').addEventListener('click', async () => {
    if (state.isProcessing) return;
    const files = await window.vault.openFileDialog();
    if (files.length > 0) await startImport(files);
  });
}

function initFolderImportButton() {
  document.getElementById('btn-import-folder').addEventListener('click', async () => {
    if (state.isProcessing) return;
    const files = await window.vault.openFolderDialog();
    if (files.length > 0) await startImport(files);
  });
}

async function startImport(filePaths) {
  if (state.isProcessing) return;
  state.isProcessing = true;
  updateLangSwitch();
  document.getElementById('btn-import').disabled = true;
  document.getElementById('btn-import-folder').disabled = true;

  showImportQueue(filePaths);
  const results = await window.vault.importFiles(filePaths);

  for (const result of results) {
    if (result.needsManual) {
      state.manualQueue.push(result);
    }
  }

  state.isProcessing = false;
  updateLangSwitch();
  document.getElementById('btn-import').disabled = false;
  document.getElementById('btn-import-folder').disabled = false;

  processManualQueue();
  await loadAll();
}

/* ── Import Queue UI ─────────────────────────────────────────────────────── */
function showImportQueue(files) {
  const queue = document.getElementById('import-queue');
  const list = document.getElementById('import-queue-list');
  const header = document.getElementById('import-queue-header');

  // Counter in the header
  const counterEl = header.querySelector('.queue-counter') || (() => {
    const el = document.createElement('span');
    el.className = 'queue-counter';
    header.insertBefore(el, header.querySelector('button'));
    return el;
  })();
  counterEl.dataset.total = files.length;
  counterEl.dataset.done = 0;
  counterEl.textContent = `0 / ${files.length}`;

  list.innerHTML = files.map(f => {
    const name = f.split(/[\\/]/).pop();
    return `<div class="queue-item" data-file="${escHtml(f)}">
      <span class="queue-item-name" title="${escHtml(name)}">${escHtml(name)}</span>
      <span class="queue-badge pending">${t('app.import.pending')}</span>
    </div>`;
  }).join('');

  queue.classList.remove('hidden');
}

function handleImportProgress({ file, status, error, page, pages }) {
  const items = document.querySelectorAll('.queue-item');
  for (const item of items) {
    const nameEl = item.querySelector('.queue-item-name');
    if (nameEl && nameEl.textContent === file) {
      const badge = item.querySelector('.queue-badge');
      const labels = {
        ocr: t('app.import.ocr'), classify: t('app.import.classify'), done: t('app.import.done'),
        manual: t('app.import.manual'), error: t('app.import.error'), duplicate: t('app.import.duplicate')
      };
      badge.className = `queue-badge ${status}`;
      // For scans with several pages show the page progress
      badge.textContent = (status === 'ocr' && pages > 1) ? t('app.import.ocrPage', { page, pages }) : (labels[status] || status);
      if (error) badge.title = error;

      // Update the counter
      if (status === 'done' || status === 'manual' || status === 'error' || status === 'duplicate') {
        const header = document.getElementById('import-queue-header');
        const counter = header?.querySelector('.queue-counter');
        if (counter) {
          const done = parseInt(counter.dataset.done || 0) + 1;
          counter.dataset.done = done;
          counter.textContent = `${done} / ${counter.dataset.total}`;
        }
      }
      break;
    }
  }
}

document.getElementById('btn-hide-queue').addEventListener('click', () => {
  document.getElementById('import-queue').classList.add('hidden');
});

/* ── Manual Dialog ───────────────────────────────────────────────────────── */
function initManualDialog() {
  document.getElementById('btn-close-manual').addEventListener('click', closeManualDialog);

  document.getElementById('btn-manual-skip').addEventListener('click', async () => {
    const current = state.manualQueue[0];
    if (!current) return;
    // File under "Unsorted"
    await window.vault.manualAssign({
      filePath: current.filePath,
      rawText: current.rawText,
      fileHash: current.fileHash || null,
      assignment: { category: t('doc.category.unsorted'), institution: t('doc.unknown'), docType: t('doc.type.document'), date: null, confidence: 0 }
    });
    state.manualQueue.shift();
    processManualQueue();
    await loadAll();
  });

  document.getElementById('btn-manual-confirm').addEventListener('click', async () => {
    const current = state.manualQueue[0];
    if (!current) return;

    const cat = document.getElementById('manual-category').value.trim();
    const inst = document.getElementById('manual-institution').value.trim();
    const type = document.getElementById('manual-doctype').value.trim();
    const date = document.getElementById('manual-date').value;

    if (!cat || !inst || !type) {
      document.getElementById('manual-category').style.borderColor = cat ? '' : 'var(--red)';
      document.getElementById('manual-institution').style.borderColor = inst ? '' : 'var(--red)';
      document.getElementById('manual-doctype').style.borderColor = type ? '' : 'var(--red)';
      return;
    }

    await window.vault.manualAssign({
      filePath: current.filePath,
      rawText: current.rawText,
      fileHash: current.fileHash || null,
      assignment: { category: cat, institution: inst, docType: type, date: date || null, confidence: 1.0 }
    });

    state.manualQueue.shift();
    processManualQueue();
    await loadAll();
  });
}

function processManualQueue() {
  if (state.manualQueue.length === 0) {
    closeManualDialog();
    return;
  }
  openManualDialog(state.manualQueue[0]);
}

function openManualDialog(item) {
  document.getElementById('modal-overlay').classList.remove('hidden');

  const preview = document.getElementById('manual-preview-text');
  preview.textContent = (item.rawText || '').slice(0, 300) + (item.rawText?.length > 300 ? '...' : '');

  // Prefill with the AI suggestion
  const c = item.classification || {};
  document.getElementById('manual-category').value = c.category || '';
  document.getElementById('manual-institution').value = c.institution || '';
  document.getElementById('manual-doctype').value = c.docType || '';
  document.getElementById('manual-date').value = c.date || '';

  // Reset the error colouring
  ['manual-category', 'manual-institution', 'manual-doctype'].forEach(id => {
    document.getElementById(id).style.borderColor = '';
  });
}

function closeManualDialog() {
  document.getElementById('modal-overlay').classList.add('hidden');
}

/* ── Delete Dialog ───────────────────────────────────────────────────────── */
let pendingDeleteDoc = null;

function initDeleteDialog() {
  document.getElementById('btn-delete-cancel').addEventListener('click', () => {
    document.getElementById('delete-overlay').classList.add('hidden');
    pendingDeleteDoc = null;
  });

  document.getElementById('btn-delete-confirm').addEventListener('click', async () => {
    if (!pendingDeleteDoc) return;
    const doc = pendingDeleteDoc;
    const res = await window.vault.deleteDocument(doc.id);
    if (res && res.success === false) {
      // e.g. still open in the PDF viewer: the dialog stays open and says why
      document.getElementById('delete-filename').textContent = `${res.error || t('app.delete.failed')}`;
      return;
    }
    document.getElementById('delete-overlay').classList.add('hidden');
    pendingDeleteDoc = null;

    if (state.selectedDoc?.id === doc.id) {
      document.getElementById('detail-panel').classList.add('hidden');
      state.selectedDoc = null;
    }

    await loadAll();
    if (state.tab === 'docs') await setFilter(state.activeFilter);
  });
}

function promptDelete(doc) {
  pendingDeleteDoc = doc;
  const filename = doc.stored_path ? doc.stored_path.split(/[\\/]/).pop() : doc.original_filename;
  document.getElementById('delete-filename').textContent = filename;
  document.getElementById('delete-overlay').classList.remove('hidden');
}

/* ── Search ──────────────────────────────────────────────────────────────── */
function initSearch() {
  const input = document.getElementById('search-input');
  const clearBtn = document.getElementById('btn-clear-search');
  let debounceTimer;

  input.addEventListener('input', () => {
    clearBtn.classList.toggle('hidden', !input.value);
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      if (input.value.length >= 2) {
        const docs = await window.vault.searchDocuments(input.value);
        state.filteredDocs = docs;
        document.getElementById('view-title').textContent = t('app.search.title', { query: input.value });
        renderDocList(docs);
      } else if (input.value.length === 0) {
        await setFilter(state.activeFilter);
      }
    }, 300);
  });

  clearBtn.addEventListener('click', async () => {
    input.value = '';
    clearBtn.classList.add('hidden');
    await setFilter(state.activeFilter);
  });
}

/* ── Helpers ─────────────────────────────────────────────────────────────── */
function escHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ── Settings Dialog ─────────────────────────────────────────────────────── */
function initSettings() {
  document.getElementById('btn-settings').addEventListener('click', openSettings);
  document.getElementById('btn-close-settings').addEventListener('click', closeSettings);
  document.getElementById('btn-settings-cancel').addEventListener('click', closeSettings);
  document.getElementById('btn-settings-save').addEventListener('click', saveSettings);

  document.getElementById('btn-ws-start').addEventListener('click', startWebServer);
  document.getElementById('btn-ws-stop').addEventListener('click', stopWebServer);
  document.getElementById('btn-llm-folder').addEventListener('click', () => window.vault.llmOpenFolder());
  document.getElementById('btn-inbox-choose').addEventListener('click', async () => {
    const s = await window.vault.inboxChooseFolder();
    document.getElementById('inbox-dir').textContent = s.dir;
    document.getElementById('inbox-dir').title = s.dir;
    renderInbox(s);
  });
  document.getElementById('btn-llm-unload').addEventListener('click', async (e) => {
    e.target.disabled = true;
    renderLlmStatus(await window.vault.llmUnload());
  });

  document.getElementById('toggle-web').addEventListener('change', renderWebSettings);
  document.getElementById('select-web-provider').addEventListener('change', renderWebSettings);
  document.getElementById('input-web-key').addEventListener('input', (e) => {
    webFields[WEB_PROVIDERS[document.getElementById('select-web-provider').value].key] = e.target.value;
  });
  document.getElementById('btn-web-info').addEventListener('click', (e) => {
    const hidden = document.getElementById('web-info').classList.toggle('hidden');
    e.currentTarget.setAttribute('aria-expanded', String(!hidden));
  });

  // A click on the overlay closes the dialog
  document.getElementById('settings-overlay').addEventListener('click', (e) => {
    if (e.target === document.getElementById('settings-overlay')) closeSettings();
  });
}

// Internet section: every search service has one field of its own, its key or its address
const WEB_PROVIDERS = {
  tavily:  { key: 'webTavilyKey',  label: 'app.settings.webKeyRecommended', link: 'https://app.tavily.com' },
  brave:   { key: 'webBraveKey',   label: 'app.settings.webKey',         link: 'https://api-dashboard.search.brave.com' },
  searxng: { key: 'webSearxngUrl', label: 'app.settings.webAddress',     link: '' },
};
const webFields = { webTavilyKey: '', webBraveKey: '', webSearxngUrl: '' };

function renderWebSettings() {
  const provider = WEB_PROVIDERS[document.getElementById('select-web-provider').value];
  document.getElementById('web-options').classList.toggle('hidden', !document.getElementById('toggle-web').checked);
  document.getElementById('web-key-label').textContent = t(provider.label);
  const input = document.getElementById('input-web-key');
  input.type = provider.key === 'webSearxngUrl' ? 'text' : 'password';
  input.placeholder = provider.key === 'webSearxngUrl' ? 'http://localhost:8888' : '';
  input.value = webFields[provider.key];
  const link = document.getElementById('web-key-link');
  link.classList.toggle('hidden', !provider.link);
  link.textContent = provider.link ? t('app.settings.webGetKey') : '';
  link.onclick = () => window.vault.openExternal(provider.link);
}

async function openSettings() {
  document.getElementById('settings-overlay').classList.remove('hidden');
  document.getElementById('web-info').classList.add('hidden');
  document.getElementById('btn-web-info').setAttribute('aria-expanded', 'false');
  document.getElementById('settings-models-loading').classList.remove('hidden');
  document.getElementById('settings-models-content').classList.add('hidden');

  try {
    const [lib, settings, wsStatus, status, inbox] = await Promise.all([
      window.vault.llmModels(),
      window.vault.getSettings(),
      window.vault.webserverStatus(),
      window.vault.llmStatus(),
      window.vault.inboxStatus()
    ]);

    document.getElementById('inbox-dir').textContent = inbox.dir;
    document.getElementById('inbox-dir').title = inbox.dir;
    document.getElementById('toggle-inbox-gpu').checked = settings.inboxWaitForGpu !== false;
    document.getElementById('toggle-background').checked = settings.runInBackground !== false;
    document.getElementById('toggle-autostart').checked = settings.autostart === true;
    document.getElementById('settings-language').value = settings.language || 'auto';
    document.getElementById('toggle-web').checked = settings.webSearch === true;
    document.getElementById('select-web-provider').value = settings.webProvider in WEB_PROVIDERS ? settings.webProvider : 'tavily';
    for (const k of Object.keys(webFields)) webFields[k] = settings[k] || '';
    renderWebSettings();

    const modelSelect = document.getElementById('select-llm-model');
    const projSelect = document.getElementById('select-llm-mmproj');

    if (lib.models.length === 0) {
      modelSelect.innerHTML = `<option value="">${t('app.settings.noModels')}</option>`;
    } else {
      modelSelect.innerHTML = lib.models.map(m =>
        `<option value="${escHtml(m.file)}" title="${escHtml(m.file)}">${escHtml(m.name)} · ${m.sizeGB} GB</option>`
      ).join('');
    }
    projSelect.innerHTML = `<option value="auto">${t('lang.auto')}</option>`
      + lib.projectors.map(p =>
        `<option value="${escHtml(p.file)}" title="${escHtml(p.file)}">${escHtml(p.name)} · ${p.sizeGB} GB</option>`
      ).join('')
      + `<option value="off">${t('app.settings.projectorOff')}</option>`;

    // Preselect the saved values (empty model = the automatically chosen one)
    modelSelect.value = settings.llmModel || status.model || '';
    projSelect.value = settings.llmMmproj || 'auto';
    if (!projSelect.value) projSelect.value = 'auto';
    document.getElementById('select-llm-ctx').value = String(settings.llmCtxSize || 32768);
    document.getElementById('select-llm-idle').value = String(settings.llmIdleMinutes ?? 10);
    document.getElementById('btn-llm-unload').disabled = !(status.state === 'ready' || status.state === 'loading');

    // Fill in the web server fields
    document.getElementById('ws-port').value = wsStatus.port || 3000;
    updateWebServerStatusUI(wsStatus);

  } catch (e) {
    console.error('Loading settings failed:', e);
  }

  document.getElementById('settings-models-loading').classList.add('hidden');
  document.getElementById('settings-models-content').classList.remove('hidden');
}

function updateWebServerStatusUI(s) {
  const dot = document.getElementById('ws-dot');
  const text = document.getElementById('ws-status-text');
  const link = document.getElementById('ws-address');
  dot.className = 'ws-status-dot ' + (s.running ? 'running' : 'stopped');
  text.textContent = s.running
    ? (s.via ? t('app.web.runningVia', { via: s.via }) : t('app.web.running'))
    : t('app.web.stopped');
  // The address for the phone, clickable to try it out
  link.classList.toggle('hidden', !(s.running && s.url));
  link.textContent = s.url || '';
  link.onclick = () => s.url && window.vault.openExternal(s.url);
  document.getElementById('btn-ws-start').disabled = s.running;
  document.getElementById('btn-ws-stop').disabled = !s.running;
}

async function startWebServer() {
  const port = parseInt(document.getElementById('ws-port').value) || 3000;
  await window.vault.webserverSaveSettings({ port });
  const result = await window.vault.webserverStart();
  if (result.success) {
    updateWebServerStatusUI(await window.vault.webserverStatus());
  } else {
    document.getElementById('ws-status-text').textContent = t('app.web.error', { error: result.error });
  }
}

async function stopWebServer() {
  await window.vault.webserverStop();
  updateWebServerStatusUI(await window.vault.webserverStatus());
}

async function saveSettings() {
  const llmModel = document.getElementById('select-llm-model').value;
  const port = parseInt(document.getElementById('ws-port').value) || 3000;

  await Promise.all([
    window.vault.saveSettings({
      llmModel,
      llmMmproj: document.getElementById('select-llm-mmproj').value || 'auto',
      llmCtxSize: parseInt(document.getElementById('select-llm-ctx').value, 10),
      llmIdleMinutes: parseInt(document.getElementById('select-llm-idle').value, 10),
      inboxWaitForGpu: document.getElementById('toggle-inbox-gpu').checked,
      runInBackground: document.getElementById('toggle-background').checked,
      autostart: document.getElementById('toggle-autostart').checked,
      language: document.getElementById('settings-language').value || 'auto',
      webSearch: document.getElementById('toggle-web').checked,
      webProvider: document.getElementById('select-web-provider').value,
      ...Object.fromEntries(Object.entries(webFields).map(([k, v]) => [k, v.trim()]))
    }),
    window.vault.webserverSaveSettings({ port })
  ]);

  closeSettings();
  await refreshWebToggle();
  await checkLlm();
}

function closeSettings() {
  document.getElementById('settings-overlay').classList.add('hidden');
}

/* ── Tabs ────────────────────────────────────────────────────────────────── */
function initTabs() {
  // Top-level tab buttons
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      if (tab) switchTab(tab);
    });
  });

  // Deadline filter tabs (inside the calendar panel)
  document.querySelectorAll('.fristen-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.fristen-tab').forEach(el => el.classList.remove('active'));
      tab.classList.add('active');
      state.fristenFilter = tab.dataset.filter;
      state.calFilter = null;
      loadDeadlines();
    });
  });
}

function switchTab(tab) {
  state.tab = tab;

  // Update tab buttons
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });

  // Show/hide panels
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.add('hidden'));
  const panel = document.getElementById(`panel-${tab}`);
  if (panel) panel.classList.remove('hidden');

  // Load data for panel
  if (tab === 'docs') {
    setFilter(state.activeFilter);
  } else if (tab === 'kalender') {
    loadDeadlines();
  } else if (tab === 'chat') {
    loadChatList();
  }
}

/* ── Deadlines – Data ────────────────────────────────────────────────────── */
async function loadDeadlines() {
  // Always load ALL – filter on the client (the calendar needs all of them)
  const all = await window.vault.getDeadlines({});
  state.deadlines = all;

  renderFristenDashboard(all);

  // Tab filter (open / done / all)
  let listData = all;
  if (state.fristenFilter !== 'all') {
    listData = listData.filter(dl => dl.status === state.fristenFilter);
  }
  // Day filter from a click in the calendar
  if (state.calFilter) {
    listData = listData.filter(dl => dl.deadline_date === state.calFilter);
  }

  renderDeadlines(listData);
}

async function updateFristenBadge() {
  const count = await window.vault.getDeadlineCount();
  const badge = document.getElementById('fristen-tab-badge');
  if (!badge) return;
  if (count > 0) {
    badge.textContent = count;
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

/* ── Deadlines – Dashboard ───────────────────────────────────────────────── */
// Month and weekday names come from the locale; the week starts on Monday
const MONTH_FORMAT = new Intl.DateTimeFormat(LOCALE, { month: 'long', year: 'numeric' });
const WEEKDAY_LABELS = Array.from({ length: 7 }, (_, i) =>
  // 1 January 2024 was a Monday
  new Date(2024, 0, 1 + i).toLocaleDateString(LOCALE, { weekday: 'short' }).replace(/\.$/, ''));

function renderFristenDashboard(all) {
  renderSummary(all);
  renderCalendar(state.calYear, state.calMonth, all);
}

function renderSummary(all) {
  const container = document.getElementById('fristen-summary');
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const open = all.filter(dl => dl.status === 'open');

  const overdue  = open.filter(dl => dl.deadline_date && new Date(dl.deadline_date) < today).length;
  const thisWeek = open.filter(dl => {
    if (!dl.deadline_date) return false;
    const diff = Math.floor((new Date(dl.deadline_date) - today) / 86400000);
    return diff >= 0 && diff <= 7;
  }).length;
  const thisMonth = open.filter(dl => {
    if (!dl.deadline_date) return false;
    const diff = Math.floor((new Date(dl.deadline_date) - today) / 86400000);
    return diff > 7 && diff <= 30;
  }).length;

  if (overdue === 0 && thisWeek === 0 && thisMonth === 0) {
    container.innerHTML = `<div class="summary-all-clear">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <polyline points="20 6 9 17 4 12"/>
      </svg>
      ${t('app.deadlines.allClear')}
    </div>`;
    return;
  }

  container.innerHTML = `
    ${overdue > 0 ? `
    <div class="summary-chip overdue" data-action="overdue" title="${escHtml(t('app.deadlines.showOverdue'))}">
      <span class="summary-chip-count">${overdue}</span>
      <div class="summary-chip-text">
        <span class="summary-chip-label">${t('app.deadlines.overdue')}</span>
      </div>
    </div>` : ''}
    ${thisWeek > 0 ? `
    <div class="summary-chip urgent" data-action="week" title="${escHtml(t('app.deadlines.showWeek'))}">
      <span class="summary-chip-count">${thisWeek}</span>
      <div class="summary-chip-text">
        <span class="summary-chip-label">${t('app.deadlines.thisWeek')}</span>
      </div>
    </div>` : ''}
    ${thisMonth > 0 ? `
    <div class="summary-chip upcoming" data-action="month" title="${escHtml(t('app.deadlines.showMonth'))}">
      <span class="summary-chip-count">${thisMonth}</span>
      <div class="summary-chip-text">
        <span class="summary-chip-label">${t('app.deadlines.thisMonth')}</span>
      </div>
    </div>` : ''}
  `;

  // Summary chips as quick filters
  container.querySelectorAll('.summary-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const action = chip.dataset.action;
      const midnight = new Date(); midnight.setHours(0,0,0,0);
      // Show all open deadlines and switch to the "open" tab
      document.querySelectorAll('.fristen-tab').forEach(tab => tab.classList.remove('active'));
      document.querySelector('.fristen-tab[data-filter="open"]').classList.add('active');
      state.fristenFilter = 'open';
      state.calFilter = null;

      // Scroll to the first matching card after rendering
      loadDeadlines().then(() => {
        const now = Date.now();
        const cards = document.querySelectorAll('.dl-card');
        for (const card of cards) {
          const id = parseInt(card.dataset.id);
          const dl = state.deadlines.find(d => d.id === id);
          if (!dl || !dl.deadline_date) continue;
          const due = new Date(dl.deadline_date);
          const diff = Math.floor((due - midnight) / 86400000);
          const match =
            (action === 'overdue' && diff < 0) ||
            (action === 'week'   && diff >= 0 && diff <= 7) ||
            (action === 'month'  && diff > 7  && diff <= 30);
          if (match) {
            card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            card.style.outline = '2px solid var(--accent)';
            setTimeout(() => card.style.outline = '', 1500);
            break;
          }
        }
      });
    });
  });
}

function renderCalendar(year, month, all) {
  const container = document.getElementById('fristen-calendar');
  const today = new Date(); today.setHours(0, 0, 0, 0);

  // Map: date → deadlines
  const dateMap = {};
  for (const dl of all) {
    if (!dl.deadline_date) continue;
    const d = dl.deadline_date.slice(0, 10);
    if (!dateMap[d]) dateMap[d] = [];
    dateMap[d].push(dl);
  }

  // Offset for a week that starts on Monday
  const firstDay = new Date(year, month, 1);
  const lastDay  = new Date(year, month + 1, 0);
  let offset = firstDay.getDay() - 1;
  if (offset < 0) offset = 6;

  // Empty cells
  let cells = '';
  for (let i = 0; i < offset; i++) cells += '<div class="cal-cell empty"></div>';

  // Day cells — tiles with their deadlines inline
  for (let day = 1; day <= lastDay.getDate(); day++) {
    const mm  = String(month + 1).padStart(2, '0');
    const dd  = String(day).padStart(2, '0');
    const dateStr = `${year}-${mm}-${dd}`;
    const cellDate = new Date(year, month, day);
    const isToday    = cellDate.getTime() === today.getTime();
    const isSelected = state.calFilter === dateStr;
    const dls = dateMap[dateStr];

    // Build the deadline tiles of the day
    let eventsHtml = '';
    if (dls && dls.length > 0) {
      const MAX_VISIBLE = 3;
      const visible = dls.slice(0, MAX_VISIBLE);
      const rest = dls.length - MAX_VISIBLE;

      eventsHtml = '<div class="cal-dl-events">';
      for (const dl of visible) {
        let cls = 'dot-future';
        if (dl.status === 'done') {
          cls = 'dot-done';
        } else {
          const diff = Math.floor((new Date(dl.deadline_date) - today) / 86400000);
          if (diff < 0)       cls = 'dot-overdue';
          else if (diff <= 7) cls = 'dot-soon';
          else                cls = 'dot-future';
        }
        eventsHtml += `<div class="cal-dl-item ${cls}" title="${escHtml(dl.title)}">${escHtml(dl.title)}</div>`;
      }
      if (rest > 0) {
        eventsHtml += `<div class="cal-dl-item dot-future" style="opacity:0.6">+${t('inbox.more', { n: rest })}</div>`;
      }
      eventsHtml += '</div>';
    }

    cells += `<div class="cal-cell${isToday ? ' today' : ''}${isSelected ? ' selected' : ''}${dls ? ' has-dl' : ''}" data-date="${dateStr}">
      <span class="cal-day-num">${day}</span>
      ${eventsHtml}
    </div>`;
  }

  container.innerHTML = `
    <div class="cal-nav">
      <button class="cal-nav-btn" id="cal-prev">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="15 18 9 12 15 6"/>
        </svg>
      </button>
      <span class="cal-month-label">${escHtml(MONTH_FORMAT.format(new Date(year, month, 1)))}</span>
      <button class="cal-nav-btn" id="cal-next">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="9 18 15 12 9 6"/>
        </svg>
      </button>
    </div>
    <div class="cal-grid">
      ${WEEKDAY_LABELS.map(d => `<div class="cal-day-label">${escHtml(d)}</div>`).join('')}
      ${cells}
    </div>
  `;

  document.getElementById('cal-prev').addEventListener('click', () => {
    state.calMonth--;
    if (state.calMonth < 0) { state.calMonth = 11; state.calYear--; }
    renderCalendar(state.calYear, state.calMonth, all);
  });

  document.getElementById('cal-next').addEventListener('click', () => {
    state.calMonth++;
    if (state.calMonth > 11) { state.calMonth = 0; state.calYear++; }
    renderCalendar(state.calYear, state.calMonth, all);
  });

  // Click on a day with a deadline → filter the side list
  container.querySelectorAll('.cal-cell.has-dl').forEach(cell => {
    cell.addEventListener('click', () => {
      const date = cell.dataset.date;
      state.calFilter = (state.calFilter === date) ? null : date;
      loadDeadlines();
    });
  });
}

/* ── Deadlines – Render ──────────────────────────────────────────────────── */
// Keyed by the stored category keys
const DL_CAT_COLORS = {
  cancellation: ['#f87171', 'rgba(248,113,113,0.15)'],
  payment:      ['#fb923c', 'rgba(251,146,60,0.15)'],
  renewal:      ['#818cf8', 'rgba(99,102,241,0.18)'],
  tax:          ['#fbbf24', 'rgba(251,191,36,0.15)'],
  other:        ['#94a3b8', 'rgba(148,163,184,0.14)']
};

// An unknown value (old data) is coloured like "other" ...
function getDlCatColor(cat) {
  return Object.hasOwn(DL_CAT_COLORS, cat) ? DL_CAT_COLORS[cat] : DL_CAT_COLORS.other;
}

// ... and displayed as it is
function dlCatLabel(cat) {
  return Object.hasOwn(DL_CAT_COLORS, cat) ? t('deadline.cat.' + cat) : cat;
}

function getUrgency(dl) {
  if (dl.status === 'done') return { label: t('app.deadlines.done'), cls: 'done', diff: null };
  if (!dl.deadline_date) return { label: null, cls: 'none', diff: null };
  const today = new Date(); today.setHours(0,0,0,0);
  const due = new Date(dl.deadline_date);
  const diff = Math.floor((due - today) / 86400000);
  if (diff < 0)  return { label: t('app.deadlines.overdueDays', { n: -diff }), cls: 'overdue', diff };
  if (diff === 0) return { label: t('app.deadlines.dueToday'), cls: 'urgent', diff };
  if (diff === 1) return { label: t('app.deadlines.dueTomorrow'), cls: 'urgent', diff };
  if (diff <= 7)  return { label: t('app.deadlines.inDays', { n: diff }), cls: 'soon', diff };
  if (diff <= 30) return { label: t('app.deadlines.inDays', { n: diff }), cls: 'upcoming', diff };
  return { label: null, cls: 'future', diff };
}

function formatDeadlineDate(dateStr) {
  if (!dateStr) return '–';
  const d = new Date(dateStr);
  return d.toLocaleDateString(LOCALE, { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function renderDeadlines(deadlines) {
  const list  = document.getElementById('fristen-list');
  const empty = document.getElementById('fristen-empty');
  const hint  = document.getElementById('fristen-empty-hint');
  const count = document.getElementById('fristen-count');

  count.textContent = tn('app.deadlines.count', deadlines.length);

  if (!deadlines.length) {
    list.innerHTML = '';
    empty.classList.remove('hidden');
    hint.textContent = state.calFilter
      ? t('app.deadlines.emptyDay', { date: formatDeadlineDate(state.calFilter) })
      : state.fristenFilter === 'done'
      ? t('app.deadlines.emptyDone')
      : state.fristenFilter === 'open'
      ? t('app.deadlines.emptyOpen')
      : t('app.deadlines.emptyAll');
    return;
  }

  empty.classList.add('hidden');

  list.innerHTML = deadlines.map(dl => {
    const [fg, bg] = getDlCatColor(dl.category);
    const urg = getUrgency(dl);
    const dateStr = formatDeadlineDate(dl.deadline_date);
    const isDone = dl.status === 'done';

    return `<div class="dl-card ${isDone ? 'dl-done' : ''}" data-id="${dl.id}">
      <div class="dl-card-top">
        <span class="dl-cat-badge" style="color:${fg};background:${bg}">${escHtml(dlCatLabel(dl.category))}</span>
        ${urg.label ? `<span class="dl-urgency ${urg.cls}">${escHtml(urg.label)}</span>` : ''}
        <div style="flex:1"></div>
        <button class="dl-btn dl-btn-toggle" data-id="${dl.id}" title="${escHtml(isDone ? t('app.deadlines.markOpen') : t('app.deadlines.markDone'))}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
            ${isDone
              ? '<circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/>'
              : '<polyline points="20 6 9 17 4 12"/>'}
          </svg>
        </button>
        ${dl.doc_path ? `<button class="dl-btn dl-btn-open" data-id="${dl.id}" title="${escHtml(t('app.common.openDocument'))}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
            <polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
          </svg>
        </button>` : ''}
        <button class="dl-btn dl-btn-edit" data-id="${dl.id}" title="${escHtml(t('app.common.edit'))}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
          </svg>
        </button>
        <button class="dl-btn dl-btn-delete" data-id="${dl.id}" title="${escHtml(t('app.common.delete'))}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/>
            <path d="M10 11v6m4-6v6m-5-10V4h6v3"/>
          </svg>
        </button>
      </div>
      <div class="dl-card-title">${escHtml(dl.title)}</div>
      ${dl.description ? `<div class="dl-card-desc">${escHtml(dl.description)}</div>` : ''}
      <div class="dl-card-meta">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
          <line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/>
          <line x1="3" y1="10" x2="21" y2="10"/>
        </svg>
        ${escHtml(dateStr)}${dl.doc_institution ? ` · ${escHtml(dl.doc_institution)}` : ''}
      </div>
    </div>`;
  }).join('');

  // Events
  list.querySelectorAll('.dl-btn-open').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const dl = state.deadlines.find(d => d.id === parseInt(btn.dataset.id));
      if (dl?.doc_path) window.vault.openDocument(dl.doc_path);
    });
  });
  list.querySelectorAll('.dl-btn-toggle').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const dl = state.deadlines.find(d => d.id === parseInt(btn.dataset.id));
      if (!dl) return;
      await window.vault.updateDeadline(dl.id, { status: dl.status === 'done' ? 'open' : 'done' });
      await loadDeadlines();
      await updateFristenBadge();
    });
  });

  list.querySelectorAll('.dl-btn-edit').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const dl = state.deadlines.find(d => d.id === parseInt(btn.dataset.id));
      if (dl) openDeadlineDialog(dl);
    });
  });

  list.querySelectorAll('.dl-btn-delete').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = parseInt(btn.dataset.id);
      await window.vault.deleteDeadline(id);
      await loadDeadlines();
      await updateFristenBadge();
    });
  });
}

/* ── Deadline Dialog (Add / Edit) ───────────────────────────────────────── */
// Category keys as stored; the label for display is t('deadline.cat.' + key)
const DL_CATS = ['cancellation', 'payment', 'renewal', 'tax', 'other'];

function initDeadlineDialog() {
  document.getElementById('btn-add-deadline').addEventListener('click', () => openDeadlineDialog(null));
  document.getElementById('btn-close-deadline').addEventListener('click', closeDeadlineDialog);
  document.getElementById('btn-dl-cancel').addEventListener('click', closeDeadlineDialog);
  document.getElementById('btn-dl-save').addEventListener('click', saveDeadline);

  document.getElementById('deadline-overlay').addEventListener('click', (e) => {
    if (e.target === document.getElementById('deadline-overlay')) closeDeadlineDialog();
  });
}

function openDeadlineDialog(dl = null) {
  state.editingDeadlineId = dl ? dl.id : null;
  document.getElementById('deadline-dialog-title').textContent = dl ? t('app.deadlines.edit') : t('app.deadlines.add');

  const titleEl = document.getElementById('dl-title');
  const catEl   = document.getElementById('dl-category');
  const dateEl  = document.getElementById('dl-date');
  const descEl  = document.getElementById('dl-description');

  // Fill in the categories (value = key, text = localized label)
  catEl.innerHTML = DL_CATS.map(c =>
    `<option value="${escHtml(c)}">${escHtml(dlCatLabel(c))}</option>`
  ).join('');

  titleEl.value = dl?.title || '';
  catEl.value   = dl?.category || 'other';
  dateEl.value  = dl?.deadline_date || '';
  descEl.value  = dl?.description || '';

  titleEl.style.borderColor = '';
  document.getElementById('deadline-overlay').classList.remove('hidden');
  titleEl.focus();
}

function closeDeadlineDialog() {
  document.getElementById('deadline-overlay').classList.add('hidden');
  state.editingDeadlineId = null;
}

async function saveDeadline() {
  const title = document.getElementById('dl-title').value.trim();
  const category = document.getElementById('dl-category').value;
  const deadline_date = document.getElementById('dl-date').value || null;
  const description = document.getElementById('dl-description').value.trim() || null;

  if (!title) {
    document.getElementById('dl-title').style.borderColor = 'var(--red)';
    return;
  }

  const data = { title, category, deadline_date, description };

  if (state.editingDeadlineId) {
    await window.vault.updateDeadline(state.editingDeadlineId, data);
  } else {
    await window.vault.addDeadline(data);
  }

  closeDeadlineDialog();
  await loadDeadlines();
  await updateFristenBadge();
}

/* ── Extract Deadlines Dialog ────────────────────────────────────────────── */
function initExtractDialog() {
  document.getElementById('btn-close-extract').addEventListener('click', closeExtractDialog);
  document.getElementById('btn-extract-cancel').addEventListener('click', closeExtractDialog);
  document.getElementById('btn-extract-save').addEventListener('click', saveExtractedDeadlines);

  document.getElementById('extract-overlay').addEventListener('click', (e) => {
    if (e.target === document.getElementById('extract-overlay')) closeExtractDialog();
  });
}

async function openExtractDialog(doc) {
  state.extractTargetDoc = doc;

  document.getElementById('extract-overlay').classList.remove('hidden');
  document.getElementById('extract-loading').classList.remove('hidden');
  document.getElementById('extract-results').classList.add('hidden');
  document.getElementById('extract-empty').classList.add('hidden');
  document.getElementById('btn-extract-save').classList.add('hidden');

  const docInfo = { category: doc.category, institution: doc.institution, doc_type: doc.doc_type, doc_date: doc.doc_date };
  const found = await window.vault.extractDeadlines(doc.id, docInfo);

  document.getElementById('extract-loading').classList.add('hidden');

  if (!found || found.length === 0) {
    document.getElementById('extract-empty').classList.remove('hidden');
    return;
  }

  const list = document.getElementById('extract-list');
  list.innerHTML = found.map((dl, i) => {
    const [fg, bg] = getDlCatColor(dl.category);
    const dateStr = formatDeadlineDate(dl.deadline_date);
    return `<label class="extract-item">
      <input type="checkbox" class="extract-check" data-index="${i}" checked>
      <div class="extract-item-body">
        <div class="extract-item-top">
          <span class="dl-cat-badge" style="color:${fg};background:${bg}">${escHtml(dlCatLabel(dl.category))}</span>
          <span class="extract-item-date">${escHtml(dateStr)}</span>
        </div>
        <div class="extract-item-title">${escHtml(dl.title)}</div>
        ${dl.description ? `<div class="extract-item-desc">${escHtml(dl.description)}</div>` : ''}
      </div>
    </label>`;
  }).join('');

  // Store found deadlines for later save
  list.dataset.found = JSON.stringify(found);

  document.getElementById('extract-results').classList.remove('hidden');
  document.getElementById('btn-extract-save').classList.remove('hidden');
}

function closeExtractDialog() {
  document.getElementById('extract-overlay').classList.add('hidden');
  state.extractTargetDoc = null;
}

async function saveExtractedDeadlines() {
  const list = document.getElementById('extract-list');
  const found = JSON.parse(list.dataset.found || '[]');
  const checked = list.querySelectorAll('.extract-check:checked');
  const indices = new Set([...checked].map(c => parseInt(c.dataset.index)));

  const toSave = found.filter((_, i) => indices.has(i));
  const docId  = state.extractTargetDoc?.id || null;

  for (const dl of toSave) {
    await window.vault.addDeadline({ ...dl, document_id: docId });
  }

  closeExtractDialog();
  await updateFristenBadge();

  // Reload if the calendar tab is active right now
  if (state.tab === 'kalender') await loadDeadlines();
}

/* ── Chat ────────────────────────────────────────────────────────────────── */
function initChat() {
  document.getElementById('btn-new-chat').addEventListener('click', createNewChat);

  const input = document.getElementById('chat-input');
  const sendBtn = document.getElementById('btn-chat-send');

  sendBtn.addEventListener('click', sendChatMessage);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendChatMessage();
    }
  });

  document.getElementById('btn-chat-web').addEventListener('click', () => {
    setChatWeb(!state.chatWeb);
    input.focus();
  });

  // Textarea auto-resize
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
  });
}

async function loadChatList() {
  const chats = await window.vault.chatList();
  const list = document.getElementById('chat-list');
  list.innerHTML = '';

  if (chats.length === 0) {
    list.innerHTML = `<div class="chat-list-empty">${t('app.chat.empty')}</div>`;
    return;
  }

  for (const chat of chats) {
    const item = document.createElement('div');
    item.className = 'chat-list-item' + (chat.id === state.activeChatId ? ' active' : '');
    item.dataset.id = chat.id;
    item.innerHTML = `
      <span class="chat-list-title">${escHtml(chat.title)}</span>
      <button class="chat-list-delete" title="${escHtml(t('app.common.delete'))}" data-id="${chat.id}">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>
          <path d="M9 6V4h6v2"/>
        </svg>
      </button>
    `;
    item.addEventListener('click', (e) => {
      if (e.target.closest('.chat-list-delete')) return;
      selectChat(chat.id);
    });
    item.querySelector('.chat-list-delete').addEventListener('click', async (e) => {
      e.stopPropagation();
      await window.vault.chatDelete(chat.id);
      if (state.activeChatId === chat.id) {
        state.activeChatId = null;
        state.chatHistory = [];
        showChatEmpty();
      }
      await loadChatList();
    });
    list.appendChild(item);
  }
}

async function createNewChat() {
  const result = await window.vault.chatCreate(t('chat.new'));
  state.activeChatId = result.id;
  state.chatHistory = [];
  await loadChatList();
  showChatMessages([]);
  document.getElementById('chat-input').focus();
}

async function selectChat(chatId) {
  state.activeChatId = chatId;
  const messages = await window.vault.chatGetMessages(chatId);

  // Build the history for the next request (role + content only)
  state.chatHistory = messages.map(m => ({ role: m.role, content: m.content }));

  await loadChatList();
  renderChatMessages(messages);
}

// The globe next to the question: only there if web search is on in the settings
async function refreshWebToggle() {
  const settings = await window.vault.getSettings();
  state.webEnabled = settings.webSearch === true;
  document.getElementById('btn-chat-web').classList.toggle('hidden', !state.webEnabled);
  setChatWeb(state.chatWeb);
}

function setChatWeb(on) {
  state.chatWeb = on && state.webEnabled;
  const btn = document.getElementById('btn-chat-web');
  btn.classList.toggle('active', state.chatWeb);
  btn.setAttribute('aria-pressed', String(state.chatWeb));
}

function showChatEmpty() {
  document.getElementById('chat-empty-state').classList.remove('hidden');
  document.getElementById('chat-messages').classList.add('hidden');
}

function showChatMessages(messages) {
  document.getElementById('chat-empty-state').classList.add('hidden');
  const container = document.getElementById('chat-messages');
  container.classList.remove('hidden');
  renderChatMessages(messages);
}

function renderChatMessages(messages) {
  const container = document.getElementById('chat-messages');
  container.innerHTML = '';

  if (messages.length === 0) {
    document.getElementById('chat-empty-state').classList.add('hidden');
    container.classList.remove('hidden');
    return;
  }

  document.getElementById('chat-empty-state').classList.add('hidden');
  container.classList.remove('hidden');

  for (const msg of messages) {
    let docRefs = null;
    try { docRefs = msg.doc_refs ? JSON.parse(msg.doc_refs) : null; } catch (_) {}
    let web = null;
    try { web = msg.web_refs ? JSON.parse(msg.web_refs) : null; } catch (_) {}
    appendMessageToUI(msg.role, msg.content, msg.role === 'assistant' ? docRefs : null, web);
  }

  container.scrollTop = container.scrollHeight;
  hydrateDocCards().then(() => { container.scrollTop = container.scrollHeight; }).catch(() => {});
}

// Answers of the model contain a little Markdown (bold, lists, tables). Only this small
// subset is rendered here; the text is fully escaped beforehand, so no HTML from
// a document can get into the page.
function mdToHtml(text) {
  const inline = (s) => s
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?![*\w])/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
  const out = [];
  let list = null;
  const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
  const lines = escHtml(String(text || '')).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    let m;
    // Table: a head row, a row of dashes, then the rows
    if (/^\s*\|.*\|$/.test(line) && /^\s*\|[\s:|-]*-[\s:|-]*\|\s*$/.test(lines[i + 1] || '')) {
      close();
      const cells = (l, tag) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => `<${tag}>${inline(c.trim())}</${tag}>`).join('');
      const rows = [];
      const head = cells(line, 'th');
      for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]); i++) rows.push(`<tr>${cells(lines[i], 'td')}</tr>`);
      i--;
      out.push(`<div class="md-table"><table><tr>${head}</tr>${rows.join('')}</table></div>`);
      continue;
    }
    if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) {
      if (list !== 'ul') { close(); out.push('<ul>'); list = 'ul'; }
      out.push(`<li>${inline(m[1])}</li>`);
    } else if ((m = line.match(/^\s*(\d+)[.)]\s+(.*)$/))) {
      if (list !== 'ol') { close(); out.push('<ol>'); list = 'ol'; }
      out.push(`<li value="${m[1]}">${inline(m[2])}</li>`);
    } else if ((m = line.match(/^#{1,4}\s+(.*)$/))) {
      close();
      out.push(`<div class="md-h">${inline(m[1])}</div>`);
    } else if (!line.trim()) {
      close();
      out.push('<div class="md-gap"></div>');
    } else {
      close();
      out.push(`<div>${inline(line)}</div>`);
    }
  }
  close();
  return out.join('');
}

function setBubbleContent(bubble, role, content) {
  if (role === 'assistant') bubble.innerHTML = mdToHtml(content);
  else bubble.textContent = content;
}

// Source numbers in the answer ("[W1]", "[W1, W3]") become small links to the page
function linkWebRefs(bubble, web) {
  const byN = new Map((web.sources || []).map((s) => [s.n, s]));
  bubble.innerHTML = bubble.innerHTML.replace(/\[(W\d+(?:\s*[,;]\s*W\d+)*)\]/g, (m, list) => {
    const refs = list.match(/\d+/g).map(Number).filter((n) => byN.has(n));
    if (!refs.length) return m;
    return refs.map((n) => `<button type="button" class="chat-web-ref" data-n="${n}" title="${escHtml(byN.get(n).title)}">${n}</button>`).join('');
  });
  for (const btn of bubble.querySelectorAll('.chat-web-ref')) {
    btn.addEventListener('click', () => window.vault.openExternal(byN.get(Number(btn.dataset.n)).url));
  }
}

// Below an answer: what was searched on the web and which pages were read
function renderWebSources(msgEl, web) {
  const box = document.createElement('div');
  box.className = 'chat-web';
  for (const q of web.queries || []) {
    const el = document.createElement('span');
    el.className = 'chat-web-query';
    el.title = t('web.query');
    el.textContent = q;
    box.appendChild(el);
  }
  for (const s of web.sources || []) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'chat-web-source';
    el.title = s.url;
    el.innerHTML = `<span class="chat-web-ref">${Number(s.n)}</span><span class="chat-web-title">${escHtml(s.title)}</span><span class="chat-web-host">${escHtml(s.host)}</span>`;
    el.addEventListener('click', () => window.vault.openExternal(s.url));
    box.appendChild(el);
  }
  if (web.error) {
    const el = document.createElement('div');
    el.className = 'chat-web-error';
    el.textContent = t('web.error.' + web.error);
    box.appendChild(el);
  }
  if (box.children.length) msgEl.appendChild(box);
}

function appendMessageToUI(role, content, docIds, web) {
  const container = document.getElementById('chat-messages');
  const div = document.createElement('div');
  div.className = `chat-msg chat-msg-${role}`;

  const bubble = document.createElement('div');
  bubble.className = 'chat-bubble';
  setBubbleContent(bubble, role, content);
  div.appendChild(bubble);

  container.appendChild(div);

  // Document cards below assistant messages
  if (role === 'assistant' && docIds && docIds.length > 0) {
    const refsEl = document.createElement('div');
    refsEl.className = 'chat-doc-refs';
    refsEl.dataset.ids = JSON.stringify(docIds);
    div.appendChild(refsEl);
  }
  if (role === 'assistant' && web) {
    linkWebRefs(bubble, web);
    renderWebSources(div, web);
  }

  container.scrollTop = container.scrollHeight;
  return div;
}

function renderDocCardsInMessage(msgEl, docs) {
  const refsEl = msgEl.querySelector('.chat-doc-refs');
  if (!refsEl || !docs || docs.length === 0) return;
  refsEl.innerHTML = '';

  for (const doc of docs) {
    const card = document.createElement('div');
    card.className = 'chat-doc-card';
    card.innerHTML = `
      <div class="chat-doc-card-info">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
          <polyline points="14 2 14 8 20 8"/>
        </svg>
        <div>
          <div class="chat-doc-card-title">${escHtml(doc.doc_type || doc.original_filename || '')}</div>
          <div class="chat-doc-card-meta">${escHtml(doc.institution || '')}${doc.doc_date ? ' · ' + doc.doc_date.slice(0, 10) : ''}</div>
        </div>
      </div>
      <button class="chat-doc-open btn-secondary btn-sm" title="${escHtml(t('app.common.openDocument'))}">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
          <polyline points="15 3 21 3 21 9"/>
          <line x1="10" y1="14" x2="21" y2="3"/>
        </svg>
        ${t('app.common.open')}
      </button>
    `;
    card.querySelector('.chat-doc-open').addEventListener('click', () => {
      window.vault.openDocument(doc.stored_path || doc.storedPath);
    });
    refsEl.appendChild(card);
  }
}

// When a saved chat is opened: load the document cards of the answers
// (only the IDs are stored)
async function hydrateDocCards() {
  const container = document.getElementById('chat-messages');
  const refs = [...container.querySelectorAll('.chat-doc-refs')].filter((el) => !el.children.length);
  const ids = [...new Set(refs.flatMap((el) => JSON.parse(el.dataset.ids || '[]')))];
  if (!ids.length) return;
  const docs = await window.vault.getDocumentsByIds(ids);
  const byId = new Map(docs.map((d) => [d.id, d]));
  for (const el of refs) {
    const mine = JSON.parse(el.dataset.ids || '[]').map((id) => byId.get(id)).filter(Boolean);
    if (mine.length) renderDocCardsInMessage(el.parentElement, mine);
    else el.remove(); // documents deleted in the meantime
  }
}

// What the pending answer is doing right now, as a short word next to the dots
function updateChatWaitLabel() {
  const p = state.chatPending;
  if (!p || p.text) return;
  const label = p.el.querySelector('.chat-wait-label');
  if (!label) return;
  label.textContent = state.llm?.state === 'loading' ? t('app.chat.wait.loading')
    : p.stage === 'answer' ? t('app.chat.wait.reading')
    : p.stage === 'web' ? t('app.chat.wait.web') : t('app.chat.wait.searching');
}

// The answer grows while the model is writing
function onChatProgress({ chatId, stage, delta }) {
  const p = state.chatPending;
  if (!p || p.chatId !== chatId) return;
  if (stage) { p.stage = stage; updateChatWaitLabel(); }
  if (!delta) return;
  p.text += delta;
  if (p.frame) return;
  p.frame = requestAnimationFrame(() => {
    p.frame = 0;
    if (state.chatPending !== p || !p.el.isConnected) return;
    const container = document.getElementById('chat-messages');
    const pinned = container.scrollHeight - container.scrollTop - container.clientHeight < 60;
    const bubble = p.el.querySelector('.chat-bubble');
    bubble.classList.remove('chat-loading');
    bubble.innerHTML = mdToHtml(p.text);
    // Follow along only if the user is not reading further up
    if (pinned) container.scrollTop = container.scrollHeight;
  });
}

async function sendChatMessage() {
  if (state.chatPending) return;
  const input = document.getElementById('chat-input');
  const message = input.value.trim();
  if (!message) return;

  // Create a chat if none is active yet
  if (!state.activeChatId) {
    const result = await window.vault.chatCreate(t('chat.new'));
    state.activeChatId = result.id;
    state.chatHistory = [];
    await loadChatList();
  }
  const chatId = state.activeChatId;

  input.value = '';
  input.style.height = 'auto';
  document.getElementById('btn-chat-send').disabled = true;

  // Show the message in the UI right away
  const container = document.getElementById('chat-messages');
  document.getElementById('chat-empty-state').classList.add('hidden');
  container.classList.remove('hidden');
  appendMessageToUI('user', message, null);

  // Placeholder of the answer: dots and a word about the progress; it turns into
  // the answer with the first piece of text
  const el = document.createElement('div');
  el.className = 'chat-msg chat-msg-assistant';
  el.innerHTML = `<div class="chat-bubble chat-loading"><span></span><span></span><span></span><em class="chat-wait-label"></em></div>`;
  container.appendChild(el);
  container.scrollTop = container.scrollHeight;

  const pending = { chatId, el, text: '', stage: 'search', frame: 0 };
  state.chatPending = pending;
  updateChatWaitLabel();
  updateLangSwitch();

  let result;
  try {
    result = await window.vault.chatSend(chatId, message, state.chatHistory, state.chatWeb);
  } catch (err) {
    result = { success: false, error: err.message };
  }
  if (pending.frame) cancelAnimationFrame(pending.frame);
  state.chatPending = null;
  updateLangSwitch();

  // Switched to another chat in the meantime: the answer is saved and shows up
  // there when it is opened again
  const stillHere = state.activeChatId === chatId && el.isConnected;
  if (stillHere) {
    el.remove();
    if (result.success) {
      state.chatHistory.push({ role: 'user', content: message });
      state.chatHistory.push({ role: 'assistant', content: result.text });
      const msgEl = appendMessageToUI('assistant', result.text, result.docs?.map(d => d.id), result.web);
      if (result.docs?.length > 0) renderDocCardsInMessage(msgEl, result.docs);
    } else {
      const errEl = appendMessageToUI('assistant', result.error || t('app.chat.unknownError'), null);
      errEl.classList.add('chat-msg-error');
      // Put the question back into the field so that it need not be typed again
      if (!input.value) input.value = message;
    }
  }
  // Refresh the chat list (the title may have changed)
  if (result.success) await loadChatList();

  document.getElementById('btn-chat-send').disabled = false;
  if (stillHere) input.focus();
}
