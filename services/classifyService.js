const llamaService = require('./llamaService');
const docPrompt = require('./docPrompt');
const prompts = require('./prompts');
const i18n = require('./i18n');
const { NO_TEXT, EXTRACTION_FAILED } = require('./markers');

// The field names depend on the prompt language; the order is the order in which
// the model fills them in.
function schemaFor(keys) {
  const fields = [keys.category, keys.institution, keys.docType, keys.date, keys.confidence];
  const properties = {};
  for (const f of fields) properties[f] = { type: f === keys.confidence ? 'number' : 'string' };
  return { type: 'object', properties, required: fields, additionalProperties: false };
}

function fallback(confidence, docType) {
  return {
    category: i18n.t('doc.category.other'),
    institution: i18n.t('doc.unknown'),
    docType,
    date: null,
    confidence
  };
}

// Returns { category, institution, docType, date, confidence }.
// opts.strict: rethrow model errors instead of answering "Other"
// (inbox folder: better to retry later than to file a document wrongly).
async function classify(rawText, filePath, opts = {}) {
  const textTrimmed = (rawText || '').trim();

  if (!textTrimmed || textTrimmed === NO_TEXT || textTrimmed.startsWith(EXTRACTION_FAILED)) {
    return fallback(0.1, i18n.t('doc.unknown'));
  }

  try {
    const { task, keys } = prompts.get().classify;
    const json = await llamaService.chatJson(docPrompt.messages(textTrimmed, task), schemaFor(keys),
      { maxTokens: 400, label: 'Classification' });

    return {
      category: sanitize(json[keys.category]) || i18n.t('doc.category.other'),
      institution: sanitize(json[keys.institution]) || i18n.t('doc.unknown'),
      docType: sanitize(json[keys.docType]) || i18n.t('doc.type.document'),
      date: validateDate(json[keys.date]),
      confidence: clamp(parseFloat(json[keys.confidence]), 0, 1)
    };
  } catch (e) {
    console.error('[Classify] Failed:', e.message);
    if (opts.strict) throw e;
    return fallback(0.0, i18n.t('doc.type.document'));
  }
}

function sanitize(str) {
  if (!str || typeof str !== 'string') return '';
  return str.replace(/[<>:"/\\|?*]/g, '').trim().slice(0, 50);
}

function validateDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return plausible(dateStr);
  // German format DD.MM.YYYY
  const de = dateStr.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (de) return plausible(`${de[3]}-${de[2].padStart(2, '0')}-${de[1].padStart(2, '0')}`);
  const d = new Date(dateStr);
  if (!isNaN(d.getTime())) return plausible(d.toISOString().slice(0, 10));
  return null;
}

// A date like 2026-13-45 or from the year 0202 would mess up the vault (folders by
// year) and the sort order.
function plausible(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  if (isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return null;
  const year = d.getUTCFullYear();
  if (year < 1950 || year > new Date().getUTCFullYear() + 2) return null;
  return iso;
}

function clamp(val, min, max) {
  if (isNaN(val)) return 0.5;
  return Math.min(Math.max(val, min), max);
}

module.exports = { classify };
