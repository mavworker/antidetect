import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  listProfiles,
  createProfile,
  deleteProfile,
  writeProfile,
  resolveProfile,
  isRunning,
  readRuntimeInfo,
  profileDir,
  userDataDir,
  ROOT,
} from '../profiles.mjs';
import { detectBrowsers, installedChromeMajors } from '../browsers.mjs';
import { fetchKernelCatalog, getDownloadStates, installKernel, removeKernel, KERNELS_DIR } from '../kernels.mjs';
import { ARCHETYPES, CHROME_MAJORS, gpuCatalog, pickFleetMajor, consistencySummary } from '../fingerprint.mjs';
import { previewProfile, nativeMajor } from '../host.mjs';
import { checkProxy } from '../ipcheck.mjs';
import { normalizeProxyInput, extractProxiesFromText } from '../proxy/bridge.mjs';
import { readStoredCookies, writeStoredCookies, parseCookiesInput, formatCookiesNetscape } from '../cookies.mjs';
import { getIndexHtml } from '../assets.mjs';
import { selfSpawn, DATA_ROOT } from '../runtime-env.mjs';
import { mulberry32, waitFor } from '../util.mjs';
import {
  getSyncStatus,
  registerUser,
  loginUser,
  logoutUser,
  refreshAccountInfo,
  createTeam,
  joinTeam,
  leaveTeam,
  regenerateTeamCode,
  setActiveTeam,
  markProfileDeleted,
  syncNow,
  startAutoSync,
  stopAutoSync,
} from '../sync.mjs';

function triggerBackgroundSync() {
  syncNow().catch(() => {});
}

