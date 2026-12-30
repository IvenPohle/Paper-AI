const llamaService = require('./llamaService');
const docPrompt = require('./docPrompt');
const prompts = require('./prompts');

// The model picks the category from the words of the prompt language;
// "categories" maps them to the keys stored in the database.
function schemaFor(listKey, categories) {
  return {
    type: 'object',
    properties: {
      [listKey]: {
        type: 'array',
        maxItems: 12,
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            description: { type: 'string' },
            deadline_date: { type: 'string' },
            category: { type: 'string', enum: Object.keys(categories) }
          },
          required: ['title', 'description', 'deadline_date', 'category'],
          additionalProperties: false
        }
      }
    },
    required: [listKey],
    additionalProperties: false
  };
}

// docInfo: { category, institution, doc_type, doc_date } of the stored document.
// The task comes after the document (see docPrompt.js): right after classifying the
// same text, the model does not have to read it again.
// opts.strict: rethrow model errors (the inbox folder retries later)
async function extractDeadlines(rawText, docInfo, opts = {}) {
  if (!rawText || rawText.trim().length < 50) return [];
  const info = docInfo || {};

  try {
    const { task, listKey, categories } = prompts.get().deadlines;
    const prompt = task({
      today: new Date().toISOString().slice(0, 10),
      category: info.category || '',
      institution: info.institution || '',
      docType: info.doc_type || '',
      docDate: info.doc_date || ''
    });
    const result = await llamaService.chatJson(docPrompt.messages(rawText, prompt), schemaFor(listKey, categories),
      { maxTokens: 1500, label: 'Deadlines' });

    const arr = Array.isArray(result) ? result : result[listKey];
    if (!Array.isArray(arr)) return [];

    return arr
      .filter(d => d && typeof d.title === 'string' && d.title.trim())
      .map(d => ({
        title: d.title.trim().slice(0, 200),
        description: d.description ? String(d.description).trim().slice(0, 500) : null,
        deadline_date: d.deadline_date && /^\d{4}-\d{2}-\d{2}$/.test(d.deadline_date) && !isNaN(new Date(d.deadline_date).getTime())
          ? d.deadline_date : null,
        category: categories[d.category] || 'other'
      }));
  } catch (e) {
    console.error('[Deadlines] Extraction failed:', e.message);
    if (opts.strict && e.llm) throw e;
    return [];
  }
}

module.exports = { extractDeadlines };
