import { mulberry32, pick, randInt, normalizeLocale, fnv32 } from './util.mjs';

/**
 * Supported Chrome majors. Anything outside this range exists but is either
 * too old to be plausible on a working machine or newer than this build knows
 * how to describe.
 */
export const CHROME_MAJORS = [150, 151, 152, 153, 154, 155, 156, 157, 158, 159];

/**
 * Real-world share of a Chrome major relative to the newest stable release.
 * Chrome auto-updates, so most of a genuine audience sits on the latest one or
 * two majors; a fleet spread evenly over eight versions is itself a pattern.
 * Index = how many majors behind the newest.
 */
const VERSION_SHARE = [0.52, 0.26, 0.11, 0.05, 0.03, 0.015, 0.01, 0.005];

/**
 * Picks a major for a new profile so that a batch of profiles has the same
 * version distribution as real traffic. `newest` is the newest major the
 * installed engine can honestly claim (never above the real engine).
 */
export function pickFleetMajor(rng, newest, { spread = 3 } = {}) {
  const weights = VERSION_SHARE.slice(0, Math.max(1, spread + 1));
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i];
    if (r <= 0) return Math.max(CHROME_MAJORS[0], newest - i);
  }
  return newest;
}

/**
 * Brand list exactly as Chromium generates it
 * (components/embedder_support/user_agent_utils.cc, GenerateBrandVersionList):
 * the GREASE brand's characters, its version and the order of all three
 * entries are all derived from the major version. Shipping one fixed order
 * ("Chromium, Google Chrome, Not_A Brand;v=24") for every version is a
 * one-line detection: that order is only real for majors where major % 6 == 5.
 */
export function chromeBrands(major, brandName = 'Google Chrome', fullVersion = null) {
  const chars = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
  const greaseVersions = ['8', '99', '24'];
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  const seed = Number(major);
  const order = orders[seed % 6];
  const greaseBrand = `Not${chars[seed % chars.length]}A${chars[(seed + 1) % chars.length]}Brand`;
  const greaseMajor = greaseVersions[seed % greaseVersions.length];

  const brands = new Array(3);
  const full = new Array(3);
  brands[order[0]] = { brand: greaseBrand, version: greaseMajor };
  brands[order[1]] = { brand: 'Chromium', version: String(major) };
  brands[order[2]] = { brand: brandName, version: String(major) };
  const fv = fullVersion ?? `${major}.0.0.0`;
  full[order[0]] = { brand: greaseBrand, version: `${greaseMajor}.0.0.0` };
  full[order[1]] = { brand: 'Chromium', version: fv };
  full[order[2]] = { brand: brandName, version: fv };
  return { brands, fullVersionList: full };
}

/**
 * GPU pool. Every entry carries the OS it belongs to, so an impossible
 * combination (Apple Metal on Windows) is caught by the consistency validator
 * instead of shipping.
 */
const GPUS = {
  'intel-uhd': {
    os: 'win',
    vendor: 'Google Inc. (Intel)',
    renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E9B) Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
  'intel-iris': {
    os: 'win',
    vendor: 'Google Inc. (Intel)',
    renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x00009A49) Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
  'nvidia-1660': {
    os: 'win',
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER (0x000021C4) Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
  'amd-580': {
    os: 'win',
    vendor: 'Google Inc. (AMD)',
    renderer: 'ANGLE (AMD, AMD Radeon RX 580 2048SP (0x00006FDF) Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
  'apple-m1': {
    os: 'mac',
    vendor: 'Google Inc. (Apple)',
    renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)',
  },
  'apple-m2pro': {
    os: 'mac',
    vendor: 'Google Inc. (Apple)',
    renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)',
  },
  'mesa-intel': {
    os: 'linux',
    vendor: 'Google Inc. (Intel)',
    renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)',
  },
  'mesa-amd': {
    os: 'linux',
    vendor: 'Google Inc. (AMD)',
    renderer: 'ANGLE (AMD, AMD Radeon RX 6700 XT (RADV NAVI22), OpenGL 4.6)',
  },
};

const GPUS_BY_OS = {
  win: ['intel-uhd', 'intel-iris', 'nvidia-1660', 'amd-580'],
  mac: ['apple-m1', 'apple-m2pro'],
  linux: ['mesa-intel', 'mesa-amd'],
};

