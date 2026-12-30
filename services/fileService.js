const path = require('path');
const fs = require('fs');
const i18n = require('./i18n');

const VAULT_ROOT = path.join(__dirname, '..', 'data', 'vault');

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function buildTargetDir(category, institution, date) {
  const year = date ? date.slice(0, 4) : i18n.t('doc.unknown');
  const safeCategory = safeName(category);
  const safeInstitution = safeName(institution);
  return path.join(VAULT_ROOT, safeCategory, safeInstitution, year);
}

function buildFilename(date, institution, docType, ext) {
  const safeDate = date || i18n.t('doc.unknown');
  const safeInst = safeName(institution);
  const safeType = safeName(docType);
  return `${safeDate}_${safeInst}_${safeType}${ext}`;
}

function safeName(str) {
  return (str || i18n.t('doc.unknown'))
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/\s+/g, '_')
    .trim()
    .slice(0, 40);
}

function uniquePath(targetDir, filename) {
  let target = path.join(targetDir, filename);
  if (!fs.existsSync(target)) return target;

  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  let counter = 1;
  while (fs.existsSync(target)) {
    target = path.join(targetDir, `${base}_${counter}${ext}`);
    counter++;
  }
  return target;
}

async function storeDocument(sourcePath, classification, rawText) {
  const { category, institution, docType, date, confidence } = classification;

  const ext = path.extname(sourcePath).toLowerCase();
  const targetDir = buildTargetDir(category, institution, date);
  const filename = buildFilename(date, institution, docType, ext);

  ensureDir(targetDir);

  const targetPath = uniquePath(targetDir, filename);
  fs.copyFileSync(sourcePath, targetPath);

  const relativePath = path.relative(VAULT_ROOT, targetPath);

  return {
    original_filename: path.basename(sourcePath),
    stored_path: targetPath,
    relative_path: relativePath,
    category,
    institution,
    doc_type: docType,
    doc_date: date,
    raw_text: rawText,
    confidence
  };
}

// Remove empty parent folders up to the vault root (year → institution → category)
function removeEmptyDirs(dir) {
  while (dir !== VAULT_ROOT && dir.startsWith(VAULT_ROOT)) {
    try {
      if (fs.readdirSync(dir).length > 0) break;
      fs.rmdirSync(dir);
      dir = path.dirname(dir);
    } catch (_) { break; }
  }
}

// Moves a filed file to the place that matches the (corrected)
// metadata. Returns: the new path, or null if nothing changes.
function relocate(storedPath, { category, institution, doc_type, doc_date }) {
  if (!storedPath || !fs.existsSync(storedPath)) return null;
  const ext = path.extname(storedPath).toLowerCase();
  const targetDir = buildTargetDir(category, institution, doc_date);
  const filename = buildFilename(doc_date, institution, doc_type, ext);
  if (path.resolve(path.join(targetDir, filename)) === path.resolve(storedPath)) return null;

  ensureDir(targetDir);
  const targetPath = uniquePath(targetDir, filename);
  fs.renameSync(storedPath, targetPath);
  removeEmptyDirs(path.dirname(storedPath));
  return { stored_path: targetPath, relative_path: path.relative(VAULT_ROOT, targetPath) };
}

function getVaultRoot() {
  return VAULT_ROOT;
}

module.exports = { storeDocument, relocate, removeEmptyDirs, getVaultRoot };
