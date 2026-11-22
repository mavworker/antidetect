import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { launchProfile } from '../src/launcher.mjs';
import { createProfile, resolveProfile, readProfile } from '../src/profiles.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE_SOURCE = fs.readFileSync(path.join(HERE, 'page.js'), 'utf8');

const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;

function startTestServer() {
  const pending = new Map();
  const pageHeaders = new Map();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/') {
      const token = url.searchParams.get('t') ?? '';
      pageHeaders.set(token, req.headers);
      const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>fingerprint self-test</title></head>
<body>
<script>window.__SELFTEST_TOKEN=${JSON.stringify(token)};</script>
<script>${PAGE_SOURCE}</script>
</body></html>`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/report') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        res.writeHead(204);
        res.end();
        try {
          const parsed = JSON.parse(body);
          const waiter = pending.get(parsed.token);
          if (waiter) {
            pending.delete(parsed.token);
            waiter.resolve(parsed.data);
          }
        } catch {
          /* ignore malformed */
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        getHeaders(token) {
          return pageHeaders.get(token) ?? {};
        },
        waitFor(token, timeout = 45000) {
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(token);
              rej(new Error(`no fingerprint report received within ${timeout}ms`));
            }, timeout);
            pending.set(token, {
              resolve: (data) => {
                clearTimeout(timer);
                res(data);
              },
            });
          });
        },
        close() {
          return new Promise((r) => server.close(r));
        },
      });
    });
  });
}

function ensureProfile(name, patch = {}) {
  try {
    return resolveProfile(name);
  } catch {
    return createProfile({ name, ...patch });
  }
}

function compareWithExpected(expected, report, headers = {}) {
  const failures = [];
  const push = (msg) => failures.push(msg);

  if (report.error) push(`page-level error: ${report.error}`);

  for (const check of report.checks ?? []) {
    if (!check.ok) {
      push(`${check.name} (actual=${JSON.stringify(check.actual)}, expected=${JSON.stringify(check.expected)})`);
    }
  }

  const raw = report.raw ?? {};
  const eq = (name, actual, want) => {
    if (JSON.stringify(actual) !== JSON.stringify(want)) {
      push(`${name}: actual=${JSON.stringify(actual)} expected=${JSON.stringify(want)}`);
    }
  };

  // Network layer first: this is what an anti-fraud backend actually sees.
  eq('HTTP User-Agent header', headers['user-agent'], expected.ua.ua);
  if (/headless/i.test(String(headers['user-agent'] ?? ''))) push('User-Agent header leaks "Headless"');
  if (/headless/i.test(String(raw.userAgent ?? ''))) push('navigator.userAgent leaks "Headless"');
  if (/headless/i.test(String(headers['sec-ch-ua'] ?? ''))) push('Sec-CH-UA header leaks "Headless"');
  if (!headers['accept-language']) push('Accept-Language header is missing');

  eq('navigator.userAgent', raw.userAgent, expected.ua.ua);
  eq('navigator.platform', raw.platform, expected.ua.platform);
  eq('navigator.languages', (raw.languages ?? []).join(','), expected.languages.join(','));
  eq('hardwareConcurrency', raw.hardwareConcurrency, expected.hardware.cores);
  eq('deviceMemory', raw.deviceMemory, expected.hardware.memory);
  eq('timezone', raw.timezone, expected.timezone);
  eq('screen.width', raw.screen?.width, expected.screen.width);
  eq('screen.height', raw.screen?.height, expected.screen.height);
  eq('screen.availWidth', raw.screen?.availWidth, expected.screen.availWidth);
  eq('screen.availHeight', raw.screen?.availHeight, expected.screen.availHeight);
  eq('screen.colorDepth', raw.screen?.colorDepth, expected.screen.colorDepth);

  if (expected.webgl) {
    eq('webgl vendor', raw.gl?.vendor, expected.webgl.unmaskedVendor);
    eq('webgl renderer', raw.gl?.renderer, expected.webgl.unmaskedRenderer);
    eq('webgl2 renderer', raw.gl2?.renderer, expected.webgl.unmaskedRenderer);
  } else {
    if (!raw.gl?.renderer) push('webgl renderer is empty');
  }

  if (expected.ua.mode === 'custom' && raw.uaData) {
    eq('uaData.platform', raw.uaData.platform, expected.ua.platformName);
    eq('uaData.platformVersion', raw.uaData.platformVersion, expected.ua.platformVersion);
  }

  return failures;
}

async function capture(profile, server, { verbose, label }) {
  const token = randomUUID();
  const handle = await launchProfile(profile, {
    headless: true,
    log: verbose ? (line) => console.log(dim(`  [${label}] ${line}`)) : () => {},
  });
  try {
    const reportPromise = server.waitFor(token, 60000);
    await handle.navigate(`${server.baseUrl}/?t=${token}`);
    const report = await reportPromise;
    return { report, headers: server.getHeaders(token), fingerprint: handle.fingerprint, meta: handle.meta, handle };
  } finally {
    await handle.close();
  }
}

export async function runSelftest({ ref, verbose = false, quick = false } = {}) {
  const server = await startTestServer();
  const results = [];
  const failures = [];

  const record = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
  };

  try {
    const profileA = ref ? resolveProfile(ref) : ensureProfile('selftest-a', { seed: 114521 });
    console.log(`${bold('profile A')}  ${profileA.name} ${dim(profileA.id)}`);
    const a1 = await capture(profileA, server, { verbose, label: 'A1' });
    console.log(dim(`  UA: ${a1.fingerprint.ua.ua}`));
    console.log(
      dim(
        `  screen: ${a1.fingerprint.screen.width}x${a1.fingerprint.screen.height}  tz: ${a1.fingerprint.timezone}  lang: ${a1.fingerprint.languages.join(',')}`
      )
    );
    console.log(dim(`  canvas: ${a1.report.raw?.canvas}  audio: ${String(a1.report.raw?.audio).slice(0, 18)}…`));
    console.log(
      dim(
        `  headers: ua=${String(a1.headers['user-agent']).slice(0, 60)}…  al=${a1.headers['accept-language']}  ch=${a1.headers['sec-ch-ua']}`
      )
    );

    const aFailures = compareWithExpected(a1.fingerprint, a1.report, a1.headers);
    record('fingerprint matches the generated profile', aFailures.length === 0, aFailures.join('; '));

    if (!quick) {
      const a2 = await capture(profileA, server, { verbose, label: 'A2' });
      record(
        'fingerprint is stable across restarts (canvas)',
        a2.report.raw?.canvas === a1.report.raw?.canvas,
        `${a1.report.raw?.canvas} vs ${a2.report.raw?.canvas}`
      );
      record(
        'fingerprint is stable across restarts (audio)',
        a2.report.raw?.audio === a1.report.raw?.audio,
        `${String(a1.report.raw?.audio).slice(0, 12)} vs ${String(a2.report.raw?.audio).slice(0, 12)}`
      );
      record(
        'fingerprint is stable across restarts (pixels)',
        a2.report.raw?.canvasPixels === a1.report.raw?.canvasPixels,
        `${a1.report.raw?.canvasPixels} vs ${a2.report.raw?.canvasPixels}`
      );
    }

    const profileB = ensureProfile('selftest-b', { seed: 771293, locale: 'en-US', screen: '1366x768', os: 'auto' });
    console.log(`\n${bold('profile B')}  ${profileB.name} ${dim(profileB.id)}`);
    const b1 = await capture(profileB, server, { verbose, label: 'B1' });
    console.log(dim(`  UA: ${b1.fingerprint.ua.ua}`));
    console.log(dim(`  canvas: ${b1.report.raw?.canvas}  audio: ${String(b1.report.raw?.audio).slice(0, 18)}…`));

    const bFailures = compareWithExpected(b1.fingerprint, b1.report, b1.headers);
    record('profile B matches its own fingerprint', bFailures.length === 0, bFailures.join('; '));

    record(
      'different profiles produce different canvas hashes',
      b1.report.raw?.canvas !== a1.report.raw?.canvas,
      `${a1.report.raw?.canvas} vs ${b1.report.raw?.canvas}`
    );
    record(
      'different profiles produce different audio hashes',
      b1.report.raw?.audio !== a1.report.raw?.audio,
      `${String(a1.report.raw?.audio).slice(0, 12)} vs ${String(b1.report.raw?.audio).slice(0, 12)}`
    );
    record(
      'different profiles produce different screen geometry',
      b1.report.raw?.screen?.width !== a1.report.raw?.screen?.width,
      `${a1.report.raw?.screen?.width} vs ${b1.report.raw?.screen?.width}`
    );

    if (verbose) {
      console.log(dim('\n--- raw report A ---'));
      console.log(JSON.stringify(a1.report.raw, null, 2));
    }
  } finally {
    await server.close();
  }

  console.log('');
  for (const r of results) {
    console.log(`  ${r.ok ? green('✓') : red('✗')} ${r.name}${r.ok || !r.detail ? '' : dim(` — ${r.detail}`)}`);
  }
  console.log('');
  if (failures.length) {
    console.log(red(`  ${failures.length} из ${results.length} проверок провалено`));
    return 1;
  }
  console.log(green(`  все ${results.length} проверок пройдены`));
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const ref = args.find((a) => !a.startsWith('--'));
  runSelftest({
    ref,
    verbose: args.includes('--verbose'),
    quick: args.includes('--quick'),
  })
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(red(`✗ ${err.message}`));
      if (process.env.ANTIDETECT_DEBUG) console.error(err.stack);
      process.exit(1);
    });
}