/** GPU catalogue for the dashboard: key, OS and the human-readable renderer. */
export function gpuCatalog() {
  return Object.entries(GPUS).map(([key, g]) => ({
    key,
    os: g.os,
    label: g.renderer.replace(/^ANGLE \([^,]+, /, '').replace(/ \(0x[0-9A-F]+\)/i, '').replace(/ Direct3D11.*$|, OpenGL.*$|, Unspecified.*$/, ''),
  }));
}

/**
 * Archetypes are the answer to "make them look alike": profiles built from the
 * same archetype describe the same *model* of machine, so a farm of accounts
 * looks like ten people who bought the same laptop, not ten impossible
 * one-of-a-kind computers. Only the noise and the locale differ.
 */
export const ARCHETYPES = {
  auto: { label: 'авто (из seed)' },
  'win-office': {
    label: 'Windows · офисный ПК',
    os: 'win',
    screen: '1920x1080',
    cores: [4, 8],
    memory: [8],
    gpus: ['intel-uhd', 'intel-iris'],
    taskbar: 40,
  },
  'win-gaming': {
    label: 'Windows · игровой ПК',
    os: 'win',
    screen: '2560x1440',
    cores: [12, 16],
    memory: [8],
    gpus: ['nvidia-1660', 'amd-580'],
    taskbar: 40,
  },
  'win-laptop': {
    label: 'Windows · ноутбук',
    os: 'win',
    screen: '1536x864',
    cores: [8],
    memory: [8],
    gpus: ['intel-iris'],
    taskbar: 40,
  },
  'mac-air': {
    label: 'macOS · MacBook Air',
    os: 'mac',
    screen: '1512x982',
    cores: [8],
    memory: [8],
    gpus: ['apple-m1'],
    taskbar: 25,
  },
  'linux-dev': {
    label: 'Linux · рабочая станция',
    os: 'linux',
    screen: '1920x1080',
    cores: [8, 16],
    memory: [8],
    gpus: ['mesa-intel', 'mesa-amd'],
    taskbar: 27,
  },
};

const SCREENS = {
  win: [
    { width: 1920, height: 1080, taskbar: 40 },
    { width: 1536, height: 864, taskbar: 40 },
    { width: 2560, height: 1440, taskbar: 40 },
    { width: 1366, height: 768, taskbar: 40 },
    { width: 1920, height: 1200, taskbar: 40 },
  ],
  mac: [
    { width: 1512, height: 982, taskbar: 25 },
    { width: 1728, height: 1117, taskbar: 25 },
    { width: 2560, height: 1440, taskbar: 25 },
  ],
  linux: [
    { width: 1920, height: 1080, taskbar: 27 },
    { width: 2560, height: 1440, taskbar: 27 },
    { width: 1366, height: 768, taskbar: 27 },
  ],
};

const UA_TEMPLATES = {
  win: (v) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`,
  mac: (v) => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`,
  linux: (v) => `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`,
};

function uaFor(os, major, edge) {
  const base = UA_TEMPLATES[os](major);
  return edge ? `${base} Edg/${major}.0.0.0` : base;
}

const PLATFORM_STRINGS = { win: 'Win32', mac: 'MacIntel', linux: 'Linux x86_64' };
const UA_PLATFORM_NAMES = { win: 'Windows', mac: 'macOS', linux: 'Linux' };

// Windows: 10.0.0 = Win10 21H2+, 15.0.0 = Win11 22H2/23H2, 19.0.0 = Win11 24H2+.
const PLATFORM_VERSIONS = {
  win: ['19.0.0', '19.0.0', '15.0.0', '10.0.0'],
  mac: ['15.6.1', '26.1.0', '14.7.6'],
  linux: ['6.8.0', '6.11.0', '6.5.0'],
};

const REGION_TZ = {
  RU: 'Europe/Moscow', BY: 'Europe/Minsk', KZ: 'Asia/Almaty', UA: 'Europe/Kyiv',
  US: 'America/New_York', CA: 'America/Toronto', BR: 'America/Sao_Paulo', MX: 'America/Mexico_City',
  DE: 'Europe/Berlin', FR: 'Europe/Paris', GB: 'Europe/London', IT: 'Europe/Rome',
  ES: 'Europe/Madrid', NL: 'Europe/Amsterdam', PL: 'Europe/Warsaw', TR: 'Europe/Istanbul',
  AE: 'Asia/Dubai', IN: 'Asia/Kolkata', SG: 'Asia/Singapore', JP: 'Asia/Tokyo',
  KR: 'Asia/Seoul', CN: 'Asia/Shanghai', ID: 'Asia/Jakarta', VN: 'Asia/Ho_Chi_Minh',
  IL: 'Asia/Jerusalem', AU: 'Australia/Sydney', ZA: 'Africa/Johannesburg',
};

const TZ_REGION = Object.fromEntries(Object.entries(REGION_TZ).map(([region, tz]) => [tz, region]));

/** BCP-47 list derived from a locale, matching what Chrome reports for that UI language. */
export function languageList(locale) {
  const norm = normalizeLocale(locale);
  const [lang] = norm.split('-');
  const out = [norm, lang];
  if (lang !== 'en') out.push('en-US', 'en');
  return [...new Set(out)];
}

export function timezoneForLocale(locale, fallback = 'Europe/Moscow') {
  const region = normalizeLocale(locale).split('-')[1];
  return REGION_TZ[region?.toUpperCase()] ?? fallback;
}

function nativeOs(platformString) {
  const p = String(platformString ?? '');
  if (p.startsWith('Win')) return 'win';
  if (p.startsWith('Mac')) return 'mac';
  return 'linux';
}

function hostOs() {
  if (process.platform === 'darwin') return 'mac';
  if (process.platform === 'linux') return 'linux';
  return 'win';
}

/**
 * Screen selection, shared by the real launch path and the pre-launch preview.
 * The first random draw from the profile seed must be the same in both, so this
 * stays a single function called with a freshly seeded generator.
 */
function pickScreen(profile, rng, os, archetype) {
  const fallbackTaskbar = archetype?.taskbar ?? (os === 'mac' ? 25 : 40);
  if (typeof profile.screen === 'string' && /^\d+x\d+/.test(profile.screen)) {
    const [width, height] = profile.screen.split('x').map(Number);
    return { width, height, taskbar: fallbackTaskbar };
  }
  if (archetype?.screen) {
    const [width, height] = archetype.screen.split('x').map(Number);
    return { width, height, taskbar: fallbackTaskbar };
  }
  return pick(rng, SCREENS[os] ?? SCREENS.win);
}

/**
 * Geometry a profile will claim, resolvable without a running browser. Used to
 * size the window before launch, so innerWidth/outerWidth are physically real
 * and still fit inside the spoofed monitor.
 */
export function previewGeometry(profile) {
  const archetype = ARCHETYPES[profile.archetype] ?? null;
  const os = profile.os && profile.os !== 'auto' ? profile.os : (archetype?.os ?? hostOs());
  const rng = mulberry32((profile.seed ?? 0) >>> 0);
  const screen = pickScreen(profile, rng, os, archetype);
  return {
    os,
    screen: {
      width: screen.width,
      height: screen.height,
      availWidth: screen.width,
      availHeight: screen.height - screen.taskbar,
    },
    windowWidth: Math.min(screen.width - 80, 1280),
    windowHeight: Math.min(screen.height - screen.taskbar - 60, 800),
  };
}

const CHROME_STABLE_BUILDS = {
  150: '150.0.7871.124',
  151: '151.0.7922.138',
  152: '152.0.7977.82',
  153: '153.0.8010.52',
  154: '154.0.8037.92',
  155: '155.0.8059.84',
  156: '156.0.8078.80',
  157: '157.0.8103.78',
  158: '158.0.8129.64',
  159: '159.0.8154.113',
};

/**
 * Resolves the requested Chrome version. When matching the installed engine
 * (`auto` or same major), the real build number from the binary is always used.
 */
export function resolveChromeVersion(requested, nativeVersion, seed = 0) {
  const nativeFull = String(nativeVersion ?? '0.0.0.0');
  const [natMajor, , natBranch, natPatch] = nativeFull.split('.').map(Number);
  // Chromium snapshot builds have patch ".0" (e.g. 155.0.8059.0), which no
  // real Google Chrome Stable release ever ships with. Replace ".0" with the
  // real stable build number for that major.
  const effectiveNativeFull =
    natPatch === 0 && CHROME_STABLE_BUILDS[natMajor] ? CHROME_STABLE_BUILDS[natMajor] : nativeFull;
  const patchWasZero = effectiveNativeFull !== nativeFull;

  if (requested === undefined || requested === null || requested === '' || requested === 'auto') {
    return { major: natMajor, full: effectiveNativeFull, spoofed: patchWasZero };
  }

  const raw = String(requested).trim();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(raw)) {
    const major = Number(raw.split('.')[0]);
    return { major, full: raw, spoofed: major !== natMajor || raw !== nativeFull };
  }
  if (/^\d+$/.test(raw)) {
    const major = Number(raw);
    if (major < 100 || major > 200) throw new Error(`неправдоподобная версия Chrome: ${major}`);
    if (major === natMajor) return { major, full: effectiveNativeFull, spoofed: patchWasZero };
    const known = CHROME_STABLE_BUILDS[major];
    if (known) return { major, full: known, spoofed: true };
    const branch = Math.max(1000, Math.round((natBranch || 7000) - ((natMajor || 157) - major) * 62));
    const patch = 60 + (fnv32(`chrome-${major}`) % 140);
    const full = `${major}.0.${branch}.${patch}`;
    return { major, full, spoofed: true };
  }
  throw new Error(`не понимаю версию Chrome: "${requested}" (ожидается 152 или 152.0.7977.82)`);
}

