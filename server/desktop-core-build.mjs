import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export function desktopCoreBuild(directory, engineEntry) {
  const hash = createHash('sha256');
  for (const folder of [directory, path.join(directory, 'extensions')]) {
    let names;
    try { names = fs.readdirSync(folder, { withFileTypes: true }); }
    catch (error) {
      if (error.code !== 'ENOENT' || folder === directory) throw error;
      continue;
    }
    for (const entry of names.filter(({ name }) => /\.(mjs|js)$/.test(name)).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (!entry.isFile()) continue;
      hash.update(entry.name + '\0');
      hash.update(fs.readFileSync(path.join(folder, entry.name)));
      hash.update('\0');
    }
  }
  // The packaged manifest attests to the engine bundle and its runtime
  // dependencies. Include only its content hashes, not the staging date/path.
  try {
    const { output } = JSON.parse(fs.readFileSync(path.join(directory, 'desktop-build-manifest.json'), 'utf8'));
    hash.update(JSON.stringify(output));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (engineEntry && fs.existsSync(engineEntry)) hash.update(fs.readFileSync(engineEntry));
  }
  return hash.digest('hex');
}
