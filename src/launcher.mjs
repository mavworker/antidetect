import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { CDPConnection, WebSocketClient } from './cdp.mjs';
import { resolveBrowser, parseMajor } from './browsers.mjs';
import { materialize, previewGeometry, languageList } from './fingerprint.mjs';
import { buildInjection } from './inject.mjs';
import { startBridge } from './proxy/bridge.mjs';
import { waitFor, sleep } from './util.mjs';
import { acquireLock, userDataDir, seedFor, runtimePath } from './profiles.mjs';
import { readStoredCookies, writeStoredCookies, toCdpCookie } from './cookies.mjs';
import { hostNativeSnapshot } from './host.mjs';
import { setWindowAppUserModelId } from './taskbar.mjs';
import { uploadProfileLogs } from './sync.mjs';

const PROBE = `(async () => {
  const out = { };
  try {
    out.userAgent = navigator.userAgent;
    out.platform = navigator.platform;
    out.language = navigator.language;
    out.languages = Array.from(navigator.languages || []);
    out.locale = (Intl.DateTimeFormat().resolvedOptions().locale) || navigator.language;
    out.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    out.cores = navigator.hardwareConcurrency;
    out.memory = navigator.deviceMemory;
    out.plugins = navigator.plugins ? navigator.plugins.length : 0;
    out.screen = {
      width: screen.width, height: screen.height,
      availWidth: screen.availWidth, availHeight: screen.availHeight,
      colorDepth: screen.colorDepth, dpr: devicePixelRatio
    };
    if (navigator.userAgentData) {
      out.brands = navigator.userAgentData.brands;
      out.uadPlatform = navigator.userAgentData.platform;
      out.uadMobile = navigator.userAgentData.mobile;
      const he = await navigator.userAgentData.getHighEntropyValues([
        'platformVersion', 'architecture', 'bitness', 'model',
        'uaFullVersion', 'fullVersionList', 'wow64'
      ]);
      out.he = he;
    }
  } catch (e) { out.error = String(e); }
  return out;
})()`;

function buildArgs({ profile, bridgeUrl, locale, headless, windowSize, transport }) {
  const args = [
    `--user-data-dir=${profile.userDataDir}`,
    '--profile-directory=Default',
    // Pipe transport: no TCP debugging port exists, so a page cannot discover
    // it by scanning localhost and nothing else on the machine can attach.
    // `--remote-allow-origins=*` is gone for the same reason: with it, any web
    // page that found the port could take over the whole browser.
    transport === 'port' ? '--remote-debugging-port=0' : '--remote-debugging-pipe',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-component-update',
    '--disable-client-side-phishing-detection',
    '--disable-background-networking',
    '--disable-breakpad',
    '--metrics-recording-only',
    '--no-pings',
    // Note: `--disable-blink-features=AutomationControlled` is intentionally
    // omitted — without `--enable-automation` Chrome already reports
    // `navigator.webdriver === false` natively, and omitting it eliminates the
    // "unsupported command-line flag" warning banner that shifts innerHeight.
    '--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,AutofillServerCommunication',
    `--lang=${locale}`,
    `--window-size=${windowSize.width},${windowSize.height}`,
    '--window-position=40,40',
  ];

  if (process.platform === 'linux') args.push('--disable-dev-shm-usage');
  if (headless) args.push('--headless=new', '--mute-audio');
  if (bridgeUrl) {
    // QUIC is UDP and bypasses HTTP proxies; only disable it when proxying.
    // Also block local DNS resolution so Chrome fails closed instead of leaking
    // DNS or falling back to a direct connection.
    args.push(
      '--disable-quic',
      `--proxy-server=${bridgeUrl}`,
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'
    );
  } else {
    args.push('--no-proxy-server');
  }

  args.push('about:blank');
  return args;
}

/**
 * Writes Chromium profile preferences directly into `Default/Preferences`
 * before launch:
 *   - `intl.accept_languages`: makes Chrome send the profile's Accept-Language
 *     header natively in its exact natural position (last header, after
 *     Accept-Encoding). Calling CDP `Emulation.setUserAgentOverride` with
 *     `acceptLanguage` moves Accept-Language before Accept/Sec-Fetch-*, which
 *     WAFs (Qrator/Servicepipe/Cloudflare) flag immediately with 403/CAPTCHA.
 *   - `webrtc.ip_handling_policy`: stops direct UDP STUN leaks into TUN VPNs.
 */
