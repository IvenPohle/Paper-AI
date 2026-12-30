const path = require('path');
const fs = require('fs');
const os = require('os');
const llamaService = require('./llamaService');
const prompts = require('./prompts');
const i18n = require('./i18n');
const { NO_TEXT, EXTRACTION_FAILED } = require('./markers');

// Try to load pdf-parse (only a fallback now, if pdfjs/canvas are missing)
let pdfParse;
try { pdfParse = require('pdf-parse'); } catch (e) { pdfParse = null; }

// Try to load sharp (for downscaling images)
let sharp;
try { sharp = require('sharp'); } catch (e) { sharp = null; }

// Try to load pdfjs-dist + @napi-rs/canvas for scanned PDFs
let pdfjsLib = null;
let nativeCanvas = null;
try {
  const _warn = console.warn;
  console.warn = () => {}; // pdfjs-dist prints harmless canvas warnings while loading
  pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');
  console.warn = _warn;
  nativeCanvas = require('@napi-rs/canvas');
  console.log('[OCR] pdfjs-dist + @napi-rs/canvas loaded — scanned PDFs are supported');
} catch (_) {
  console.warn('[OCR] pdfjs-dist or @napi-rs/canvas not available — scanned PDFs are not supported');
}

// Qwen3.8 counts about one image token per 32x32 pixels: a page with an edge
// length of 1920 px stays at around 2500 tokens and is easy to read.
const MAX_IMAGE_DIMENSION = 1920;

// Unique names: inbox and manual import can run at the same time
let tmpCounter = 0;
function tmpFile(prefix, ext) {
  return path.join(os.tmpdir(), `${prefix}_${process.pid}_${Date.now()}_${++tmpCounter}.${ext}`);
}

// onProgress({ page, pages }) reports the progress for multi-page PDFs.
async function extract(filePath, onProgress = () => {}) {
  const ext = path.extname(filePath).toLowerCase();

  if (ext === '.pdf') {
    return await extractFromPDF(filePath, onProgress);
  } else if (['.jpg', '.jpeg', '.png'].includes(ext)) {
    return await extractFromImage(filePath);
  }

  throw new Error(i18n.t('ocr.unsupported', { ext }));
}

// Blank page (back side in double-sided scanning)? Then the model does not have to
// read it in the first place — that saves time, and a language model likes to
// invent text on blank pages. Deliberately cautious: only really clean, bright pages
// without dark spots count as blank; when in doubt, the model reads.
async function looksBlank(imagePath) {
  if (!sharp) return false;
  try {
    const { data, info } = await sharp(imagePath)
      .rotate().greyscale().resize(800, 800, { fit: 'inside' })
      .raw().toBuffer({ resolveWithObject: true });
    const w = info.width, h = info.height;
    // Skip the margin: scanners often cast shadows there
    const mx = Math.floor(w * 0.04), my = Math.floor(h * 0.04);
    let sum = 0, n = 0;
    for (let y = my; y < h - my; y += 4) {
      for (let x = mx; x < w - mx; x += 4) { sum += data[y * w + x]; n++; }
    }
    const paper = sum / n;
    if (paper < 150) return false; // photo or dark page: not blank
    let dark = 0;
    for (let y = my; y < h - my; y++) {
      for (let x = mx; x < w - mx; x++) {
        if (data[y * w + x] < paper - 70 && ++dark > 40) return false;
      }
    }
    return true;
  } catch (_) {
    return false;
  }
}