export const DEFAULT_UI_PORT = Number(process.env.ANTIDETECT_PORT) || 37450;

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`invalid JSON: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

const num = (v, fallback = 'auto') => (v === '' || v === null || v === undefined || v === 'auto' ? fallback : Number(v));

function applyFields(profile, body) {
  const str = (k) => {
    if (body[k] !== undefined) profile[k] = body[k] === null ? null : String(body[k]).trim();
  };
  ['locale', 'timezone', 'os', 'archetype', 'screen', 'webgl', 'webrtc', 'publicIp', 'notes', 'group', 'startUrl'].forEach(str);
  if (body.proxy !== undefined) {
    profile.proxy = body.proxy ? normalizeProxyInput(body.proxy) : null;
  }
  if (body.bypassProxy !== undefined) {
    profile.bypassProxy = body.bypassProxy ? normalizeProxyInput(body.bypassProxy) : null;
  }
  if (body.bypassDomains !== undefined) {
    profile.bypassDomains = body.bypassDomains ? String(body.bypassDomains).trim() : null;
  }
  if (body.chromeVersion !== undefined) {
    const v = String(body.chromeVersion).trim();
    profile.chromeVersion = v === '' ? 'auto' : /^\d+$/.test(v) ? Number(v) : v;
  }
  if (body.hardware) {
    profile.hardware = { cores: num(body.hardware.cores), memory: num(body.hardware.memory) };
  }
  if (body.canvasNoise !== undefined) profile.canvas = { noise: Math.min(1, Math.max(0, Number(body.canvasNoise) || 0)) };
  if (body.audioNoise !== undefined) profile.audio = { noise: Math.min(1, Math.max(0, Number(body.audioNoise) || 0)) };
  if (body.geo !== undefined) {
    const g = body.geo;
    profile.geo =
      g && g.latitude !== '' && g.longitude !== '' && Number.isFinite(Number(g.latitude)) && Number.isFinite(Number(g.longitude))
        ? { latitude: Number(g.latitude), longitude: Number(g.longitude), accuracy: Number(g.accuracy) || 50 }
        : null;
  }
  if (body.browserChannel !== undefined) {
    profile.browser = { channel: body.browserChannel || null, path: null };
  }
  return profile;
}

function publicProfile(profile) {
  const running = isRunning(profile.id);
  const rt = running ? readRuntimeInfo(profile.id) : null;
  const cookieCount = readStoredCookies(profile.id).length;
  return {
    ...profile,
    running,
    cookieCount,
    wsEndpoint: rt?.wsEndpoint ?? null,
    controlUrl: rt?.controlUrl ?? null,
    pid: rt?.pid ?? null,
  };
}

function summarize(profile) {
  const { cfg, meta } = previewProfile(profile);
  return {
    ua: cfg.ua.ua,
    brands: cfg.ua.brands,
    fullVersion: cfg.ua.fullVersion,
    platform: cfg.ua.platform,
    platformVersion: cfg.ua.platformVersion,
    os: meta.os,
    screen: `${cfg.screen.width}x${cfg.screen.height}`,
    avail: `${cfg.screen.availWidth}x${cfg.screen.availHeight}`,
    window: `${meta.windowWidth}x${meta.windowHeight}`,
    cores: cfg.hardware.cores,
    memory: cfg.hardware.memory,
    gpu: cfg.webgl?.unmaskedRenderer ?? 'реальная видеокарта',
    timezone: cfg.timezone,
    locale: cfg.locale,
    languages: cfg.languages,
    geo: cfg.geo,
    canvasNoise: cfg.canvas.noise,
    audioNoise: cfg.audio.noise,
    checks: meta.consistency,
    summary: consistencySummary(meta.consistency),
  };
}

async function mapConcurrent(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

async function spawnProfileProcess(profile, { url, headless = false, waitReady = false, isApi = false } = {}) {
  // For automation scripts (/api/v1/browser/start), default to about:blank so
  // the browser is ready for Playwright/Puppeteer in ~1-2s without waiting for
  // google.com to load through the proxy. For UI clicks, pass nothing when no
  // explicit startUrl is configured so saved tabs from last session restore.
  const startUrl = url || (isApi ? 'about:blank' : profile.startUrl || null);
  const cliArgs = ['launch', profile.id, '--verbose'];
  if (startUrl) cliArgs.push('--url', startUrl);
  if (headless) cliArgs.push('--headless');
  const { file, args } = selfSpawn(cliArgs);
  const logFile = path.join(profileDir(profile.id), 'launcher.log');
  const logFd = fs.openSync(logFile, 'a');
  let child;
  let exitedEarly = null;
  try {
    child = spawn(file, args, { detached: true, stdio: ['ignore', logFd, logFd], windowsHide: true });
    child.once('exit', (code) => {
      exitedEarly = code ?? 1;
    });
  } finally {
    fs.closeSync(logFd);
  }
  child.unref();

  if (waitReady) {
    const rt = await waitFor(
      () => {
        const info = readRuntimeInfo(profile.id);
        if (info) return info;
        if (exitedEarly !== null) {
          let detail = `launcher exited (code ${exitedEarly})`;
          try {
            const lines = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/);
            const errLine = [...lines].reverse().find((l) => /✗|error|failed/i.test(l));
            if (errLine) detail = errLine.trim();
          } catch {
            /* ignore */
          }
          throw new Error(detail);
        }
        return null;
      },
      {
        timeout: 45000,
        interval: 150,
        label: 'browser control endpoint',
      }
    );
    return { ok: true, id: profile.id, pid: child.pid, ...rt };
  }
  return { ok: true, id: profile.id, pid: child.pid };
}

async function stopProfileProcess(profile) {
  const rt = readRuntimeInfo(profile.id);
  if (rt?.controlUrl) {
    try {
      await fetch(`${rt.controlUrl}/stop`, { method: 'POST', signal: AbortSignal.timeout(3000) });
      await waitFor(() => !isRunning(profile.id), { timeout: 5000, interval: 100 }).catch(() => {});
      return { ok: true };
    } catch {
      /* fall through to kill */
    }
  }
  if (rt?.pid) {
    try { process.kill(rt.pid); } catch { /* ignore */ }
  }
  if (rt?.browserPid) {
    try { process.kill(rt.browserPid); } catch { /* ignore */ }
  }
  return { ok: true };
}

async function getProfileCookies(profile) {
  const rt = readRuntimeInfo(profile.id);
  if (rt?.controlUrl) {
    try {
      const res = await fetch(`${rt.controlUrl}/cookies`, { signal: AbortSignal.timeout(5000) });
      const data = await res.json();
      if (Array.isArray(data.cookies)) return { cookies: data.cookies, live: true };
    } catch {
      /* fall through to stored */
    }
  }
  return { cookies: readStoredCookies(profile.id), live: false };
}

async function setProfileCookies(profile, { cookiesInput, defaultDomain = '', clear = false, reload = false }) {
  const parsed = parseCookiesInput(cookiesInput, defaultDomain);
  const rt = readRuntimeInfo(profile.id);
  if (rt?.controlUrl) {
    const res = await fetch(`${rt.controlUrl}/cookies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cookies: parsed, clear, reload }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'failed to inject cookies into live browser');
    return { count: parsed.length, total: data.cookies?.length ?? parsed.length, live: true };
  }

  let next = parsed;
  if (!clear) {
    const existing = readStoredCookies(profile.id);
    const key = (c) => `${c.name}\0${c.domain || ''}\0${c.path || '/'}`;
    const map = new Map(existing.map((c) => [key(c), c]));
    for (const c of parsed) map.set(key(c), c);
    next = [...map.values()];
  }
  writeStoredCookies(profile.id, next);
  return { count: parsed.length, total: next.length, live: false };
}