function findProxyExtensions(defDir, prefs) {
  const found = new Set();
  const extSettings = prefs?.extensions?.settings;
  if (extSettings && typeof extSettings === 'object') {
    for (const [id, info] of Object.entries(extSettings)) {
      const perms = info?.manifest?.permissions;
      if (Array.isArray(perms) && perms.includes('proxy')) {
        found.add(id);
      }
    }
  }
  const extDir = path.join(defDir, 'Extensions');
  if (fs.existsSync(extDir)) {
    try {
      for (const id of fs.readdirSync(extDir)) {
        const idDir = path.join(extDir, id);
        if (!fs.statSync(idDir).isDirectory()) continue;
        for (const ver of fs.readdirSync(idDir)) {
          const mf = path.join(idDir, ver, 'manifest.json');
          if (!fs.existsSync(mf)) continue;
          try {
            const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
            if (Array.isArray(m.permissions) && m.permissions.includes('proxy')) {
              found.add(id);
            }
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  return [...found];
}

function applyProfilePreferences(userDataDirPath, { languages, blockNonProxiedUdp, profileName, log }) {
  try {
    const defDir = path.join(userDataDirPath, 'Default');
    fs.mkdirSync(defDir, { recursive: true });
    const prefFile = path.join(defDir, 'Preferences');
    let prefs = {};
    if (fs.existsSync(prefFile)) {
      try {
        prefs = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
      } catch {
        prefs = {};
      }
    }
    prefs.profile = {
      ...(prefs.profile || {}),
      ...(profileName ? { name: String(profileName) } : {}),
      exit_type: 'Normal',
      exited_cleanly: true,
    };
    prefs.session = {
      ...(prefs.session || {}),
      restore_on_startup: 1,
    };
    if (Array.isArray(languages) && languages.length) {
      prefs.intl = {
        ...(prefs.intl || {}),
        accept_languages: languages.join(','),
      };
    }
    if (blockNonProxiedUdp) {
      // Clear any leftover proxy overrides (e.g. from VPN extensions) so
      // `--proxy-server` is never overridden by stale Preferences.
      delete prefs.proxy;
      const proxyExts = findProxyExtensions(defDir, prefs);
      if (proxyExts.length > 0) {
        prefs.extensions = prefs.extensions || {};
        prefs.extensions.settings = prefs.extensions.settings || {};
        for (const id of proxyExts) {
          prefs.extensions.settings[id] = {
            ...(prefs.extensions.settings[id] || {}),
            state: 0,
            disable_reasons: 1,
          };
          log?.(`proxy     disabled conflicting proxy/VPN extension ${id}`);
        }
      }
      prefs.webrtc = {
        ...(prefs.webrtc || {}),
        ip_handling_policy: 'disable_non_proxied_udp',
        multiple_routes_enabled: false,
        nonproxied_udp_enabled: false,
      };
      prefs.dns_over_https = {
        ...(prefs.dns_over_https || {}),
        mode: 'off',
      };
    }
    fs.writeFileSync(prefFile, JSON.stringify(prefs), 'utf8');
  } catch {
    /* non-fatal */
  }
}

async function waitForDevToolsPort(userDataDirPath, timeout) {
  return waitFor(
    () => {
      const file = path.join(userDataDirPath, 'DevToolsActivePort');
      if (!fs.existsSync(file)) return null;
      const [portLine] = fs.readFileSync(file, 'utf8').split('\n');
      const port = Number(portLine);
      return port > 0 ? port : null;
    },
    { timeout, interval: 100, label: 'DevToolsActivePort' }
  );
}

function tabsFile(profileId) {
  return path.join(path.dirname(userDataDir(profileId)), 'tabs.json');
}

function readStoredTabs(profileId) {
  try {
    const raw = JSON.parse(fs.readFileSync(tabsFile(profileId), 'utf8'));
    return Array.isArray(raw) ? raw.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)) : [];
  } catch {
    return [];
  }
}

export async function launchProfile(inputProfile, opts = {}) {
  const headless = Boolean(opts.headless);
  const spoof = opts.spoof !== false;
  const log = opts.log ?? (() => {});
  const startUrl = opts.startUrl ?? null;
  const profile = { ...inputProfile, seed: seedFor(inputProfile), userDataDir: userDataDir(inputProfile.id) };

  const wantMajor =
    profile.chromeVersion && profile.chromeVersion !== 'auto' && profile.chromeVersion !== 'fleet'
      ? Number(String(profile.chromeVersion).split('.')[0])
      : null;
  const browser = resolveBrowser({ ...(profile.browser ?? {}), ...(wantMajor ? { major: wantMajor } : {}) });
  log(`browser   ${browser.label}${browser.version ? ` ${browser.version}` : ''} (${browser.exe})`);

  const unlock = acquireLock(profile.id);
  fs.mkdirSync(profile.userDataDir, { recursive: true });
  // A stale file from a killed process would make us connect to nothing.
  try {
    fs.rmSync(path.join(profile.userDataDir, 'DevToolsActivePort'), { force: true });
  } catch {
    /* ignore */
  }

  const state = {
    bridge: null,
    proc: null,
    cdp: null,
    off: null,
    pageSession: null,
    controlServer: null,
    cookieTimer: null,
    cleaned: false,
  };

  const syncCookiesToDisk = async () => {
    if (!state.cdp || state.cdp.closed) return null;
    try {
      const { cookies } = await state.cdp.send('Storage.getCookies');
      if (Array.isArray(cookies)) {
        writeStoredCookies(profile.id, cookies);
        return cookies;
      }
    } catch {
      /* ignore */
    }
    return null;
  };

  const syncTabsToDisk = async () => {
    if (!state.cdp || state.cdp.closed) return null;
    try {
      const { targetInfos } = await state.cdp.send('Target.getTargets');
      const urls = (targetInfos || [])
        .filter((t) => t.type === 'page' && typeof t.url === 'string' && /^https?:\/\//i.test(t.url))
        .map((t) => t.url);
      // Only overwrite saved tabs if at least one real page is open (don't
      // wipe saved tabs while the browser is mid-shutdown with 0 tabs).
      if (urls.length > 0) {
        fs.writeFileSync(tabsFile(profile.id), JSON.stringify(urls, null, 2), 'utf8');
        return urls;
      }
    } catch {
      /* ignore */
    }
    return null;
  };

  const cleanup = async ({ closeBrowser = true } = {}) => {
    if (state.cleaned) return;
    state.cleaned = true;
    if (state.cookieTimer) clearInterval(state.cookieTimer);
    try {
      await Promise.race([Promise.all([syncCookiesToDisk(), syncTabsToDisk()]), sleep(800)]);
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(runtimePath(profile.id), { force: true });
    } catch {
      /* ignore */
    }
    try {
      state.controlServer?.close();
    } catch {
      /* ignore */
    }
    try {
      state.off?.();
    } catch {
      /* ignore */
    }
    if (closeBrowser && state.cdp && !state.cdp.closed) {
      try {
        await Promise.race([state.cdp.send('Browser.close'), sleep(1500)]);
      } catch {
        /* ignore */
      }
    }
    try {
      state.cdp?.close();
    } catch {
      /* ignore */
    }
    if (state.proc && state.proc.exitCode === null && !state.proc.killed) {
      const exited = new Promise((resolve) => state.proc.once('exit', resolve));
      await Promise.race([exited, sleep(3000)]);
      if (state.proc.exitCode === null) {
        try {
          state.proc.kill();
        } catch {
          /* ignore */
        }
      }
    }
    try {
      await state.bridge?.close();
    } catch {
      /* ignore */
    }
    if (opts.verbose) {
      await Promise.race([uploadProfileLogs(profile).catch(() => {}), sleep(2000)]);
    }
    unlock();
  };

  try {
    if (profile.proxy && profile.proxy !== 'none' && profile.proxy !== 'direct') {
      state.bridge = await startBridge(profile.proxy, {
        onError: (err) => log(`proxy   ${err.message}`),
        bypassProxy: profile.bypassProxy || null,
        bypassDomains: profile.bypassDomains || null,
      });
      log(`proxy     ${state.bridge.upstream.label} -> 127.0.0.1:${state.bridge.port}`);
      if (state.bridge.bypass) {
        log(`bypass    ${state.bridge.bypass.upstream.label} for ${state.bridge.bypass.domains.join(', ')}`);
      }
      // Use saved public IP, or fall back to the proxy's IPv4 host so WebRTC
      // spoofing immediately aligns with the proxy exit IP.
      if (!profile.publicIp && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(state.bridge.upstream.host)) {
        profile.publicIp = state.bridge.upstream.host;
      }
    }

    const prefLanguages = profile.languages?.length ? profile.languages : languageList(profile.locale ?? 'ru-RU');
    applyProfilePreferences(profile.userDataDir, {
      languages: prefLanguages,
      blockNonProxiedUdp: Boolean(state.bridge),
      profileName: profile.name,
      log,
    });

    // The launch window must already fit inside the claimed monitor, because
    // Browser.setWindowBounds is unavailable in headless and a window wider
    // than screen.availWidth is a trivial tell. previewGeometry reproduces the
    // exact same screen selection the profile will claim.
    const geometry = previewGeometry(profile);
    const windowSize = { width: geometry.windowWidth, height: geometry.windowHeight };

    // Use `--remote-debugging-port=0` (localhost-only, WITHOUT `--remote-allow-origins=*`)
    // by default so external automation clients (Playwright / Puppeteer) get their
    // own isolated native CDP session from Chrome instead of fighting our launcher
    // over a single shared pipe (which caused "Browser has no contexts" / "pipe closed").
    const transport = opts.transport ?? process.env.ANTIDETECT_TRANSPORT ?? 'port';
    const args = buildArgs({
      profile,
      bridgeUrl: state.bridge?.url ?? null,
      locale: profile.locale ?? 'en-US',
      headless,
      windowSize,
      transport,
    });

    log(`args      ${args.filter((a) => a.startsWith('--proxy') || a.startsWith('--headless')).join(' ') || '(direct)'}`);

    // Browser stdout/stderr go to a file, never to a pipe: a pipe keeps the
    // parent's event loop busy and Chrome's own logging is more useful on disk
    // than in the launcher's terminal.
    const browserLog = path.join(path.dirname(profile.userDataDir), 'browser.log');
    const logFd = fs.openSync(browserLog, 'a');
    try {
      state.proc = spawn(browser.exe, args, {
        // fd 3 = commands to Chrome, fd 4 = replies from Chrome.
        stdio: transport === 'port' ? ['ignore', logFd, logFd] : ['ignore', logFd, logFd, 'pipe', 'pipe'],
        windowsHide: false,
        detached: false,
      });
    } finally {
      // The child holds its own descriptor; the parent copy must be released.
      fs.closeSync(logFd);
    }

    const procError = new Promise((_, reject) => {
      state.proc.once('error', (err) => reject(new Error(`failed to start ${browser.exe}: ${err.message}`)));
    });
    state.logPath = browserLog;

    const exitPromise = new Promise((resolve) => {
      state.proc.once('exit', (code, signal) => resolve({ code, signal }));
    });
    // If the browser dies during startup, fail fast instead of waiting 30s.
    exitPromise.then(({ code }) => {
      if (!state.cdp) log(`browser   exited early (code ${code})`);
    });

    let debugPort = null;
    let directWsUrl = null;
    if (transport === 'port') {
      debugPort = await Promise.race([
        waitForDevToolsPort(profile.userDataDir, 35000),
        procError,
        exitPromise.then(({ code }) => {
          throw new Error(`browser exited during startup (code ${code}), see ${browserLog}`);
        }),
      ]);
      state.cdp = await CDPConnection.connectPort(debugPort);
      directWsUrl = state.cdp.info?.webSocketDebuggerUrl ?? null;
      log(`devtools  port ${debugPort}`);
    } else {
      state.cdp = CDPConnection.fromPipe(state.proc.stdio[3], state.proc.stdio[4]);
      log('devtools  pipe');
    }

    const version = await Promise.race([
      state.cdp.send('Browser.getVersion'),
      procError,
      exitPromise.then(({ code }) => {
        throw new Error(`browser exited during startup (code ${code}), see ${browserLog}`);
      }),
    ]);
    const versionNumber = String(version.product ?? '').split('/')[1] ?? null;
    const majorVersion = parseMajor(versionNumber) ?? parseMajor(browser.version) ?? 0;

    // --- attach to an initial page and probe the real machine (resilient to
    // early tab navigation/recreation under heavy parallel startup load)
    const findPage = async () => {
      const { targetInfos } = await state.cdp.send('Target.getTargets');
      return targetInfos.find((t) => t.type === 'page') ?? null;
    };
    let pageTarget = await waitFor(findPage, { timeout: 8000, interval: 100, label: 'first tab' }).catch(() => null);
    if (!pageTarget) {
      const created = await state.cdp.send('Target.createTarget', { url: 'about:blank' });
      pageTarget = { targetId: created.targetId, type: 'page' };
    }

    let probed = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        if (attempt > 1) {
          pageTarget = (await findPage()) ?? {
            targetId: (await state.cdp.send('Target.createTarget', { url: 'about:blank' })).targetId,
            type: 'page',
          };
        }
        const attached = await state.cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
        state.pageSession = attached.sessionId;
        const probeResult = await state.cdp.send(
          'Runtime.evaluate',
          { expression: PROBE, awaitPromise: true, returnByValue: true },
          state.pageSession
        );
        if (!probeResult.exceptionDetails && probeResult.result?.value) {
          probed = probeResult.result.value;
          break;
        }
      } catch (err) {
        log(`probe     attempt ${attempt} retry (${err.message})`);
        await sleep(300);
      }
    }
    if (!probed) {
      log('probe     falling back to host snapshot');
      const snap = hostNativeSnapshot(profile.browser);
      probed = {
        userAgent: version.userAgent || snap.userAgent,
        platform: snap.platform,
        locale: snap.locale,
        timezone: snap.timezone,
        cores: snap.cores,
        memory: snap.memory,
        screen: snap.screen,
        plugins: snap.plugins,
      };
    }

    const cleanBrand = (b) => ({
      brand: String(b.brand || '').replace(/\s*for Testing/gi, ''),
      version: String(b.version || ''),
    });
    const hasTestingOrHeadless = (list) =>
      (list ?? []).some((b) => /headless|for testing/i.test(String(b.brand || '')));

    const native = {
      // Headless Chrome reports itself as "HeadlessChrome/157..." in both the
      // UA string and the network header. No shipping desktop browser does
      // that, so it is normalised away before it can reach a page.
      userAgent: String(version.userAgent ?? probed.userAgent ?? '').replace(/HeadlessChrome\//g, 'Chrome/'),
      version: versionNumber,
      majorVersion,
      platform: probed.platform ?? 'Win32',
      locale: probed.locale ?? 'en-US',
      timezone: probed.timezone ?? 'UTC',
      brands: (probed.brands ?? []).filter((b) => !/headless/i.test(b.brand)).map(cleanBrand),
      fullVersionList: (probed.he?.fullVersionList ?? probed.brands ?? [])
        .filter((b) => !/headless/i.test(b.brand))
        .map(cleanBrand),
      platformVersion: probed.he?.platformVersion ?? '',
      screen: probed.screen,
      cores: probed.cores,
      memory: probed.memory,
      plugins: probed.plugins,
    };
    if (!native.brands.length) {
      native.brands = [
        { brand: 'Chromium', version: String(majorVersion) },
        { brand: 'Google Chrome', version: String(majorVersion) },
        { brand: 'Not_A Brand', version: '24' },
      ];
      native.fullVersionList = native.brands.map((b) => ({
        brand: b.brand,
        version: b.brand === 'Not_A Brand' ? '24.0.0.0' : (native.version ?? `${majorVersion}.0.0.0`),
      }));
    }
    if (
      headless ||
      /HeadlessChrome/i.test(String(version.userAgent ?? '')) ||
      hasTestingOrHeadless(probed.brands) ||
      browser.source === 'kernel'
    ) {
      // Only force metadata override when HeadlessChrome or Chrome for Testing
      // would otherwise advertise a non-desktop brand token. Do NOT force it on
      // a real windowed desktop Chrome just because about:blank lacks userAgentData.
      native.forceMetadata = true;
    }

    const { cfg, meta } = materialize(profile, native);
    const source = buildInjection(cfg);

    // --- session setup, applied to the page and to every later target
    const configured = new Set();

    const applyOverrides = async (sessionId) => {
      // Only call Emulation.setUserAgentOverride when UA/brand/OS actually needs
      // overriding (e.g. headless or portable Chromium kernel where sec-ch-ua
      // would otherwise advertise Chromium instead of Google Chrome).
      if (cfg.ua.mode === 'custom') {
        const params = {
          userAgent: cfg.ua.ua,
          acceptLanguage: cfg.languages.join(','),
          platform: cfg.ua.platform,
          userAgentMetadata: {
            brands: cfg.ua.brands.map((b) => ({ brand: b.brand, version: String(b.version) })),
            fullVersionList: (cfg.ua.fullVersionList ?? cfg.ua.brands).map((b) => ({
              brand: b.brand,
              version: String(b.version),
            })),
            fullVersion: cfg.ua.fullVersion,
            platform: cfg.ua.platformName,
            platformVersion: cfg.ua.platformVersion,
            architecture: cfg.ua.architecture,
            model: cfg.ua.model,
            mobile: false,
            bitness: cfg.ua.bitness,
            wow64: false,
          },
        };
        await state.cdp.send('Emulation.setUserAgentOverride', params, sessionId);
      }
      if (cfg.screen) {
        await state.cdp
          .send('Emulation.setDeviceMetricsOverride', {
            width: 0,
            height: 0,
            deviceScaleFactor: 0,
            mobile: false,
            screenWidth: cfg.screen.width,
            screenHeight: cfg.screen.height,
          }, sessionId)
          .catch(() => {});
      }
      if (cfg.geo) {
        // Without this the Geolocation API reports the real position (Wi-Fi
        // based) the moment the user clicks "allow" — far from the proxy IP.
        await state.cdp
          .send('Emulation.setGeolocationOverride', {
            latitude: cfg.geo.latitude,
            longitude: cfg.geo.longitude,
            accuracy: cfg.geo.accuracy ?? 50,
          }, sessionId)
          .catch((err) => log(`geo       override rejected: ${err.message}`));
      }
      if (cfg.timezone && cfg.timezone !== native.timezone) {
        await state.cdp.send('Emulation.setTimezoneOverride', { timezoneId: cfg.timezone }, sessionId).catch((err) => {
          log(`timezone  override rejected (${cfg.timezone}): ${err.message}`);
        });
      }
      if (cfg.locale && cfg.locale.toLowerCase() !== String(native.locale || '').toLowerCase()) {
        await state.cdp.send('Emulation.setLocaleOverride', { locale: cfg.locale }, sessionId).catch((err) => {
          // "Another locale override is already in effect" is expected when the
          // same target is reached through two sessions; it is not a failure.
          if (!/already in effect/.test(err.message)) {
            log(`locale    override rejected (${cfg.locale}): ${err.message}`);
          }
        });
      }
    };

    const configure = async (sessionId, targetInfo) => {
      // Deduplicate by target, not by session: browser-level auto-attach opens
      // a second session onto targets we already attached to by hand, and
      // registering the injection twice would run it twice per document.
      const key = targetInfo?.targetId ?? sessionId;
      if (configured.has(key)) {
        await state.cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
        return;
      }
      configured.add(key);
      const type = targetInfo?.type ?? 'page';
      const isWorker = type === 'worker' || type === 'service_worker' || type === 'shared_worker';
      try {
        if (!spoof) {
          // Deliberately un-spoofed run: used to produce a clean baseline for
          // the leak audit (diffing globals and native values).
        } else if (isWorker) {
          // Workers never receive addScriptToEvaluateOnNewDocument. They are
          // paused before their first line, so a single evaluate lands before
          // any worker code and covers the whole worker scope.
          const res = await state.cdp.send(
            'Runtime.evaluate',
            { expression: source, includeCommandLineAPI: false, awaitPromise: false, returnByValue: false },
            sessionId
          );
          if (res.exceptionDetails) {
            log(`worker    injection threw: ${res.exceptionDetails.text}`);
          } else {
            log(`session   ${type} ${sessionId.slice(0, 8)} injection=evaluate`);
          }
        } else {
          const documentLike = type === 'page' || type === 'iframe' || type === 'webview';
          if (documentLike) {
            await applyOverrides(sessionId);
            await state.cdp.send('Page.enable', {}, sessionId).catch(() => {});
            const added = await state.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId);
            log(`session   ${type} ${sessionId.slice(0, 8)} injection=${added.identifier}`);
            await state.cdp
              .send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId)
              .catch(() => {});
          }
        }
      } catch (err) {
        log(`session   setup failed for ${type}: ${err.message}`);
        if (type === 'page') throw err;
      } finally {
        await state.cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      }
    };

    await configure(state.pageSession, pageTarget);

    state.off = state.cdp.on((method, params) => {
      if (method === 'Target.attachedToTarget') {
        configure(params.sessionId, params.targetInfo).catch(() => {});
      }
    });

    // Browser-level auto-attach: new tabs and popups are paused until their
    // injection is in place, so nothing ever loads un-spoofed.
    await state.cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

    // Window size must stay smaller than the claimed monitor, otherwise
    // outerWidth > screen.availWidth is an obvious tell.
    const fitWindow = async () => {
      if (headless) return;
      try {
        const { windowId } = await state.cdp.send('Browser.getWindowForTarget', { targetId: pageTarget.targetId });
        await state.cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
        await state.cdp.send('Browser.setWindowBounds', {
          windowId,
          bounds: {
            left: 40,
            top: 40,
            width: meta.windowWidth,
            height: meta.windowHeight,
          },
        });
      } catch {
        /* headless has no window */
      }
    };

    const handle = {
      profile,
      browser,
      fingerprint: cfg,
      meta,
      native,
      cdp: state.cdp,
      proc: state.proc,
      bridge: state.bridge,
      pageSession: state.pageSession,
      targetId: pageTarget.targetId,
      controlPort: null,
      controlUrl: null,
      wsEndpoint: null,

      async getCookies() {
        const cookies = await syncCookiesToDisk();
        return cookies ?? readStoredCookies(profile.id);
      },

      async setCookies(cookiesInput, { clear = false } = {}) {
        if (clear) {
          await state.cdp.send('Storage.clearCookies').catch(() => {});
        }
        const normalized = (cookiesInput || []).map((c) => toCdpCookie(c)).filter(Boolean);
        if (normalized.length > 0) {
          await state.cdp.send('Storage.setCookies', { cookies: normalized });
        }
        return (await syncCookiesToDisk()) ?? normalized;
      },

      async screenshot() {
        const res = await state.cdp.send('Page.captureScreenshot', { format: 'png' }, state.pageSession);
        return res.data;
      },

      async evaluate(expression) {
        const res = await state.cdp.send(
          'Runtime.evaluate',
          { expression, awaitPromise: true, returnByValue: true },
          state.pageSession
        );
        if (res.exceptionDetails) {
          throw new Error(`evaluate failed: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
        }
        return res.result.value;
      },

      async navigate(url) {
        const loaded = new Promise((resolve) => {
          const timer = setTimeout(() => {
            off();
            resolve(false);
          }, 30000);
          const off = state.cdp.on((method, _params, sessionId) => {
            if (method === 'Page.loadEventFired' && sessionId === state.pageSession) {
              clearTimeout(timer);
              off();
              resolve(true);
            }
          });
        });
        const result = await state.cdp.send('Page.navigate', { url }, state.pageSession);
        if (result.errorText) throw new Error(`navigation failed: ${result.errorText}`);
        await loaded;
        return result;
      },

      async close() {
        await cleanup({ closeBrowser: true });
      },

      waitForExit: () => exitPromise,
    };

    // Inject stored cookies before navigating to the initial URL
    const initialCookies = readStoredCookies(profile.id);
    if (initialCookies.length > 0) {
      try {
        const valid = initialCookies.map((c) => toCdpCookie(c)).filter(Boolean);
        if (valid.length > 0) {
          await state.cdp.send('Storage.setCookies', { cookies: valid });
          log(`cookies   injected ${valid.length} stored cookies`);
        }
      } catch (err) {
        log(`cookies   initial injection failed: ${err.message}`);
      }
    }

    // Periodically persist live cookies & open tabs so state survives crashes
    state.cookieTimer = setInterval(() => {
      syncCookiesToDisk().catch(() => {});
      syncTabsToDisk().catch(() => {});
    }, 5000);
    state.cookieTimer.unref?.();

    // Start local control server (CDP WebSocket bridge + HTTP RPC for scripts & UI)
    if (opts.controlServer !== false) {
      const ctrl = await startControlServer({ handle, state, version, cfg }).catch((err) => {
        log(`control   failed to start: ${err.message}`);
        return null;
      });
      if (ctrl) {
        state.controlServer = ctrl.server;
        handle.controlPort = ctrl.port;
        handle.controlUrl = ctrl.controlUrl;
        // Prefer Chrome's direct CDP WebSocket URL when running over port
        // transport so Playwright/Puppeteer get their own isolated CDP session.
        handle.wsEndpoint = directWsUrl || ctrl.wsEndpoint;
        const rtInfo = {
          id: profile.id,
          pid: process.pid,
          browserPid: state.proc.pid,
          debugPort: debugPort || ctrl.port,
          controlPort: ctrl.port,
          controlUrl: ctrl.controlUrl,
          wsEndpoint: handle.wsEndpoint,
          startedAt: new Date().toISOString(),
        };
        try {
          fs.writeFileSync(runtimePath(profile.id), JSON.stringify(rtInfo, null, 2), 'utf8');
        } catch {
          /* ignore */
        }
        log(`control   ${ctrl.controlUrl} (ws: ${handle.wsEndpoint})`);
      }
    }

    await fitWindow();
    if (!headless && state.proc?.pid) {
      setWindowAppUserModelId(state.proc.pid, profile.id, profile.name, browser.exe);
    }

    if (startUrl && startUrl !== 'about:blank') {
      log(`navigate  ${startUrl}`);
      await handle.navigate(startUrl).catch((err) => log(`navigate  ${err.message}`));
    } else if (startUrl === null && !headless) {
      // Normal UI launch: restore the exact tabs left open from last session
      const savedTabs = readStoredTabs(profile.id);
      if (savedTabs.length > 0) {
        log(`tabs      restoring ${savedTabs.length} saved tab(s)`);
        await handle.navigate(savedTabs[0]).catch((err) => log(`tabs      ${err.message}`));
        for (let i = 1; i < savedTabs.length; i++) {
          await state.cdp.send('Target.createTarget', { url: savedTabs[i] }).catch(() => {});
        }
      } else {
        await handle.navigate('https://www.google.com/').catch(() => {});
      }
    }

    await syncCookiesToDisk().catch(() => {});

    opts.onReady?.(handle);
    return handle;
  } catch (err) {
    await cleanup({ closeBrowser: true });
    throw err;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Local control server on 127.0.0.1:<port> for a running browser profile.
 * Exposes:
 *   - Standard CDP HTTP discovery (/json/version, /json/list) + WebSocket
 *     endpoint (/devtools/browser) so Playwright, Puppeteer and custom CDP
 *     scripts can attach while Chrome itself still runs over a hidden pipe
 *     and every new tab still gets anti-detect injection automatically.
 *   - Simple REST endpoints (/cookies, /navigate, /eval, /screenshot, /stop)
 *     for scripts and the UI panel.
 */
async function startControlServer({ handle, state, version, cfg }) {
  let port = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    try {
      if (req.method === 'GET' && (url.pathname === '/json/version' || url.pathname === '/json/version/')) {
        return sendJson(res, 200, {
          Browser: version.product || 'Chrome',
          'Protocol-Version': version.protocolVersion || '1.3',
          'User-Agent': cfg.ua.ua,
          'V8-Version': version.jsVersion || '',
          'WebKit-Version': '537.36',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser`,
        });
      }

      if (req.method === 'GET' && (url.pathname === '/json' || url.pathname === '/json/list' || url.pathname === '/json/')) {
        const { targetInfos } = await state.cdp.send('Target.getTargets');
        const list = (targetInfos || [])
          .filter((t) => t.type === 'page')
          .map((t) => ({
            id: t.targetId,
            type: t.type,
            title: t.title || '',
            url: t.url || '',
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser`,
          }));
        return sendJson(res, 200, list);
      }

      if (req.method === 'GET' && url.pathname === '/cookies') {
        const cookies = await handle.getCookies();
        return sendJson(res, 200, { ok: true, cookies });
      }

      if (req.method === 'POST' && url.pathname === '/cookies') {
        const body = await readJsonBody(req);
        const cookies = await handle.setCookies(body.cookies || [], { clear: Boolean(body.clear) });
        if (body.reload) {
          await state.cdp.send('Page.reload', {}, state.pageSession).catch(() => {});
        }
        return sendJson(res, 200, { ok: true, count: cookies.length, cookies });
      }

      if (req.method === 'POST' && url.pathname === '/navigate') {
        const body = await readJsonBody(req);
        await handle.navigate(body.url);
        return sendJson(res, 200, { ok: true, url: body.url });
      }

      if (req.method === 'POST' && url.pathname === '/eval') {
        const body = await readJsonBody(req);
        const value = await handle.evaluate(body.expression);
        return sendJson(res, 200, { ok: true, result: value });
      }

      if (req.method === 'GET' && url.pathname === '/screenshot') {
        const data = await handle.screenshot();
        return sendJson(res, 200, { ok: true, data });
      }

      if (req.method === 'POST' && url.pathname === '/stop') {
        sendJson(res, 200, { ok: true });
        setTimeout(() => handle.close().catch(() => {}), 50);
        return;
      }

      sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const clientWs = WebSocketClient.acceptUpgrade(req, socket, head);
    if (!clientWs) return;

    const offEvent = state.cdp.on((method, params, sessionId) => {
      const evt = { method, params };
      if (sessionId) evt.sessionId = sessionId;
      clientWs.send(JSON.stringify(evt));
    });

    clientWs.onMessage = async (text) => {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (msg.id === undefined || !msg.method) return;
      try {
        const rawReply = await state.cdp.forwardCommand(msg);
        const out = { id: msg.id };
        if (rawReply.error) out.error = rawReply.error;
        else out.result = rawReply.result ?? {};
        if (msg.sessionId) out.sessionId = msg.sessionId;
        clientWs.send(JSON.stringify(out));
      } catch (err) {
        const out = { id: msg.id, error: { code: -32000, message: err.message } };
        if (msg.sessionId) out.sessionId = msg.sessionId;
        clientWs.send(JSON.stringify(out));
      }
    };

    clientWs.onClose = () => {
      offEvent();
    };
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  port = server.address().port;
  return {
    server,
    port,
    controlUrl: `http://127.0.0.1:${port}`,
    wsEndpoint: `ws://127.0.0.1:${port}/devtools/browser`,
  };
}
