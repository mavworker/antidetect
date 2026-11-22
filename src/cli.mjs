#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectBrowsers } from './browsers.mjs';
import { createProfile, deleteProfile, listProfiles, resolveProfile, writeProfile, userDataDir } from './profiles.mjs';
import { launchProfile } from './launcher.mjs';
import { normalizeProxyInput } from './proxy/bridge.mjs';
import { checkProxy } from './ipcheck.mjs';
import { CHROME_MAJORS, ARCHETYPES } from './fingerprint.mjs';

const tty = process.stdout.isTTY;
const c = {
  dim: (s) => (tty ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s) => (tty ? `\x1b[1m${s}\x1b[0m` : s),
  green: (s) => (tty ? `\x1b[32m${s}\x1b[0m` : s),
  red: (s) => (tty ? `\x1b[31m${s}\x1b[0m` : s),
  yellow: (s) => (tty ? `\x1b[33m${s}\x1b[0m` : s),
  cyan: (s) => (tty ? `\x1b[36m${s}\x1b[0m` : s),
};

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[key] = true;
      else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function coerce(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null') return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (/^-?\d*\.\d+$/.test(value)) return Number(value);
  return value;
}

function setDeep(target, dottedKey, value) {
  const parts = dottedKey.split('.');
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof cursor[parts[i]] !== 'object' || cursor[parts[i]] === null) cursor[parts[i]] = {};
    cursor = cursor[parts[i]];
  }
  cursor[parts[parts.length - 1]] = value;
}

const HELP = `${c.bold('antidetect')} — Chromium anti-detect browser

${c.bold('Профили')}
  new <name> [opts]        создать профиль
  list                     список профилей
  show <ref>               показать профиль (JSON)
  set <ref> k=v ...        изменить поля (можно точками: canvas.noise=0.8)
  rm <ref>                 удалить профиль вместе с данными

${c.bold('Запуск')}
  (без аргументов) / app   панель управления в отдельном окне
  launch <ref> [--url U]   открыть браузер с этим профилем
  ui [--port N]            панель управления (только сервер)

${c.bold('Диагностика')}
  browsers                 найденные Chromium-браузеры
  ip <ref>                 проверить внешний IP через прокси профиля
  test [ref]               автотест подмены отпечатков

${c.bold('Опции new/set')}
  --proxy socks5://user:pass@host:1080   (http:// и https:// тоже)
  --os win|mac|linux|auto     auto = не врать про платформу (по умолчанию)
  --locale ru-RU              язык и Accept-Language
  --timezone Europe/Moscow    auto = из локали
  --screen 1920x1080          auto = из пула реалистичных разрешений
  --cores 8 --memory 8        auto = из пула
  --webgl native              native = не подменять GPU
  --ua native|custom          custom = собрать UA строкой
  --browser chrome|edge|chromium|brave
  --chrome 150..157|auto      какую версию Chrome заявлять (auto = реальную)
  --archetype win-office|win-gaming|win-laptop|mac-air|linux-dev
  --seed 12345                фиксирует все производные значения
`;

async function cmdBrowsers() {
  const found = detectBrowsers();
  if (!found.length) {
    console.log(c.red('Не найдено ни одного Chromium-браузера.'));
    console.log(c.dim('Установите Google Chrome или Microsoft Edge, либо укажите --browser-path.'));
    return 1;
  }
  console.log(c.bold('Найденные браузеры:'));
  for (const b of found) {
    console.log(`  ${c.green('●')} ${b.channel.padEnd(9)} ${String(b.version ?? '?').padEnd(18)} ${c.dim(b.exe)}`);
  }
  return 0;
}

async function cmdNew(positional, flags) {
  const name = positional[0];
  if (!name) {
    console.error(c.red('Укажите имя профиля: antidetect new "Shop 1"'));
    return 1;
  }
  const input = {
    name,
    proxy: typeof flags.proxy === 'string' ? normalizeProxyInput(flags.proxy) : null,
    os: flags.os ?? 'auto',
    locale: flags.locale ?? 'ru-RU',
    timezone: flags.timezone ?? 'auto',
    screen: flags.screen ?? 'auto',
    ua: flags.ua ?? 'native',
    webgl: flags.webgl ?? 'auto',
    hardware: {
      cores: flags.cores ? Number(flags.cores) : 'auto',
      memory: flags.memory ? Number(flags.memory) : 'auto',
    },
    notes: typeof flags.notes === 'string' ? flags.notes : '',
  };
  if (flags.seed) input.seed = Number(flags.seed);
  if (flags.browser) input.browser = { channel: flags.browser, path: null };
  if (flags.chrome && flags.chrome !== 'auto') {
    const major = Number(flags.chrome);
    if (!CHROME_MAJORS.includes(major)) {
      console.error(c.red(`--chrome: поддерживаются ${CHROME_MAJORS[0]}..${CHROME_MAJORS.at(-1)}`));
      return 1;
    }
    input.chromeVersion = major;
  }
  if (flags.archetype) {
    if (!ARCHETYPES[flags.archetype]) {
      console.error(c.red(`--archetype: ${Object.keys(ARCHETYPES).join(', ')}`));
      return 1;
    }
    input.archetype = flags.archetype;
  }

  const profile = createProfile(input);
  console.log(`${c.green('✓')} профиль создан: ${c.bold(profile.name)} ${c.dim(profile.id)}`);
  console.log(c.dim(`  данные: ${userDataDir(profile.id)}`));
  return 0;
}

