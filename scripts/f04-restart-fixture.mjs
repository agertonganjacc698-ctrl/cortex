// Isolated process used by test-f04-chat-save.mjs; no real browser storage.
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
const raw = fs.readFileSync(0, 'utf8');
const values = new Map([['cortex-chat-clean-v4', raw]]);
const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: (key) => values.delete(key) };
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: undefined });
globalThis.window = Object.assign(new EventTarget(), { localStorage: storage, sessionStorage: storage, location: { href: 'http://localhost:1420/', origin: 'http://localhost:1420' }, setTimeout, clearTimeout });
globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL?.startsWith('file:')) {
      const filename = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier + '.ts');
      if (fs.existsSync(filename)) return { url: pathToFileURL(filename).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith('file:') && /\.tsx?$/.test(url)) {
      const filename = fileURLToPath(url);
      let source = fs.readFileSync(filename, 'utf8').replaceAll('import.meta.env.DEV', 'true');
      return { format: 'module', source: ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText, shortCircuit: true };
    }
    return next(url, context);
  },
});
const { useChatStore } = await import('../src/store/useChatStore.ts');
console.log(JSON.stringify(useChatStore.getState().sessions));
