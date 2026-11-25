// Explicit, local recovery tool. Run inspect before restore; never used automatically.
import { readJsonState, restoreJsonState } from '../server/json-state-io.mjs';

const [action, kind, file] = process.argv.slice(2);
const validators = {
  runs: value => !!value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.runs),
  conversations: value => !!value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.sessions),
  'session-map': value => !!value && typeof value === 'object' && !Array.isArray(value),
};
if (!['inspect', 'restore'].includes(action) || !validators[kind] || !file) {
  console.error('Usage: node scripts/f05-recover-json.mjs inspect|restore runs|conversations|session-map /absolute/path.json');
  process.exitCode = 2;
} else if (!file.startsWith('/')) {
  console.error('An absolute path is required.');
  process.exitCode = 2;
} else {
  const validate = validators[kind];
  try {
    if (action === 'inspect') {
      for (const target of [file, `${file}.bak`]) {
        try {
          const missing = Symbol('missing');
          const value = readJsonState(target, { validate, initial: () => missing });
          console.log(`${target}: ${value === missing ? 'missing' : 'valid'}`);
        } catch (error) { console.log(`${target}: ${error.code || error.message}`); process.exitCode = 1; }
      }
    } else {
      const result = restoreJsonState(file, { validate });
      console.log(JSON.stringify(result));
    }
  } catch (error) {
    console.error(`${error.code || 'ERROR'}: ${error.message}`);
    process.exitCode = 1;
  }
}