async function cmdList() {
  const all = listProfiles();
  if (!all.length) {
    console.log(c.dim('Профилей нет. Создайте: antidetect new "Shop 1"'));
    return 0;
  }
  const rows = all.map((p) => [
    p.name,
    p.id,
    p.proxy ? p.proxy.replace(/:\/\/([^:@]+):[^@]+@/, '://$1:***@') : 'direct',
    p.locale ?? '',
    String(p.launches ?? 0),
  ]);
  const head = ['NAME', 'ID', 'PROXY', 'LOCALE', 'RUNS'];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  console.log(c.bold(head.map((h, i) => h.padEnd(widths[i])).join('  ')));
  for (const r of rows) console.log(r.map((v, i) => String(v).padEnd(widths[i])).join('  '));
  return 0;
}

async function cmdShow(positional) {
  const profile = resolveProfile(positional[0]);
  console.log(JSON.stringify(profile, null, 2));
  return 0;
}

async function cmdSet(positional) {
  const ref = positional[0];
  const pairs = positional.slice(1);
  if (!ref || !pairs.length) {
    console.error(c.red('Использование: antidetect set <ref> key=value ...'));
    return 1;
  }
  const profile = resolveProfile(ref);
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) {
      console.error(c.red(`Ожидался key=value, получено: ${pair}`));
      return 1;
    }
    setDeep(profile, pair.slice(0, idx), coerce(pair.slice(idx + 1)));
  }
  writeProfile(profile);
  console.log(`${c.green('✓')} обновлён ${profile.name}`);
  return 0;
}

async function cmdRm(positional, flags) {
  const profile = deleteProfile(positional[0], { keepData: Boolean(flags['keep-data']) });
  console.log(`${c.green('✓')} удалён ${profile.name}`);
  return 0;
}

async function cmdLaunch(positional, flags) {
  const profile = resolveProfile(positional[0]);
  const log = flags.verbose ? (line) => console.error(c.dim(`  ${line}`)) : () => {};
  const startUrl = typeof flags.url === 'string' ? flags.url : null;

  console.log(`${c.bold(profile.name)} ${c.dim(profile.id)}`);
  console.log(c.dim(`  proxy: ${profile.proxy ?? 'direct'}   локаль: ${profile.locale}   экран: ${profile.screen}`));

  const handle = await launchProfile(profile, {
    headless: Boolean(flags.headless),
    startUrl,
    log,
  });

  const f = handle.fingerprint;
  console.log(
    `  ${c.cyan('UA')}       ${f.ua.ua}`
  );
  console.log(`  ${c.cyan('screen')}   ${f.screen.width}x${f.screen.height} (avail ${f.screen.availHeight})`);
  console.log(`  ${c.cyan('tz')}       ${f.timezone}   ${c.cyan('lang')} ${f.languages.join(',')}`);
  console.log(`  ${c.cyan('GPU')}      ${f.webgl ? f.webgl.unmaskedRenderer : 'native'}`);
  console.log(`  ${c.cyan('cores')}    ${f.hardware.cores}   ${c.cyan('mem')} ${f.hardware.memory}GB`);

  profile.lastLaunch = new Date().toISOString();
  profile.launches = (profile.launches ?? 0) + 1;
  writeProfile(profile);

  console.log(c.green('\n  Браузер запущен. Ctrl+C — закрыть.'));
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await handle.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await handle.waitForExit();
  await handle.close();
  console.log(c.dim('\n  Браузер закрыт.'));
  return 0;
}

