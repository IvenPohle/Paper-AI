// splitService.js — splits a scanned stack into separate documents.
//
// The model gets the beginning and the end of every page and decides per page
// whether a new document starts there. The result is a list of page ranges;
// cutting the PDF itself is done by splitPdf() with pdf-lib.

const fs = require('fs');
const path = require('path');
const { PDFDocument } = require('pdf-lib');
const llamaService = require('./llamaService');
const prompts = require('./prompts');
const i18n = require('./i18n');

const WINDOW = 24;        // pages per request
const SURE = 0.7;         // below this a split point counts as uncertain

function pagePreview(text, p) {
  const t = String(text || '').trim();
  if (!t) return p.emptyPage;
  if (t.length <= 1100) return t;
  return t.slice(0, 800) + '\n[...]\n' + t.slice(-300);
}

function buildPrompt(pages, offset, contextPage, p) {
  const parts = [];
  if (contextPage) {
    parts.push(`${p.contextHeader(offset)}\n${pagePreview(contextPage.text, p)}`);
  }
  pages.forEach((page, i) => {
    parts.push(`${p.pageHeader(offset + 1 + i)}\n${pagePreview(page.text, p)}`);
  });
  return `${parts.join('\n\n')}\n\n${p.task({ first: offset + 1, last: offset + pages.length, hasContext: !!contextPage })}`;
}

// Exactly one entry per rated page: the grammar lets the model neither skip pages
// nor invent additional ones.
function schemaFor(count, keys) {
  return {
    type: 'object',
    properties: {
      [keys.list]: {
        type: 'array',
        minItems: count,
        maxItems: count,
        items: {
          type: 'object',
          properties: {
            [keys.page]: { type: 'integer' },
            [keys.isNew]: { type: 'boolean' },
            [keys.confidence]: { type: 'number' }
          },
          required: [keys.page, keys.isNew, keys.confidence],
          additionalProperties: false
        }
      }
    },
    required: [keys.list],
    additionalProperties: false
  };
}

// pages: [{ text }]  ->  { groups: [[0,1],[2],[3,4,5]], uncertain: [page numbers from 1] }
async function findDocuments(pages) {
  if (pages.length <= 1) return { groups: [pages.map((_, i) => i)], uncertain: [] };

  const p = prompts.get().split;
  const keys = p.keys;
  const starts = new Array(pages.length).fill(false);
  const sure = new Array(pages.length).fill(1);
  starts[0] = true;

  for (let offset = 0; offset < pages.length; offset += WINDOW) {
    const slice = pages.slice(offset, offset + WINDOW);
    const contextPage = offset > 0 ? pages[offset - 1] : null;
    const res = await llamaService.chatJson([
      { role: 'system', content: p.system },
      { role: 'user', content: buildPrompt(slice, offset, contextPage, p) }
    ], schemaFor(slice.length, keys), { maxTokens: 60 + slice.length * 40, label: `Split ${offset + 1}-${offset + slice.length}` });

    // Pages without a usable answer count as uncertain
    const answered = new Set();
    for (const v of res[keys.list] || []) {
      const idx = Number(v[keys.page]) - 1;
      if (!Number.isInteger(idx) || idx < offset || idx >= offset + slice.length) continue;
      answered.add(idx);
      if (idx === 0) continue; // the first page always starts a document
      // Empty pages never start a document (back sides from the scanner)
      const blank = !String(pages[idx].text || '').trim();
      starts[idx] = !blank && v[keys.isNew] === true;
      sure[idx] = blank ? 1 : Math.max(0, Math.min(1, Number(v[keys.confidence]) || 0));
    }
    for (let idx = Math.max(1, offset); idx < offset + slice.length; idx++) {
      if (!answered.has(idx) && String(pages[idx].text || '').trim()) sure[idx] = 0;
    }
  }

  const groups = [];
  starts.forEach((isStart, i) => {
    if (isStart || groups.length === 0) groups.push([i]);
    else groups[groups.length - 1].push(i);
  });
  const uncertain = sure.map((s, i) => (s < SURE ? i + 1 : 0)).filter(Boolean);
  return { groups, uncertain };
}

// Writes one PDF per page group into outDir. Returns the file paths.
async function splitPdf(pdfPath, groups, outDir, baseName) {
  const src = await PDFDocument.load(fs.readFileSync(pdfPath), { ignoreEncryption: true });
  fs.mkdirSync(outDir, { recursive: true });
  const files = [];
  for (let g = 0; g < groups.length; g++) {
    const doc = await PDFDocument.create();
    const copied = await doc.copyPages(src, groups[g]);
    copied.forEach((page) => doc.addPage(page));
    const name = i18n.t('split.part', { base: baseName, n: g + 1, total: groups.length });
    const file = path.join(outDir, `${name}.pdf`);
    fs.writeFileSync(file, await doc.save());
    files.push(file);
  }
  return files;
}

module.exports = { findDocuments, splitPdf };