async function extractFromImage(imagePath) {
  if (await looksBlank(imagePath)) {
    console.log(`[OCR] ${path.basename(imagePath)}: blank page, skipped`);
    return NO_TEXT;
  }

  let processPath = imagePath;
  let tempFile = null;

  if (sharp) {
    try {
      const meta = await sharp(imagePath).metadata();
      const needsResize = (meta.width > MAX_IMAGE_DIMENSION || meta.height > MAX_IMAGE_DIMENSION);
      const rotated = meta.orientation && meta.orientation !== 1;
      const fileSizeMB = fs.statSync(imagePath).size / (1024 * 1024);

      if (needsResize || rotated || fileSizeMB > 5) {
        tempFile = tmpFile('vault_ocr', 'jpg');
        await sharp(imagePath)
          .rotate() // apply the EXIF orientation of phone photos
          .resize(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 95 })
          .toFile(tempFile);
        processPath = tempFile;
        console.log(`[OCR] Image prepared: ${meta.width}x${meta.height} -> max ${MAX_IMAGE_DIMENSION}px`);
      }
    } catch (e) {
      console.warn('[OCR] Image processing failed, using the original image:', e.message);
      processPath = imagePath;
    }
  }

  try {
    const ocr = prompts.get().ocr;
    const text = await llamaService.readImage(processPath, ocr.system, ocr.user);
    if (!text || !text.trim()) {
      console.warn('[OCR] Model returned an empty result');
      return NO_TEXT;
    }
    return text.trim() === ocr.noText ? NO_TEXT : text.trim();
  } finally {
    if (tempFile && fs.existsSync(tempFile)) {
      try { fs.unlinkSync(tempFile); } catch (_) {}
    }
  }
}

// CanvasFactory for pdfjs-dist — keeps pdfjs from calling require('canvas') internally
function makeCanvasFactory() {
  return {
    create(width, height) {
      const canvas = nativeCanvas.createCanvas(width, height);
      return { canvas, context: canvas.getContext('2d') };
    },
    reset(cc, width, height) {
      cc.canvas.width = width;
      cc.canvas.height = height;
    },
    destroy(cc) {
      cc.canvas.width = 0;
      cc.canvas.height = 0;
    }
  };
}

function loadPdf(pdfPath) {
  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const canvasFactory = makeCanvasFactory();
  return pdfjsLib.getDocument({
    data,
    canvasFactory,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0
  }).promise;
}

// Renders a PDF page as JPEG and reads it via OCR.
async function ocrPdfPage(page, pageNum) {
  // Longest edge at MAX_IMAGE_DIMENSION: sharp enough for small print,
  // without the model having to read needlessly many image tokens.
  const canvasFactory = makeCanvasFactory();
  const base = page.getViewport({ scale: 1.0 });
  const scale = MAX_IMAGE_DIMENSION / Math.max(base.width, base.height);
  const viewport = page.getViewport({ scale });

  const w = Math.floor(viewport.width);
  const h = Math.floor(viewport.height);
  const cc = canvasFactory.create(w, h);
  cc.context.fillStyle = '#ffffff';
  cc.context.fillRect(0, 0, w, h);

  await page.render({ canvasContext: cc.context, viewport }).promise;

  const tmpImg = tmpFile(`vault_scan_p${pageNum}`, 'jpg');
  fs.writeFileSync(tmpImg, cc.canvas.toBuffer('image/jpeg', 92));
  canvasFactory.destroy(cc);

  try {
    return await extractFromImage(tmpImg);
  } finally {
    try { fs.unlinkSync(tmpImg); } catch (_) {}
  }
}

