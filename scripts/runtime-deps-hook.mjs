/**
 * Lightweight Node ESM resolution hook for root-level tests that import
 * Cortex server extensions (`server/extensions/*.js`) depending on packages
 * installed under `runtime/node_modules` (currently `typebox`).
 *
 * Used via `node --import ./scripts/runtime-deps-hook.mjs --test ...`.
 * Zero external dependencies and zero mutations to lockfiles or ~/.cortex.
 */
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPEBOX_BUILD_DIR = path.join(ROOT_DIR, 'runtime', 'node_modules', 'typebox', 'build');

function resolveTypebox(specifier) {
  if (specifier === 'typebox') {
    const entry = path.join(TYPEBOX_BUILD_DIR, 'index.mjs');
    return fs.existsSync(entry) ? pathToFileURL(entry).href : null;
  }
  if (specifier.startsWith('typebox/')) {
    const sub = specifier.slice('typebox/'.length);
    if (!sub || sub.includes('..') || path.isAbsolute(sub)) return null;
    const entry = path.join(TYPEBOX_BUILD_DIR, sub, 'index.mjs');
    return fs.existsSync(entry) ? pathToFileURL(entry).href : null;
  }
  return null;
}

if (typeof module.registerHooks === 'function') {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        const mapped = resolveTypebox(specifier);
        if (mapped) {
          return { shortCircuit: true, url: mapped };
        }
        // Browser modules use bundler-style local TS imports. Resolve only
        // repository src files when a Node regression imports those modules.
        if (error.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && context.parentURL?.startsWith(pathToFileURL(path.join(ROOT_DIR, 'src') + path.sep).href)) {
          const candidate = new URL(specifier + '.ts', context.parentURL);
          if (fs.existsSync(candidate)) return { shortCircuit: true, url: candidate.href };
        }
        throw error;
      }
    },
  });
}
