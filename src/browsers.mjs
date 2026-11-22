import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { findInstalledKernel, listInstalledKernels } from './kernels.mjs';

/**
 * Locates Chromium-family binaries already installed on the machine.
 *
 * Running the *real* browser binary is a hard requirement for a fingerprint
 * that survives scrutiny: a bundled/embedded runtime reports a different
 * build, a different set of fonts and a different GPU stack, and those are
 * exactly the signals that give "custom browsers" away.
 */
export function detectBrowsers() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
  const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';

  /** @type {{channel:string,label:string,exe:string}[]} */
  const candidates = [];

  if (process.platform === 'win32') {
    candidates.push(
      { channel: 'chrome', label: 'Google Chrome', exe: path.join(pf, 'Google/Chrome/Application/chrome.exe') },
      { channel: 'chrome', label: 'Google Chrome (x86)', exe: path.join(pf86, 'Google/Chrome/Application/chrome.exe') },
      { channel: 'chrome', label: 'Google Chrome (user)', exe: path.join(local, 'Google/Chrome/Application/chrome.exe') },
      { channel: 'edge', label: 'Microsoft Edge', exe: path.join(pf86, 'Microsoft/Edge/Application/msedge.exe') },
      { channel: 'edge', label: 'Microsoft Edge (x64)', exe: path.join(pf, 'Microsoft/Edge/Application/msedge.exe') },
      { channel: 'brave', label: 'Brave', exe: path.join(pf, 'BraveSoftware/Brave-Browser/Application/brave.exe') },
      { channel: 'chromium', label: 'Chromium', exe: path.join(local, 'Chromium/Application/chrome.exe') }
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      { channel: 'chrome', label: 'Google Chrome', exe: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { channel: 'edge', label: 'Microsoft Edge', exe: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      { channel: 'brave', label: 'Brave', exe: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' },
      { channel: 'chromium', label: 'Chromium', exe: '/Applications/Chromium.app/Contents/MacOS/Chromium' }
    );
  } else {
    candidates.push(
      { channel: 'chrome', label: 'Google Chrome', exe: '/usr/bin/google-chrome' },
      { channel: 'chrome', label: 'Google Chrome (stable)', exe: '/usr/bin/google-chrome-stable' },
      { channel: 'chromium', label: 'Chromium', exe: '/usr/bin/chromium' },
      { channel: 'chromium', label: 'Chromium (snap)', exe: '/snap/bin/chromium' },
      { channel: 'edge', label: 'Microsoft Edge', exe: '/usr/bin/microsoft-edge' },
      { channel: 'brave', label: 'Brave', exe: '/usr/bin/brave-browser' }
    );
  }

  const seen = new Set();
  const found = [];
  for (const c of candidates) {
    if (seen.has(c.exe)) continue;
    seen.add(c.exe);
    if (!fs.existsSync(c.exe)) continue;
    found.push({ ...c, version: versionFromPath(c.exe) });
  }
  return found;
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Chrome/Edge keep the binary at Application\chrome.exe and the real build in
 * sibling versioned folders. Either one is a cheap, reliable version source.
 * (Browser.getVersion is authoritative and is used again after launch.)
 */
function versionFromPath(exe) {
  const dir = path.dirname(exe);
  const parts = dir.split(/[\\/]/);
  for (let i = parts.length - 1; i >= 0; i--) {
    if (/^\d+\.\d+\.\d+\.\d+$/.test(parts[i])) return parts[i];
  }
  try {
    const versions = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(e.name))
      .map((e) => e.name)
      .sort(compareVersions);
    if (versions.length) return versions[versions.length - 1];
  } catch {
    /* not readable */
  }
  return null;
}

export function resolveBrowser(pref = {}) {
  if (pref.path) {
    if (!fs.existsSync(pref.path)) throw new Error(`browser path does not exist: ${pref.path}`);
    return { channel: pref.channel ?? 'custom', label: path.basename(pref.path), exe: pref.path, version: versionFromPath(pref.path) };
  }
  const all = detectBrowsers();

  // If the profile asks for a specific Chrome major (e.g. 155), prefer a real
  // binary of that exact major — first an installed system Chrome, then a
  // downloaded portable kernel in AntidetectData/kernels/chrome-155/.
  const wantMajor = pref.major ? Number(pref.major) : null;
  if (wantMajor && (!pref.channel || pref.channel === 'chrome')) {
    const sysExact = all.find((b) => b.channel === 'chrome' && parseMajor(b.version) === wantMajor);
    if (sysExact) return sysExact;
    const kernel = findInstalledKernel(wantMajor);
    if (kernel) return kernel;
  }

  if (!all.length) {
    const anyKernel = listInstalledKernels()[0];
    if (anyKernel) return anyKernel;
    throw new Error('no Chromium-family browser found. Install Chrome/Edge, or download a kernel in the UI');
  }
  if (pref.channel) {
    const match = all.find((b) => b.channel === pref.channel);
    if (match) return match;
    throw new Error(`browser channel "${pref.channel}" not installed. Available: ${all.map((b) => b.channel).join(', ')}`);
  }
  return all[0];
}

/**
 * Returns every Chrome major version physically available on disk (system
 * browsers + downloaded portable kernels).
 */
export function installedChromeMajors() {
  const map = new Map();
  for (const k of listInstalledKernels()) {
    map.set(k.major, { major: k.major, version: k.version, source: 'kernel', kind: k.kind || 'chromium', exe: k.exe });
  }
  for (const b of detectBrowsers()) {
    if (b.channel !== 'chrome') continue;
    const m = parseMajor(b.version);
    if (m) map.set(m, { major: m, version: b.version, source: 'system', kind: 'system', exe: b.exe });
  }
  return [...map.values()].sort((a, b) => b.major - a.major);
}

export function parseMajor(version) {
  const m = /^(\d+)\./.exec(String(version ?? ''));
  return m ? Number(m[1]) : null;
}