function clearProfileCache(profile) {
  const ud = userDataDir(profile.id);
  const targets = [
    path.join(ud, 'Default', 'Cache'),
    path.join(ud, 'Default', 'Code Cache'),
    path.join(ud, 'Default', 'GPUCache'),
    path.join(ud, 'Default', 'DawnGraphiteCache'),
    path.join(ud, 'Default', 'DawnWebGPUCache'),
    path.join(ud, 'Default', 'Service Worker', 'CacheStorage'),
    path.join(ud, 'Default', 'Service Worker', 'ScriptCache'),
    path.join(ud, 'GrShaderCache'),
    path.join(ud, 'ShaderCache'),
    path.join(ud, 'GraphiteDawnCache'),
  ];
  let removed = 0;
  for (const dir of targets) {
    if (fs.existsSync(dir)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        removed++;
      } catch {
        /* ignore locked files if browser is open */
      }
    }
  }
  return { ok: true, id: profile.id, removed };
}

async function clearProfileCookies(profile) {
  const rt = readRuntimeInfo(profile.id);
  if (rt?.controlUrl) {
    await fetch(`${rt.controlUrl}/cookies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cookies: [], clear: true }),
      signal: AbortSignal.timeout(5000),
    });
  }
  writeStoredCookies(profile.id, []);
  if (!rt) {
    const ud = userDataDir(profile.id);
    for (const f of [
      path.join(ud, 'Default', 'Network', 'Cookies'),
      path.join(ud, 'Default', 'Network', 'Cookies-journal'),
      path.join(ud, 'Default', 'Cookies'),
      path.join(ud, 'Default', 'Cookies-journal'),
    ]) {
      try {
        fs.rmSync(f, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
  return { ok: true, id: profile.id, live: Boolean(rt) };
}

function clearProfileTabs(profile) {
  const tf = path.join(profileDir(profile.id), 'tabs.json');
  try {
    fs.rmSync(tf, { force: true });
  } catch {
    /* ignore */
  }
  return { ok: true, id: profile.id };
}

const APP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#3b82f6"/>
      <stop offset="55%" stop-color="#6366f1"/>
      <stop offset="100%" stop-color="#a855f7"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="16" fill="#0d1117"/>
  <path d="M32 7L53 15.5V31.5C53 45.2 44.1 55.3 32 59C19.9 55.3 11 45.2 11 31.5V15.5L32 7Z" fill="url(#g)"/>
  <path d="M32 13L47 19.2V31.4C47 41.7 40.5 49.4 32 52.5C23.5 49.4 17 41.7 17 31.4V19.2L32 13Z" fill="#0d1117" fill-opacity="0.28"/>
  <path d="M21.5 29.5C24.5 25.5 28.5 25.5 31 29.5M33 29.5C35.5 25.5 39.5 25.5 42.5 29.5" stroke="#fff" stroke-width="3.2" stroke-linecap="round" fill="none"/>
  <path d="M24 39.5C26.8 42.5 37.2 42.5 40 39.5" stroke="#fff" stroke-width="3" stroke-linecap="round" fill="none"/>
</svg>`;

export async function startUiServer({ port = DEFAULT_UI_PORT, host = '127.0.0.1' } = {}) {
  let actualPort = 0;
  const allowedOrigins = () => new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);

  const server = http.createServer(async (req, res) => {
    const hostHeader = String(req.headers.host ?? '');
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(hostHeader)) {
      json(res, 403, { error: 'invalid host' });
      return;
    }

    if (req.method === 'POST') {
      // Protect browser-originated requests from cross-site CSRF while allowing
      // local automation scripts (which send no Origin header).
      const origin = req.headers.origin;
      const ctype = String(req.headers['content-type'] ?? '');
      if (origin && !allowedOrigins().has(origin)) {
        json(res, 403, { error: 'forbidden origin' });
        return;
      }
      if (origin && !ctype.startsWith('application/json')) {
        json(res, 403, { error: 'content-type must be application/json' });
        return;
      }
    }

    const url = new URL(req.url, `http://127.0.0.1:${actualPort}`);
    const pathname = url.pathname;
    try {
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-frame-options': 'DENY',
          'content-security-policy': "default-src 'self'; img-src 'self' data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        });
        res.end(getIndexHtml());
        return;
      }

      if (req.method === 'GET' && (pathname === '/favicon.svg' || pathname === '/favicon.ico')) {
        res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' });
        res.end(APP_ICON_SVG);
        return;
      }

      if (req.method === 'GET' && (pathname === '/api/state' || pathname === '/api/v1/status')) {
        const browsers = detectBrowsers();
        const installedMajors = installedChromeMajors();
        const nat = nativeMajor() ?? CHROME_MAJORS[CHROME_MAJORS.length - 1];
        json(res, 200, {
          ok: true,
          apiBase: `http://127.0.0.1:${actualPort}`,
          profiles: listProfiles().map(publicProfile),
          browsers,
          sync: getSyncStatus(),
          meta: {
            archetypes: Object.entries(ARCHETYPES).map(([key, a]) => ({ key, label: a.label, os: a.os ?? null })),
            chromeMajors: CHROME_MAJORS,
            nativeMajor: nat,
            installedMajors,
            activeDownloads: getDownloadStates(),
            kernelsDir: KERNELS_DIR,
            gpus: gpuCatalog(),
            dataRoot: DATA_ROOT ?? ROOT,
            apiPort: actualPort,
          },
        });
        return;
      }

      if (req.method === 'GET' && (pathname === '/api/kernels' || pathname === '/api/v1/kernels')) {
        const installed = new Map(installedChromeMajors().map((k) => [k.major, k]));
        const downloads = getDownloadStates();
        let catalog = {};
        let catalogError = null;
        try {
          catalog = await fetchKernelCatalog();
        } catch (err) {
          catalogError = err.message;
        }
        const items = [...CHROME_MAJORS].reverse().map((major) => {
          const loc = installed.get(major) || null;
          const dl = downloads[major] || null;
          const cat = catalog[major] || null;
          return {
            major,
            installed: Boolean(loc),
            source: loc?.source || null,
            kind: loc?.kind || null,
            installedVersion: loc?.version || null,
            exe: loc?.exe || null,
            availableVersion: cat?.version || null,
            downloading: Boolean(dl && !dl.error && dl.percent < 100),
            progress: dl,
          };
        });
        json(res, 200, { ok: true, kernels: items, kernelsDir: KERNELS_DIR, catalogError });
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/kernels/install' || pathname === '/api/v1/kernels/install')) {
        const body = await readBody(req);
        const st = await installKernel(body.major);
        json(res, 200, { ok: true, progress: st });
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/kernels/delete' || pathname === '/api/v1/kernels/delete')) {
        const body = await readBody(req);
        json(res, 200, removeKernel(body.major));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/v1/profiles') {
        json(res, 200, { ok: true, profiles: listProfiles().map(publicProfile) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/preview') {
        const body = await readBody(req);
        const base = body.id ? listProfiles().find((p) => p.id === body.id) : null;
        const draft = applyFields(structuredClone(base ?? { seed: Number(body.seed) || 1 }), body);
        if (draft.chromeVersion === 'fleet') draft.chromeVersion = nativeMajor() ?? 'auto';
        json(res, 200, summarize(draft));
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/profiles' || pathname === '/api/v1/profiles')) {
        const body = await readBody(req);
        const baseName = String(body.name ?? 'Profile').trim();
        if (!baseName) throw new Error('укажите имя профиля');

        // Extract proxy list if provided (supports multi-line shop pastes)
        const proxiesFromList = body.proxyList ? extractProxiesFromText(body.proxyList) : [];
        const singleProxies = body.proxy ? extractProxiesFromText(body.proxy) : [];
        const proxyPool = proxiesFromList.length > 0 ? proxiesFromList : singleProxies;

        // If a proxy list was pasted, default count to the number of proxies in the list
        const requestedCount = Number(body.count) || 1;
        const count = Math.min(
          200,
          Math.max(1, proxiesFromList.length > 0 && requestedCount === 1 ? proxiesFromList.length : requestedCount)
        );

        // Optional: check proxies and auto-fill timezone/locale/geo
        const geoByProxy = new Map();
        if (body.autoGeo && proxyPool.length > 0) {
          const uniqueProxies = [...new Set(proxyPool)];
          await mapConcurrent(uniqueProxies, 6, async (px) => {
            try {
              const info = await checkProxy(px);
              geoByProxy.set(px, info);
            } catch {
              /* keep going even if one proxy in a batch fails */
            }
          });
        }

        const initialCookies = body.cookies ? parseCookiesInput(body.cookies, body.cookieDomain || '') : [];
        const localMajors = installedChromeMajors().map((k) => k.major);
        const newest = Math.min(nativeMajor() ?? 157, CHROME_MAJORS[CHROME_MAJORS.length - 1]);
        const rng = mulberry32((Date.now() ^ count) >>> 0);
        const existingNames = new Set(listProfiles().map((p) => p.name.toLowerCase()));
        const created = [];

        for (let i = 0; i < count; i++) {
          const fields = applyFields({}, body);
          if (proxyPool.length > 0) {
            const rawPx = proxyPool[i % proxyPool.length];
            const checked = geoByProxy.get(rawPx);
            fields.proxy = checked?.normalizedProxy || rawPx;
            if (checked) {
              if (checked.ip) fields.publicIp = checked.ip;
              if (checked.timezone && (!body.timezone || body.timezone === 'auto')) fields.timezone = checked.timezone;
              if (checked.suggestedLocale) fields.locale = checked.suggestedLocale;
              if (checked.latitude != null && checked.longitude != null && !fields.geo) {
                fields.geo = { latitude: checked.latitude, longitude: checked.longitude, accuracy: 50 };
              }
            }
          }
          if (fields.chromeVersion === 'fleet') {
            // Distribute strictly across physically installed kernels when 2+
            // real kernels exist on disk so there is zero version/engine mismatch.
            fields.chromeVersion =
              localMajors.length >= 2
                ? localMajors[Math.floor(rng() * localMajors.length)]
                : pickFleetMajor(rng, newest, { spread: Number(body.fleetSpread) || 3 });
          }

          let name = count > 1 ? `${baseName} ${i + 1}` : baseName;
          let suffix = i + 1;
          while (existingNames.has(name.toLowerCase())) {
            suffix++;
            name = `${baseName} ${suffix}`;
          }
          existingNames.add(name.toLowerCase());

          const prof = createProfile({ ...fields, name });
          if (initialCookies.length > 0) {
            writeStoredCookies(prof.id, initialCookies);
          }
          created.push(publicProfile(prof));
        }
        triggerBackgroundSync();
        json(res, 201, { ok: true, profiles: created });
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/update' || pathname === '/api/v1/profiles/update')) {
        const body = await readBody(req);
        const profile = resolveProfile(body.id);
        if (body.name !== undefined && String(body.name).trim()) profile.name = String(body.name).trim();
        applyFields(profile, body);
        if (profile.chromeVersion === 'fleet') {
          profile.chromeVersion = pickFleetMajor(mulberry32(profile.seed >>> 0), nativeMajor() ?? 157);
        }
        writeProfile(profile);
        triggerBackgroundSync();
        json(res, 200, { ok: true, profile: publicProfile(profile) });
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/check-proxy' || pathname === '/api/v1/proxy/check')) {
        const body = await readBody(req);
        if (body.proxies || (typeof body.proxy === 'string' && body.proxy.includes('\n'))) {
          const list = Array.isArray(body.proxies)
            ? body.proxies.map(normalizeProxyInput).filter(Boolean)
            : extractProxiesFromText(body.proxy);
          const results = await mapConcurrent(list, 6, async (px) => {
            try {
              return { input: px, ...(await checkProxy(px)) };
            } catch (err) {
              return { input: px, ok: false, error: err.message };
            }
          });
          json(res, 200, { ok: true, results });
          return;
        }
        json(res, 200, await checkProxy(body.proxy || null));
        return;
      }

      // Cookies API (GUI + v1 Script API)
      if (req.method === 'GET' && (pathname === '/api/cookies' || pathname === '/api/v1/cookies')) {
        const ref = url.searchParams.get('id');
        const format = url.searchParams.get('format') || 'json';
        const profile = resolveProfile(ref);
        const { cookies, live } = await getProfileCookies(profile);
        if (format === 'netscape') {
          json(res, 200, { ok: true, id: profile.id, live, count: cookies.length, format: 'netscape', data: formatCookiesNetscape(cookies), cookies });
          return;
        }
        json(res, 200, { ok: true, id: profile.id, live, count: cookies.length, format: 'json', cookies, netscape: formatCookiesNetscape(cookies) });
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/cookies' || pathname === '/api/v1/cookies')) {
        const body = await readBody(req);
        const profile = resolveProfile(body.id);
        const resInfo = await setProfileCookies(profile, {
          cookiesInput: body.cookies,
          defaultDomain: body.defaultDomain || body.domain || '',
          clear: Boolean(body.clear),
          reload: Boolean(body.reload),
        });
        if (!resInfo.live) triggerBackgroundSync();
        json(res, 200, { ok: true, id: profile.id, ...resInfo });
        return;
      }

      // Browser lifecycle & scripting API
      if (req.method === 'POST' && (pathname === '/api/launch' || pathname === '/api/v1/browser/start')) {
        const body = await readBody(req);
        const profile = resolveProfile(body.id);
        if (isRunning(profile.id)) {
          const rt = readRuntimeInfo(profile.id);
          if (pathname === '/api/v1/browser/start' && rt) {
            json(res, 200, { ok: true, alreadyRunning: true, ...rt });
            return;
          }
          json(res, 409, { error: 'профиль уже запущен', ...rt });
          return;
        }
        const isApi = pathname === '/api/v1/browser/start';
        const waitReady = isApi ? body.wait !== false : Boolean(body.wait);
        const launched = await spawnProfileProcess(profile, {
          url: body.url,
          headless: Boolean(body.headless),
          waitReady,
          isApi,
        });
        json(res, 200, launched);
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/stop' || pathname === '/api/v1/browser/stop')) {
        const body = await readBody(req);
        const profile = resolveProfile(body.id);
        const stopped = await stopProfileProcess(profile);
        triggerBackgroundSync();
        json(res, 200, stopped);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/v1/browser/status') {
        const profile = resolveProfile(url.searchParams.get('id'));
        const running = isRunning(profile.id);
        const rt = running ? readRuntimeInfo(profile.id) : null;
        json(res, 200, { ok: true, id: profile.id, name: profile.name, running, ...rt });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/v1/browser/navigate') {
        const body = await readBody(req);
        const profile = resolveProfile(body.id);
        const rt = readRuntimeInfo(profile.id);
        if (!rt?.controlUrl) throw new Error('профиль не запущен');
        const r = await fetch(`${rt.controlUrl}/navigate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: body.url }),
        });
        json(res, r.status, await r.json());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/v1/browser/eval') {
        const body = await readBody(req);
        const profile = resolveProfile(body.id);
        const rt = readRuntimeInfo(profile.id);
        if (!rt?.controlUrl) throw new Error('профиль не запущен');
        const r = await fetch(`${rt.controlUrl}/eval`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expression: body.expression }),
        });
        json(res, r.status, await r.json());
        return;
      }

      if (req.method === 'GET' && pathname === '/api/v1/browser/screenshot') {
        const profile = resolveProfile(url.searchParams.get('id'));
        const rt = readRuntimeInfo(profile.id);
        if (!rt?.controlUrl) throw new Error('профиль не запущен');
        const r = await fetch(`${rt.controlUrl}/screenshot`);
        json(res, r.status, await r.json());
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/clear-cache' || pathname === '/api/v1/profiles/clear-cache')) {
        const body = await readBody(req);
        const profile = resolveProfile(body.id);
        json(res, 200, clearProfileCache(profile));
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/clear-cookies' || pathname === '/api/v1/cookies/clear')) {
        const body = await readBody(req);
        const profile = resolveProfile(body.id);
        const cleared = await clearProfileCookies(profile);
        triggerBackgroundSync();
        json(res, 200, cleared);
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/clear-tabs' || pathname === '/api/v1/profiles/clear-tabs')) {
        const body = await readBody(req);
        const profile = resolveProfile(body.id);
        json(res, 200, clearProfileTabs(profile));
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/duplicate' || pathname === '/api/v1/profiles/duplicate')) {
        const body = await readBody(req);
        const src = resolveProfile(body.id);
        const existingNames = new Set(listProfiles().map((p) => p.name.toLowerCase()));
        let newName = `${src.name} (копия)`;
        let idx = 2;
        while (existingNames.has(newName.toLowerCase())) newName = `${src.name} (копия ${idx++})`;
        const copy = structuredClone(src);
        delete copy.id;
        delete copy.seed;
        delete copy.createdAt;
        delete copy.updatedAt;
        copy.launches = 0;
        copy.lastLaunch = null;
        copy.name = newName;
        const created = createProfile(copy);
        triggerBackgroundSync();
        json(res, 201, { ok: true, profile: publicProfile(created) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/open-folder') {
        const body = await readBody(req);
        const profile = resolveProfile(body.id);
        const dir = profileDir(profile.id);
        if (process.platform === 'win32') {
          spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        }
        json(res, 200, { ok: true, dir });
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/delete' || pathname === '/api/v1/profiles/delete')) {
        const body = await readBody(req);
        const profile = resolveProfile(body.id);
        if (isRunning(profile.id)) throw new Error('сначала закройте браузер этого профиля');
        markProfileDeleted(profile.id);
        deleteProfile(profile.id);
        triggerBackgroundSync();
        json(res, 200, { ok: true });
        return;
      }

      // Team Sync API
      if (req.method === 'GET' && pathname === '/api/sync/status') {
        json(res, 200, { ok: true, sync: getSyncStatus() });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/sync/register') {
        const body = await readBody(req);
        json(res, 201, { ok: true, sync: await registerUser(body) });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/sync/login') {
        const body = await readBody(req);
        json(res, 200, { ok: true, sync: await loginUser(body) });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/sync/logout') {
        json(res, 200, { ok: true, sync: await logoutUser() });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/sync/refresh') {
        json(res, 200, { ok: true, sync: await refreshAccountInfo() });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/sync/teams/create') {
        const body = await readBody(req);
        json(res, 201, { ok: true, sync: await createTeam(body) });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/sync/teams/join') {
        const body = await readBody(req);
        json(res, 200, { ok: true, sync: await joinTeam(body) });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/sync/teams/leave') {
        const body = await readBody(req);
        json(res, 200, { ok: true, sync: await leaveTeam(body) });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/sync/teams/select') {
        const body = await readBody(req);
        json(res, 200, { ok: true, sync: await setActiveTeam(body) });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/sync/teams/regenerate-code') {
        const body = await readBody(req);
        json(res, 200, { ok: true, sync: await regenerateTeamCode(body) });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/sync/now') {
        const result = await syncNow();
        json(res, 200, { ok: true, result, sync: getSyncStatus() });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/bypass/apply-all') {
        const body = await readBody(req);
        const bypassProxy = body.bypassProxy ? normalizeProxyInput(body.bypassProxy) : null;
        const bypassDomains = body.bypassDomains ? String(body.bypassDomains).trim() : null;
        const all = listProfiles();
        for (const p of all) {
          p.bypassProxy = bypassProxy;
          p.bypassDomains = bypassProxy ? bypassDomains : null;
          writeProfile(p);
        }
        triggerBackgroundSync();
        json(res, 200, { ok: true, count: all.length, bypassProxy, bypassDomains });
        return;
      }

      json(res, 404, { error: 'not found' });
    } catch (err) {
      json(res, 400, { error: err.message });
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err.code === 'EADDRINUSE' && port !== 0) {
        // Fallback to any available OS port if the default API port is already taken
        server.listen(0, host, resolve);
      } else {
        reject(err);
      }
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });

  actualPort = server.address().port;
  const serverUrl = `http://${host}:${actualPort}`;
  try {
    fs.mkdirSync(DATA_ROOT ?? ROOT, { recursive: true });
    fs.writeFileSync(
      path.join(DATA_ROOT ?? ROOT, 'api.json'),
      JSON.stringify({ port: actualPort, url: serverUrl, pid: process.pid }, null, 2),
      'utf8'
    );
  } catch {
    /* ignore */
  }

  startAutoSync(15000);

  return {
    port: actualPort,
    url: serverUrl,
    close: () => {
      stopAutoSync();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