/**
 * Turns a profile plus the facts probed from the live browser into the exact
 * configuration the injection layer will enforce.
 *
 * Precedence for every trait: explicit profile value > archetype > live machine.
 */
export function materialize(profile, native) {
  const rng = mulberry32(profile.seed >>> 0);
  const realOs = nativeOs(native.platform);

  const archetype = ARCHETYPES[profile.archetype] ?? null;
  const os = profile.os && profile.os !== 'auto' ? profile.os : (archetype?.os ?? realOs);
  const crossOs = os !== realOs;

  const version = resolveChromeVersion(profile.chromeVersion, native.version, profile.seed ?? 0);
  const custom = profile.ua === 'custom' || crossOs;
  const metadataMode = custom || version.spoofed || Boolean(native.forceMetadata);
  // Edge and Chrome share an engine but not a brand: an Edge binary must keep
  // claiming Edge, or Edge-only APIs and the "Edg/" token contradict it.
  const isEdge = (native.brands ?? []).some((b) => /Microsoft Edge/.test(b.brand)) || /Edg\//.test(native.userAgent ?? '');
  const brandName = isEdge ? 'Microsoft Edge' : 'Google Chrome';
  const uaString = custom || version.spoofed ? uaFor(os, version.major, isEdge) : native.userAgent;

  const locale = normalizeLocale(profile.locale ?? native.locale ?? 'en-US');
  const languages = profile.languages?.length ? profile.languages.slice() : languageList(locale);
  const timezone =
    !profile.timezone || profile.timezone === 'auto'
      ? (crossOs ? timezoneForLocale(locale) : native.timezone || timezoneForLocale(locale))
      : profile.timezone;

  // --- screen
  const screen = pickScreen(profile, rng, os, archetype);
  const taskbar = screen.taskbar;

  // --- gpu
  let gpuKey = null;
  if (profile.webgl !== 'native') {
    const allowed = archetype?.gpus ?? GPUS_BY_OS[os] ?? GPUS_BY_OS.win;
    if (typeof profile.webgl === 'string' && GPUS[profile.webgl]) gpuKey = profile.webgl;
    else gpuKey = pick(rng, allowed);
  }
  const gpu = gpuKey ? GPUS[gpuKey] : null;

  // --- hardware
  const coresPool = archetype?.cores ?? [4, 8, 8, 12, 16];
  const memoryPool = archetype?.memory ?? [8];
  const cores = typeof profile.hardware?.cores === 'number' ? profile.hardware.cores : pick(rng, coresPool);
  const memory = typeof profile.hardware?.memory === 'number' ? profile.hardware.memory : pick(rng, memoryPool);

  // --- client hints
  // Brand order and GREASE entry follow Chromium's own per-major algorithm.
  const generated = chromeBrands(version.major, brandName, version.full);
  const synth = version.spoofed || custom || !native.brands?.length || native.forceMetadata;
  const brands = synth ? generated.brands : native.brands;
  const fullVersionList = synth ? generated.fullVersionList : native.fullVersionList;

  const screenBox = {
    width: screen.width,
    height: screen.height,
    availWidth: screen.width,
    availHeight: screen.height - taskbar,
    availLeft: 0,
    availTop: 0,
    colorDepth: 24,
    pixelDepth: 24,
  };

  const cfg = {
    ua: {
      mode: metadataMode ? 'custom' : 'native',
      ua: uaString,
      appVersion: uaString.replace(/^Mozilla\//, ''),
      platform: custom ? PLATFORM_STRINGS[os] : native.platform,
      brands,
      fullVersionList,
      fullVersion: version.spoofed || custom ? version.full : (native.version ?? version.full),
      platformVersion: native.platformVersion || pick(rng, PLATFORM_VERSIONS[os]),
      platformName: UA_PLATFORM_NAMES[os],
      architecture: 'x86',
      bitness: '64',
      model: '',
      mobile: false,
      wow64: false,
    },
    languages,
    hardware: { cores, memory },
    screen: screenBox,
    timezone,
    locale,
    webgl: gpu
      ? { unmaskedVendor: gpu.vendor, unmaskedRenderer: gpu.renderer, vendor: 'WebKit', renderer: 'WebKit WebGL' }
      : null,
    canvas: {
      seed: (profile.seed ^ fnv32('canvas')) >>> 0,
      noise: profile.canvas?.noise ?? 0.5,
    },
    audio: {
      seed: (profile.seed ^ fnv32('audio')) >>> 0,
      noise: profile.audio?.noise ?? 0.35,
    },
    webrtc: profile.webrtc ?? 'spoof',
    webrtcIp: profile.publicIp || null,
    geo:
      profile.geo && Number.isFinite(Number(profile.geo.latitude)) && Number.isFinite(Number(profile.geo.longitude))
        ? { latitude: Number(profile.geo.latitude), longitude: Number(profile.geo.longitude), accuracy: Number(profile.geo.accuracy) || 50 }
        : null,
    webdriver: false,
    plugins: null,
    media: { devices: 0 },
    connection: null,
    debug: Boolean(process.env.ANTIDETECT_DEBUG),
  };

  const windowWidth = Math.min(screen.width - 80, 1280);
  const windowHeight = Math.min(screen.height - taskbar - 60, 800);

  const meta = {
    os,
    realOs,
    crossOs,
    archetype: profile.archetype && profile.archetype !== 'auto' ? profile.archetype : null,
    locale,
    timezone,
    uaMode: metadataMode ? 'custom' : 'native',
    gpuKey,
    version,
    nativeMajor: Number(String(native.version ?? '0').split('.')[0]) || 0,
    isEdge,
    windowWidth,
    windowHeight,
  };

  meta.consistency = checkConsistency(cfg, meta);
  return { cfg, meta };
}

/**
 * Cross-checks the values that a fingerprinting script (or a support engineer)
 * would compare against each other. Every entry here has caused a real
 * detection somewhere: a UA that says 152 while Sec-CH-UA says 157 is easier to
 * spot than any single spoofed value.
 */
export function checkConsistency(cfg, meta) {
  const out = [];
  const add = (name, ok, severity, detail) => out.push({ name, ok: Boolean(ok), severity, detail });

  const uaMajor = Number(/Chrome\/(\d+)/.exec(cfg.ua.ua)?.[1] ?? 0);
  const brandMajor = Number(cfg.ua.brands.find((b) => b.brand === 'Google Chrome')?.version ?? 0);
  const fullMajor = Number(String(cfg.ua.fullVersion).split('.')[0]);

  add(
    'мажор UA / Sec-CH-UA / fullVersion совпадают',
    uaMajor === brandMajor && brandMajor === fullMajor && uaMajor > 0,
    'critical',
    `UA=${uaMajor} CH=${brandMajor} full=${fullMajor}`
  );

  if (meta.nativeMajor && meta.version?.spoofed) {
    const gap = meta.nativeMajor - meta.version.major;
    add(
      'заявленная версия не новее реального движка',
      gap >= 0,
      'critical',
      `заявлено ${meta.version.major}, движок ${meta.nativeMajor}: у старого движка нет API новой версии — палится feature-detect'ом`
    );
    add(
      'разрыв версия/движок не больше 2 мажоров',
      gap <= 2,
      'warn',
      `движок ${meta.nativeMajor} vs заявлено ${meta.version.major} (разница ${gap}); новые API, которых нет в ${meta.version.major}, видны скриптам`
    );
  }

  const expected = chromeBrands(uaMajor, meta.isEdge ? 'Microsoft Edge' : 'Google Chrome').brands;
  add(
    'Sec-CH-UA (бренды, GREASE, порядок) как у настоящего Chrome этой версии',
    cfg.ua.mode !== 'custom' || JSON.stringify(cfg.ua.brands) === JSON.stringify(expected),
    'critical',
    cfg.ua.brands.map((b) => `${b.brand};v=${b.version}`).join(', ')
  );

  const platformOk =
    (meta.os === 'win' && cfg.ua.platform === 'Win32' && cfg.ua.platformName === 'Windows') ||
    (meta.os === 'mac' && cfg.ua.platform === 'MacIntel' && cfg.ua.platformName === 'macOS') ||
    (meta.os === 'linux' && cfg.ua.platform.startsWith('Linux') && cfg.ua.platformName === 'Linux');
  add('navigator.platform соответствует ОС', platformOk, 'critical', `${cfg.ua.platform} / ${cfg.ua.platformName}`);

  add(
    'UA-строка соответствует заявленной ОС',
    /Windows NT/.test(cfg.ua.ua) === (meta.os === 'win') &&
      /Macintosh/.test(cfg.ua.ua) === (meta.os === 'mac') &&
      /X11; Linux/.test(cfg.ua.ua) === (meta.os === 'linux'),
    'critical',
    meta.os
  );

  add(
    'availHeight меньше height (место под панель задач)',
    cfg.screen.availHeight < cfg.screen.height && cfg.screen.availWidth <= cfg.screen.width,
    'warn',
    `${cfg.screen.availWidth}x${cfg.screen.availHeight} vs ${cfg.screen.width}x${cfg.screen.height}`
  );

  add(
    'окно помещается в заявленный экран',
    meta.windowWidth <= cfg.screen.availWidth && meta.windowHeight <= cfg.screen.availHeight,
    'critical',
    `${meta.windowWidth}x${meta.windowHeight} / ${cfg.screen.availWidth}x${cfg.screen.availHeight}`
  );

  add(
    'languages[0] совпадает с локалью',
    String(cfg.languages[0]).toLowerCase() === String(cfg.locale).toLowerCase(),
    'warn',
    `${cfg.languages[0]} / ${cfg.locale}`
  );

  const tzRegion = TZ_REGION[cfg.timezone];
  const localeRegion = String(cfg.locale).split('-')[1]?.toUpperCase();
  add(
    'таймзона не противоречит региону локали',
    !tzRegion || !localeRegion || tzRegion === localeRegion,
    'warn',
    `${cfg.timezone} / ${localeRegion ?? '—'}`
  );

  if (cfg.webgl) {
    const gpuOs = Object.values(GPUS).find((g) => g.renderer === cfg.webgl.unmaskedRenderer)?.os;
    add('GPU соответствует ОС', !gpuOs || gpuOs === meta.os, 'critical', gpuOs ?? 'неизвестно');
  }

  add(
    'кросс-ОС подмена не включена без необходимости',
    !meta.crossOs || meta.os === meta.realOs || cfg.ua.mode === 'custom',
    'warn',
    meta.crossOs ? `${meta.realOs} -> ${meta.os}` : 'native'
  );

  return out;
}

export function consistencySummary(checks) {
  const bad = checks.filter((c) => !c.ok);
  return {
    ok: bad.length === 0,
    critical: bad.filter((c) => c.severity === 'critical').length,
    warnings: bad.filter((c) => c.severity !== 'critical').length,
    problems: bad,
  };
}
