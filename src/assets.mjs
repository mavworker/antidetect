import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Text assets read from disk when running from source.
 *
 * The exe build (scripts/build-exe.mjs) replaces this whole module with one
 * that has the same exports as inlined string literals, so the packaged
 * executable needs no files next to it.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const getRuntimeJs = () => fs.readFileSync(path.join(HERE, 'inject', 'runtime.js'), 'utf8');
export const getIndexHtml = () => fs.readFileSync(path.join(HERE, 'ui', 'index.html'), 'utf8');
export const getSyncCaPem = () => {
  const p = path.join(HERE, 'sync-ca.pem');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
};
