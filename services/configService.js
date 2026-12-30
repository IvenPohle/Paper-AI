const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, '..', 'data', 'config.json');

// Keys from the Ollama era. They refer to Ollama model names that do not exist
// when running on llama.cpp, and are removed on first load.
const LEGACY_KEYS = ['vlModel', 'textModel'];

function getConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch (e) {
    console.error('[Config] Read failed:', e.message);
  }
  return {};
}

function writeConfig(config) {
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    // Write next to it first, then rename: a crash in the middle of writing
    // leaves the old file intact.
    const tmp = CONFIG_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf8');
    fs.renameSync(tmp, CONFIG_PATH);
    return true;
  } catch (e) {
    console.error('[Config] Save failed:', e.message);
    return false;
  }
}

// Always saves merged: fields the caller does not know about
// (web server port etc.) are kept.
function saveConfig(fields) {
  return writeConfig({ ...getConfig(), ...fields });
}

function migrate() {
  const config = getConfig();
  const stale = LEGACY_KEYS.filter((k) => k in config);
  if (stale.length === 0) return;
  for (const k of stale) delete config[k];
  writeConfig(config);
  console.log(`[Config] Ollama settings removed: ${stale.join(', ')}`);
}

module.exports = { getConfig, saveConfig, migrate };
