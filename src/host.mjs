import os from 'node:os';
import { detectBrowsers, resolveBrowser, parseMajor } from './browsers.mjs';
import { materialize, chromeBrands } from './fingerprint.mjs';

const PLATFORM = process.platform === 'darwin' ? 'MacIntel' : process.platform === 'linux' ? 'Linux x86_64' : 'Win32';

const UA = {
  win: (v) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`,
  mac: (v) => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`,
  linux: (v) => `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`,
};

function pickBrowser(pref = {}) {
  try {
    return resolveBrowser(pref);
  } catch {
    return detectBrowsers()[0];
  }
}

/**
 * A stand-in for the live browser probe, used by the dashboard to preview a
 * profile without launching Chromium. Values that would normally be measured
 * (screen size, device memory) fall back to sensible host defaults; the
 * preview is for editing, the real launch always probes the actual machine.
 */
export function hostNativeSnapshot(pref) {
  const browser = pickBrowser(pref);
  const major = parseMajor(browser?.version) ?? 157;
  const osKey = PLATFORM === 'MacIntel' ? 'mac' : PLATFORM.startsWith('Linux') ? 'linux' : 'win';
  const full = browser?.version ?? `${major}.0.0.0`;
  const edge = browser?.channel === 'edge';
  const { brands, fullVersionList } = chromeBrands(major, edge ? 'Microsoft Edge' : 'Google Chrome', full);

  return {
    userAgent: UA[osKey](major) + (edge ? ` Edg/${major}.0.0.0` : ''),
    version: full,
    majorVersion: major,
    platform: PLATFORM,
    locale: 'ru-RU',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    brands,
    fullVersionList,
    platformVersion: osKey === 'win' ? '19.0.0' : osKey === 'mac' ? '15.6.1' : '6.8.0',
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040 },
    cores: os.cpus()?.length ?? 8,
    memory: Math.min(8, Math.max(4, Math.round(os.totalmem() / 1024 ** 3))),
    plugins: 5,
  };
}

export function nativeMajor(pref) {
  return parseMajor(pickBrowser(pref)?.version) ?? null;
}

export function previewProfile(profile) {
  const wantMajor =
    profile.chromeVersion && profile.chromeVersion !== 'auto' && profile.chromeVersion !== 'fleet'
      ? Number(String(profile.chromeVersion).split('.')[0])
      : null;
  const pref = { ...(profile.browser || {}), ...(wantMajor ? { major: wantMajor } : {}) };
  return materialize({ seed: 1, ...profile }, hostNativeSnapshot(pref));
}