// Text layer of a PDF page (text PDFs or searchable scans), lines preserved.
async function pageTextLayer(page) {
  const content = await page.getTextContent();
  return content.items
    .map((it) => (it.str || '') + (it.hasEOL ? '\n' : ' '))
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

// Is there anything to see on the page at all (image of a scan, graphic)?
// A text PDF page without text and without an image is simply blank.
async function pageHasContent(page) {
  try {
    const ops = await page.getOperatorList();
    const OPS = pdfjsLib.OPS || {};
    const imageOps = [OPS.paintImageXObject, OPS.paintJpegXObject, OPS.paintInlineImageXObject,
      OPS.paintImageMaskXObject, OPS.paintImageXObjectRepeat].filter((v) => v !== undefined);
    if (ops.fnArray.some((fn) => imageOps.includes(fn))) return true;
    return ops.fnArray.length > 60; // many drawing commands: vector graphics or text as curves
  } catch (_) {
    return true; // when in doubt, have it read
  }
}

// Reads a document page by page. Where there is a usable text layer (text PDF,
// made searchable by the scanner), it is used, otherwise the model reads the
// page. Blank pages yield ''.
//   opts.onProgress({ page, pages })   report the progress
//   opts.resume  [{ text, source }]    pages already read in an earlier attempt
//   opts.onPage(pages)                 after each page read (for caching)
// Returns: [{ text, source: 'text' | 'ocr' }]
async function extractPages(filePath, opts = {}) {
  const onProgress = opts.onProgress || (() => {});
  const onPage = opts.onPage || (() => {});
  const ext = path.extname(filePath).toLowerCase();

  if (['.jpg', '.jpeg', '.png'].includes(ext)) {
    onProgress({ page: 1, pages: 1 });
    const text = await extractFromImage(filePath);
    return [{ text: text === NO_TEXT ? '' : text, source: 'ocr' }];
  }
  if (ext !== '.pdf') throw new Error(i18n.t('ocr.unsupported', { ext }));
  if (!pdfjsLib || !nativeCanvas) throw new Error(i18n.t('ocr.noRenderer'));

  const pdfDoc = await loadPdf(filePath);
  const pages = Array.isArray(opts.resume) ? opts.resume.slice(0, pdfDoc.numPages) : [];
  if (pages.length) console.log(`[PDF] ${path.basename(filePath)}: resuming at page ${pages.length + 1}`);

  for (let n = pages.length + 1; n <= pdfDoc.numPages; n++) {
    onProgress({ page: n, pages: pdfDoc.numPages });
    const page = await pdfDoc.getPage(n);
    let text = '';
    let source = 'text';
    try { text = await pageTextLayer(page); } catch (_) {}
    if (text.replace(/\s/g, '').length < 40 && await pageHasContent(page)) {
      source = 'ocr';
      const read = await ocrPdfPage(page, n);
      // Keep the few characters of the text layer in case the model reads nothing
      text = read === NO_TEXT ? text : read;
    }
    pages.push({ text, source });
    try { onPage(pages); } catch (_) {}
  }
  const ocrCount = pages.filter((p) => p.source === 'ocr').length;
  console.log(`[PDF] ${path.basename(filePath)}: ${pages.length} pages, ${ocrCount} read via OCR`);
  return pages;
}

function joinPages(pages) {
  const filled = pages.map((p, i) => ({ n: i + 1, text: String(p.text || '').trim() })).filter((p) => p.text);
  if (filled.length === 0) return '';
  if (pages.length === 1) return filled[0].text;
  return filled.map((p) => `--- ${i18n.t('ocr.page', { n: p.n })} ---\n${p.text}`).join('\n\n');
}

async function extractFromPDF(pdfPath, onProgress) {
  // Page by page: text layer where available, otherwise OCR. Also covers mixed PDFs
  // (part text, part scan).
  if (pdfjsLib && nativeCanvas) {
    try {
      const text = joinPages(await extractPages(pdfPath, { onProgress }));
      return text || NO_TEXT;
    } catch (e) {
      // Model not reachable: report it as an error instead of filing an empty document
      if (e.llm) throw e;
      console.warn('[PDF] Reading page by page failed:', e.message);
    }
  }

  // Fallback: only the text layer via pdf-parse
  if (pdfParse) {
    try {
      const data = await pdfParse(fs.readFileSync(pdfPath));
      const text = data.text?.trim();
      if (text && text.length > 20) return text;
    } catch (e) {
      console.warn('[PDF] pdf-parse failed:', e.message);
    }
  }

  return `${EXTRACTION_FAILED}: ${i18n.t('ocr.pdfFailed')}`;
}

module.exports = { extract, extractPages, joinPages, looksBlank };