async function cmdIp(positional) {
  let proxy = null;
  const ref = positional[0];
  if (ref) {
    try {
      const profile = resolveProfile(ref);
      proxy = profile.proxy;
    } catch {
      proxy = normalizeProxyInput(ref);
    }
  }
  if (!proxy) {
    console.log(c.yellow('У профиля нет прокси — проверяю прямой выход.'));
  }
  const out = await checkProxy(proxy);
  console.log(`${c.bold('IP')}        ${out.ip}`);
  console.log(`${c.bold('Гео')}       ${[out.country, out.region, out.city].filter(Boolean).join(', ') || '—'}`);
  console.log(`${c.bold('Таймзона')}  ${out.timezone ?? '—'}   ${c.bold('Локаль')} ${out.suggestedLocale ?? '—'}`);
  console.log(`${c.bold('Провайдер')} ${out.isp ?? '—'} ${out.asn ? `(${out.asn})` : ''}`);
  if (out.protocol) {
    console.log(`${c.bold('Протокол')}  ${out.protocol.toUpperCase()} (${out.latencyMs} мс)`);
  }
  return 0;
}

async function cmdTest(positional, flags) {
  const { isPackaged } = await import('./runtime-env.mjs');
  if (isPackaged) {
    console.error(c.red('Автотест доступен только из исходников: node src/cli.mjs test'));
    return 1;
  }
  const { runSelftest } = await import('../test/selftest.mjs');
  return runSelftest({ ref: positional[0], verbose: Boolean(flags.verbose) });
}

async function cmdUi(flags) {
  const { startUiServer, DEFAULT_UI_PORT } = await import('./ui/server.mjs');
  const server = await startUiServer({ port: flags.port ? Number(flags.port) : DEFAULT_UI_PORT });
  console.log(`${c.green('✓')} панель управления и API: ${c.bold(server.url)}`);
  console.log(c.dim('  Ctrl+C — остановить'));
  process.on('SIGINT', async () => {
    await server.close();
    process.exit(0);
  });
  await new Promise(() => {});
  return 0;
}

/**
 * Desktop mode (what the exe does on double-click): starts the panel server
 * and shows it in a frameless Chrome "app" window with its own throwaway
 * user-data-dir — never one of the spoofed profiles. Closing the window stops
 * the server; browsers launched from the panel keep running on their own.
 */
async function cmdApp(flags) {
  const fs = await import('node:fs');
  const { spawn } = await import('node:child_process');
  const { startUiServer, DEFAULT_UI_PORT } = await import('./ui/server.mjs');
  const { DATA_ROOT, openInBrowser } = await import('./runtime-env.mjs');
  const server = await startUiServer({ port: flags.port ? Number(flags.port) : DEFAULT_UI_PORT });
  console.log(`${c.green('✓')} панель управления и API: ${c.bold(server.url)}`);

  const browser = detectBrowsers()[0];
  if (!browser) {
    openInBrowser(server.url);
    await new Promise(() => {});
    return 0;
  }
  const panelDir = path.join(DATA_ROOT, '.panel');
  fs.mkdirSync(panelDir, { recursive: true });
  const proc = spawn(
    browser.exe,
    [
      `--app=${server.url}`,
      `--user-data-dir=${panelDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-extensions',
      '--window-size=1320,860',
      '--no-proxy-server',
    ],
    { stdio: 'ignore', windowsHide: false }
  );
  const { setPanelWindowIcon } = await import('./taskbar.mjs');
  if (proc.pid) setPanelWindowIcon(proc.pid, browser.exe);
  proc.once('error', () => openInBrowser(server.url));
  await new Promise((resolve) => proc.once('exit', resolve));
  await server.close();
  return 0;
}

export async function runCli(argv = process.argv.slice(2)) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional.shift();

  if (cmd === 'help' || flags.help) {
    console.log(HELP);
    return 0;
  }

  switch (cmd) {
    case undefined: case 'app': return cmdApp(flags);
    case 'browsers': return cmdBrowsers();
    case 'new': return cmdNew(positional, flags);
    case 'list': case 'ls': return cmdList();
    case 'show': return cmdShow(positional);
    case 'set': return cmdSet(positional);
    case 'rm': case 'delete': return cmdRm(positional, flags);
    case 'launch': case 'open': return cmdLaunch(positional, flags);
    case 'ip': return cmdIp(positional);
    case 'test': return cmdTest(positional, flags);
    case 'ui': return cmdUi(flags);
    default:
      console.error(c.red(`Неизвестная команда: ${cmd}`));
      console.log(HELP);
      return 1;
  }
}

export function runCliAndExit(argv) {
  runCli(argv)
    .then((code) => process.exit(code ?? 0))
    .catch((err) => {
      console.error(c.red(`✗ ${err.message}`));
      if (process.env.ANTIDETECT_DEBUG) console.error(err.stack);
      process.exit(1);
    });
}

// Run only when executed directly (`node src/cli.mjs`), not when bundled/imported.
const isDirect = (() => {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isDirect) runCliAndExit();
