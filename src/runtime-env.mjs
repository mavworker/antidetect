import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Environment plumbing that has to work identically in two very different
 * shapes: running from source (`node src/cli.mjs`) and running as a packaged
 * single executable (Node SEA), where there is no source tree on disk at all.
 */

const HERE = (() => {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    // Bundled CJS output has no import.meta.url; the executable's own directory
    // is the next best anchor.
    return path.dirname(process.execPath);
  }
})();

export const isPackaged = !/^node(\.exe)?$/i.test(path.basename(process.execPath));

/**
 * Packaged: profiles live next to the exe in ./AntidetectData when that folder
 * is writable (portable mode, the whole thing can be moved on a USB stick),
 * otherwise in %LOCALAPPDATA%\Antidetect.
 */
function packagedRoot() {
  const portable = path.join(path.dirname(process.execPath), 'AntidetectData');
  try {
    const fs = process.getBuiltinModule('node:fs');
    fs.mkdirSync(portable, { recursive: true });
    fs.accessSync(portable, fs.constants.W_OK);
    return portable;
  } catch {
    return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Antidetect');
  }
}

export const DATA_ROOT = process.env.ANTIDETECT_HOME ?? (isPackaged ? packagedRoot() : path.resolve(HERE, '..'));

export const CLI_ENTRY = path.join(HERE, 'cli.mjs');

/**
 * How to spawn another copy of ourselves: the executable directly when
 * packaged, node + entry script when running from source.
 */
export function selfSpawn(args) {
  return isPackaged ? { file: process.execPath, args } : { file: process.execPath, args: [CLI_ENTRY, ...args] };
}

export function openInBrowser(url) {
  try {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    /* non-windows or blocked: the caller prints the URL anyway */
  }
}
