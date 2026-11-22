import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { DATA_ROOT } from './runtime-env.mjs';
import { CHROME_MAJORS } from './fingerprint.mjs';

export const KERNELS_DIR = path.join(DATA_ROOT, 'kernels');

const CHROMIUM_DASH_API = 'https://chromiumdash.appspot.com/fetch_releases?channel=Stable&platform=Windows&num=140';
const SNAPSHOT_LIST_API = 'https://storage.googleapis.com/storage/v1/b/chromium-browser-snapshots/o';
const SNAPSHOT_DL_BASE = 'https://storage.googleapis.com/chromium-browser-snapshots';

let catalogCache = { at: 0, byMajor: null };
/** @type {Map<number, { major: number, phase: string, percent: number, downloadedMB: number, totalMB: number, error: string|null }>} */
const activeDownloads = new Map();

function snapshotPlatform() {
  if (process.platform === 'win32') return process.arch === 'ia32' ? 'Win' : 'Win_x64';
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'Mac_Arm' : 'Mac';
  return 'Linux_x64';
}

function snapshotZipName() {
  if (process.platform === 'win32') return 'chrome-win.zip';
  if (process.platform === 'darwin') return 'chrome-mac.zip';
  return 'chrome-linux.zip';
}

function findExeInDir(dir) {
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(dir, 'chrome.exe'),
          path.join(dir, 'chrome-win', 'chrome.exe'),
          path.join(dir, 'chrome-win64', 'chrome.exe'),
          path.join(dir, 'chrome-win32', 'chrome.exe'),
          path.join(dir, 'Application', 'chrome.exe'),
        ]
      : process.platform === 'darwin'
        ? [
            path.join(dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
            path.join(dir, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
          ]
        : [
            path.join(dir, 'chrome-linux', 'chrome'),
            path.join(dir, 'chrome-linux64', 'chrome'),
            path.join(dir, 'chrome'),
          ];

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function readMeta(dir) {
  const metaFile = path.join(dir, 'meta.json');
  if (!fs.existsSync(metaFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  } catch {
    return null;
  }
}

function readVersionFromDir(dir, exe) {
  const m = readMeta(dir);
  if (m?.version) return m.version;
  try {
    const exeDir = path.dirname(exe);
    const vers = fs
      .readdirSync(exeDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(e.name))
      .map((e) => e.name)
      .sort();
    if (vers.length) return vers[vers.length - 1];
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Lists all locally installed portable browser kernels under DATA_ROOT/kernels.
 */
export function listInstalledKernels() {
  if (!fs.existsSync(KERNELS_DIR)) return [];
  const out = [];
  for (const entry of fs.readdirSync(KERNELS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const m = /(?:^|-)(\d{3})$/.exec(entry.name);
    const dir = path.join(KERNELS_DIR, entry.name);
    const exe = findExeInDir(dir);
    if (!exe) continue;
    const meta = readMeta(dir);
    const version = readVersionFromDir(dir, exe);
    const major = version ? Number(version.split('.')[0]) : m ? Number(m[1]) : null;
    if (!major) continue;
    const kind = meta?.kind || (exe.includes('chrome-win64') ? 'cft' : 'chromium');
    out.push({
      major,
      version: version || `${major}.0.0.0`,
      exe,
      dir,
      kind,
      channel: 'chrome',
      label: kind === 'cft' ? `Chrome ${major} (Testing)` : `Chromium ${major} (чистое ядро)`,
      source: 'kernel',
    });
  }
  out.sort((a, b) => b.major - a.major);
  return out;
}

export function findInstalledKernel(major) {
  const target = Number(major);
  if (!target) return null;
  return listInstalledKernels().find((k) => k.major === target) ?? null;
}

/**
 * Resolves the exact clean Chromium snapshot build URL for each Chrome major
 * (150-157) using ChromiumDash branch positions + Google's official
 * `chromium-browser-snapshots` bucket.
 *
 * Unlike Chrome for Testing, clean Chromium builds have NO "for automated
 * testing" banner and NO "T" testing icon.
 */
export async function fetchKernelCatalog({ force = false } = {}) {
  const now = Date.now();
  if (!force && catalogCache.byMajor && now - catalogCache.at < 10 * 60 * 1000) {
    return catalogCache.byMajor;
  }

  const res = await fetch(CHROMIUM_DASH_API, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`ChromiumDash HTTP ${res.status}`);
  const releases = await res.json();
  const wanted = new Set(CHROME_MAJORS);
  const byMajor = {};

  for (const r of releases || []) {
    const major = Number(String(r.version || '').split('.')[0]);
    if (!wanted.has(major) || byMajor[major]) continue;
    if (!r.chromium_main_branch_position) continue;
    byMajor[major] = {
      major,
      version: r.version,
      branchPos: Number(r.chromium_main_branch_position),
      url: null,
      kind: 'chromium',
    };
  }

  catalogCache = { at: now, byMajor };
  return byMajor;
}

async function resolveSnapshotUrl(branchPos) {
  const plat = snapshotPlatform();
  const zip = snapshotZipName();
  const prefix = String(branchPos).slice(0, 5);
  const listUrl = `${SNAPSHOT_LIST_API}?prefix=${plat}/${prefix}&delimiter=/&maxResults=100`;
  const list = await fetch(listUrl, { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
  const revs = (list.prefixes || [])
    .map((p) => Number(p.split('/')[1]))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => Math.abs(a - branchPos) - Math.abs(b - branchPos));

  for (const rev of revs.slice(0, 6)) {
    const url = `${SNAPSHOT_DL_BASE}/${plat}/${rev}/${zip}`;
    const head = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (head?.ok) return { url, rev };
  }
  throw new Error(`не найден чистый снапшот Chromium около ревизии ${branchPos}`);
}

export function getDownloadStates() {
  return Object.fromEntries(activeDownloads.entries());
}

function extractZip(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true });
    execFile('tar.exe', ['-xf', zipPath, '-C', destDir], { windowsHide: true }, (err) => {
      if (!err) return resolve();
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
        ],
        { windowsHide: true },
        (psErr) => {
          if (psErr) reject(new Error(`распаковка не удалась: ${psErr.message}`));
          else resolve();
        }
      );
    });
  });
}

/**
 * Downloads and extracts a clean official Chromium build (no "for Testing"
 * banner, no "T" badge) for the requested major version (150-157).
 */
export async function installKernel(major) {
  const numMajor = Number(major);
  if (!CHROME_MAJORS.includes(numMajor)) {
    throw new Error(`поддерживаются ядра ${CHROME_MAJORS[0]}–${CHROME_MAJORS.at(-1)}`);
  }
  if (activeDownloads.has(numMajor)) {
    return activeDownloads.get(numMajor);
  }

  const state = {
    major: numMajor,
    phase: 'поиск чистого ядра',
    percent: 0,
    downloadedMB: 0,
    totalMB: 0,
    error: null,
  };
  activeDownloads.set(numMajor, state);

  (async () => {
    const tmpZip = path.join(KERNELS_DIR, `.tmp-chrome-${numMajor}.zip`);
    const targetDir = path.join(KERNELS_DIR, `chrome-${numMajor}`);
    try {
      fs.mkdirSync(KERNELS_DIR, { recursive: true });
      const catalog = await fetchKernelCatalog();
      const entry = catalog[numMajor];
      if (!entry) throw new Error(`версия ${numMajor} не найдена в ChromiumDash`);

      const { url, rev } = await resolveSnapshotUrl(entry.branchPos);
      state.phase = `скачивание Chromium ${entry.version} (r${rev})`;
      const res = await fetch(url);
      if (!res.ok || !res.body) throw new Error(`ошибка загрузки HTTP ${res.status}`);

      const totalBytes = Number(res.headers.get('content-length')) || 0;
      state.totalMB = totalBytes ? +(totalBytes / (1024 * 1024)).toFixed(1) : 0;

      let downloaded = 0;
      const fileStream = fs.createWriteStream(tmpZip);
      const nodeReadable = Readable.fromWeb(res.body);
      nodeReadable.on('data', (chunk) => {
        downloaded += chunk.length;
        state.downloadedMB = +(downloaded / (1024 * 1024)).toFixed(1);
        if (totalBytes > 0) {
          state.percent = Math.min(99, Math.round((downloaded / totalBytes) * 100));
        }
      });
      await pipeline(nodeReadable, fileStream);

      state.phase = 'распаковка';
      state.percent = 99;
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
      await extractZip(tmpZip, targetDir);

      const exe = findExeInDir(targetDir);
      if (!exe) throw new Error('после распаковки не найден chrome.exe');

      fs.writeFileSync(
        path.join(targetDir, 'meta.json'),
        JSON.stringify(
          { major: numMajor, version: entry.version, rev, kind: 'chromium', exe, installedAt: new Date().toISOString() },
          null,
          2
        ),
        'utf8'
      );
      state.phase = 'готово';
      state.percent = 100;
      setTimeout(() => activeDownloads.delete(numMajor), 2500);
    } catch (err) {
      state.phase = 'ошибка';
      state.error = err.message;
      setTimeout(() => activeDownloads.delete(numMajor), 8000);
    } finally {
      try {
        fs.rmSync(tmpZip, { force: true });
      } catch {
        /* ignore */
      }
    }
  })();

  return state;
}

export function removeKernel(major) {
  const numMajor = Number(major);
  const found = findInstalledKernel(numMajor);
  if (!found) throw new Error(`ядро Chrome ${numMajor} не установлено`);
  const resolved = path.resolve(found.dir);
  const root = path.resolve(KERNELS_DIR);
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error('отказ: путь вне папки kernels');
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  return { ok: true, major: numMajor };
}
