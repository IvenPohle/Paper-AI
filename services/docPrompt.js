// docPrompt.js — shared beginning of every request that evaluates one document.
//
// Classification and deadline extraction ask about the same text right after each
// other. If both requests start identically, character for character (system text,
// then the document), llama-server reads the document only once: for the second
// request it takes the beginning from its cache and only processes the task.
// That is why the task always comes AFTER the document.

const prompts = require('./prompts');

// Sender and date are usually at the top, signature and deadlines often at the end.
// For long documents the model therefore gets the beginning and the end.
function excerpt(text) {
  const t = String(text || '').trim();
  if (t.length <= 12000) return t;
  return t.slice(0, 8500) + '\n[...]\n' + t.slice(-3500);
}

function messages(text, task) {
  const p = prompts.get().doc;
  return [
    { role: 'system', content: p.system },
    { role: 'user', content: p.user(excerpt(text), task) }
  ];
}

module.exports = { excerpt, messages };
