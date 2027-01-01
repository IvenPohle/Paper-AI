const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vault', {
  // Interface language and its texts: { lang, locale, strings }
  i18n: ipcRenderer.sendSync('i18n-get'),

  // Window
  minimize: () => ipcRenderer.send('window-minimize'),
  maximize: () => ipcRenderer.send('window-maximize'),
  close: () => ipcRenderer.send('window-close'),
  onWindowState: (cb) => ipcRenderer.on('window-state', (_, state) => cb(state)),

  // Import
  importFiles: (paths) => ipcRenderer.invoke('import-files', paths),
  onImportProgress: (cb) => ipcRenderer.on('import-progress', (_, data) => cb(data)),
  removeImportProgress: () => ipcRenderer.removeAllListeners('import-progress'),
  openFileDialog: () => ipcRenderer.invoke('open-file-dialog'),
  openFolderDialog: () => ipcRenderer.invoke('open-folder-dialog'),

  // Manual
  manualAssign: (data) => ipcRenderer.invoke('manual-assign', data),

  // Data
  getDocuments: (filters) => ipcRenderer.invoke('get-documents', filters),
  getDocumentsByIds: (ids) => ipcRenderer.invoke('get-documents-by-ids', ids),
  getTree: () => ipcRenderer.invoke('get-tree'),
  searchDocuments: (query) => ipcRenderer.invoke('search-documents', query),
  getCategories: () => ipcRenderer.invoke('get-categories'),

  // Actions
  openDocument: (path) => ipcRenderer.invoke('open-document', path),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  deleteDocument: (id) => ipcRenderer.invoke('delete-document', id),
  updateDocument: (id, fields) => ipcRenderer.invoke('update-document', { id, fields }),
  confirmDocument: (id) => ipcRenderer.invoke('confirm-document', id),
  onDocumentsChanged: (cb) => ipcRenderer.on('documents-changed', () => cb()),

  // Inbox folder
  inboxStatus: () => ipcRenderer.invoke('inbox-status'),
  inboxOpenFolder: (sub) => ipcRenderer.invoke('inbox-open-folder', sub),
  inboxChooseFolder: () => ipcRenderer.invoke('inbox-choose-folder'),
  inboxProcessNow: () => ipcRenderer.invoke('inbox-process-now'),
  onInboxStatus: (cb) => ipcRenderer.on('inbox-status', (_, status) => cb(status)),

  // Deadlines
  getDeadlines: (filter) => ipcRenderer.invoke('get-deadlines', filter),
  getDeadlineCount: () => ipcRenderer.invoke('get-deadline-count'),
  addDeadline: (data) => ipcRenderer.invoke('add-deadline', data),
  updateDeadline: (id, fields) => ipcRenderer.invoke('update-deadline', { id, fields }),
  deleteDeadline: (id) => ipcRenderer.invoke('delete-deadline', id),
  extractDeadlines: (docId, docInfo) => ipcRenderer.invoke('extract-deadlines', { docId, docInfo }),

  // Local model (llama.cpp) / Settings
  llmStatus: () => ipcRenderer.invoke('llm-status'),
  llmModels: () => ipcRenderer.invoke('llm-models'),
  llmOpenFolder: () => ipcRenderer.invoke('llm-open-folder'),
  llmUnload: () => ipcRenderer.invoke('llm-unload'),
  onLlmState: (cb) => ipcRenderer.on('llm-state', (_, status) => cb(status)),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),

  // Chat
  chatList: () => ipcRenderer.invoke('chat-list'),
  chatCreate: (title) => ipcRenderer.invoke('chat-create', title),
  chatGetMessages: (chatId) => ipcRenderer.invoke('chat-get-messages', chatId),
  chatRename: (id, title) => ipcRenderer.invoke('chat-rename', { id, title }),
  chatDelete: (id) => ipcRenderer.invoke('chat-delete', id),
  chatSend: (chatId, message, history, web) => ipcRenderer.invoke('chat-send', { chatId, message, history, web }),
  onChatProgress: (cb) => ipcRenderer.on('chat-progress', (_, data) => cb(data)),

  // Mobile web server
  webserverGetSettings: () => ipcRenderer.invoke('webserver-get-settings'),
  webserverSaveSettings: (data) => ipcRenderer.invoke('webserver-save-settings', data),
  webserverStart: () => ipcRenderer.invoke('webserver-start'),
  webserverStop: () => ipcRenderer.invoke('webserver-stop'),
  webserverStatus: () => ipcRenderer.invoke('webserver-status')
});
