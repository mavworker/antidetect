import http from 'node:http';
import net from 'node:net';
import { startBridge } from '../src/proxy/bridge.mjs';

const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? green('✓') : red('✗')} ${name}${ok || !detail ? '' : dim(` — ${detail}`)}`);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function basic(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

/* ------------------------------ target ------------------------------ */

function startTarget() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ ok: true, path: req.url, host: req.headers.host, sawProxyAuth: Boolean(req.headers['proxy-authorization']) }));
  });
  return server;
}

/* -------------------------- upstream: HTTP -------------------------- */

function startHttpProxy({ user, pass }) {
  const state = { authSeen: [], connects: 0, forwards: 0 };
  const expected = basic(user, pass);

  const server = http.createServer((req, res) => {
    state.authSeen.push(req.headers['proxy-authorization'] ?? null);
    if (req.headers['proxy-authorization'] !== expected) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="test"' });
      res.end('auth required');
      return;
    }
    state.forwards++;
    const target = new URL(req.url);
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const upstream = http.request(
      {
        host: target.hostname,
        port: Number(target.port) || 80,
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers,
      },
      (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      }
    );
    upstream.on('error', () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });

  server.on('connect', (req, socket, head) => {
    state.authSeen.push(req.headers['proxy-authorization'] ?? null);
    if (req.headers['proxy-authorization'] !== expected) {
      socket.write('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    state.connects++;
    const idx = req.url.lastIndexOf(':');
    const host = req.url.slice(0, idx);
    const port = Number(req.url.slice(idx + 1));
    const target = net.connect(port, host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) target.write(head);
      socket.pipe(target);
      target.pipe(socket);
    });
    target.on('error', () => socket.destroy());
    socket.on('error', () => target.destroy());
  });

  return { server, state };
}

/* ------------------------- upstream: SOCKS5 ------------------------- */

function startSocks5({ user, pass }) {
  const state = { requests: [], authAttempts: 0 };

  const server = net.createServer((socket) => {
    let stage = 'greeting';
    socket.on('error', () => {});
    socket.on('data', function onData(chunk) {
      // This test proxy is deliberately simple: it assumes each protocol step
      // arrives in its own packet, which is what our bridge does.
      if (stage === 'greeting') {
        const nmethods = chunk[1];
        const methods = Array.from(chunk.subarray(2, 2 + nmethods));
        if (!methods.includes(0x02)) {
          socket.end(Buffer.from([0x05, 0xff]));
          return;
        }
        socket.write(Buffer.from([0x05, 0x02]));
        stage = 'auth';
        return;
      }
      if (stage === 'auth') {
        state.authAttempts++;
        const ulen = chunk[1];
        const u = chunk.subarray(2, 2 + ulen).toString();
        const plen = chunk[2 + ulen];
        const p = chunk.subarray(3 + ulen, 3 + ulen + plen).toString();
        if (u !== user || p !== pass) {
          socket.end(Buffer.from([0x01, 0x01]));
          return;
        }
        socket.write(Buffer.from([0x01, 0x00]));
        stage = 'request';
        return;
      }
      if (stage === 'request') {
        const atyp = chunk[3];
        let host;
        let offset;
        if (atyp === 0x03) {
          const len = chunk[4];
          host = chunk.subarray(5, 5 + len).toString();
          offset = 5 + len;
        } else if (atyp === 0x01) {
          host = Array.from(chunk.subarray(4, 8)).join('.');
          offset = 8;
        } else {
          socket.destroy();
          return;
        }
        const port = chunk.readUInt16BE(offset);
        state.requests.push({ atyp, host, port });
        const target = net.connect(port, host, () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          socket.removeListener('data', onData);
          socket.pipe(target);
          target.pipe(socket);
        });
        target.on('error', () => socket.destroy());
        stage = 'tunnel';
      }
    });
  });

  return { server, state };
}

/* ------------------------------ clients ------------------------------ */

function getThroughBridge(bridgePort, absoluteUrl) {
  return new Promise((resolve, reject) => {
    const url = new URL(absoluteUrl);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: bridgePort,
        method: 'GET',
        path: absoluteUrl,
        headers: { Host: url.host, Connection: 'close' },
        timeout: 10000,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { body += d; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function connectThroughBridge(bridgePort, host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(bridgePort, '127.0.0.1');
    let buf = Buffer.alloc(0);
    let tunnelled = false;
    socket.on('connect', () => {
      socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
    });
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!tunnelled) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString('latin1');
        if (!/^HTTP\/1\.[01] 200/.test(head)) {
          reject(new Error(`CONNECT rejected: ${head.split('\r\n')[0]}`));
          socket.destroy();
          return;
        }
        buf = buf.subarray(idx + 4);
        tunnelled = true;
        socket.write('GET /echo HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n');
        return;
      }
      if (buf.includes('\r\n\r\n')) {
        const text = buf.toString('utf8');
        if (text.includes('"ok":true')) {
          socket.destroy();
          resolve(text);
        }
      }
    });
    setTimeout(() => {
      if (!tunnelled) reject(new Error('CONNECT timed out'));
    }, 10000).unref();
  });
}

/* -------------------------------- run -------------------------------- */

async function main() {
  const target = startTarget();
  const targetPort = await listen(target);

  const httpProxy = startHttpProxy({ user: 'alice', pass: 's3cret' });
  const httpPort = await listen(httpProxy.server);

  const socks = startSocks5({ user: 'bob', pass: 'hunter2' });
  const socksPort = await listen(socks.server);

  try {
    /* 1. plain HTTP through an authenticated HTTP proxy */
    const bridge1 = await startBridge(`http://alice:s3cret@127.0.0.1:${httpPort}`);
    try {
      const res = await getThroughBridge(bridge1.port, `http://127.0.0.1:${targetPort}/echo`);
      check('HTTP proxy: request forwarded', res.status === 200 && res.body.includes('"ok":true'), `status=${res.status}`);
      const parsed = JSON.parse(res.body);
      check('HTTP proxy: upstream credentials injected', httpProxy.state.authSeen.includes(basic('alice', 's3cret')));
      check('HTTP proxy: credentials never reach the target', parsed.sawProxyAuth === false);

      /* 2. CONNECT tunnel through the same proxy */
      const text = await connectThroughBridge(bridge1.port, '127.0.0.1', targetPort);
      check('HTTP proxy: CONNECT tunnel works', text.includes('"ok":true'));

      /* 3. wrong credentials must fail closed, not fall back to direct */
      const bridge2 = await startBridge(`http://alice:wrong@127.0.0.1:${httpPort}`);
      try {
        const bad = await getThroughBridge(bridge2.port, `http://127.0.0.1:${targetPort}/echo`).catch((e) => ({ status: 0, error: e.message }));
        check('HTTP proxy: bad credentials do not leak direct traffic', bad.status !== 200, JSON.stringify(bad).slice(0, 80));
      } finally {
        await bridge2.close();
      }
    } finally {
      await bridge1.close();
    }

    /* 4. SOCKS5 with authentication, remote DNS */
    const bridge3 = await startBridge(`socks5://bob:hunter2@127.0.0.1:${socksPort}`);
    try {
      const res = await getThroughBridge(bridge3.port, `http://127.0.0.1:${targetPort}/echo`);
      check('SOCKS5: request forwarded', res.status === 200 && res.body.includes('"ok":true'), `status=${res.status}`);
      const req = socks.state.requests[0];
      check('SOCKS5: authenticated', socks.state.authAttempts > 0);
      check('SOCKS5: hostname sent as domain (remote DNS)', req?.atyp === 0x03 && req?.host === '127.0.0.1', JSON.stringify(req));
      check('SOCKS5: correct port', req?.port === targetPort, `${req?.port}`);

      const text = await connectThroughBridge(bridge3.port, '127.0.0.1', targetPort);
      check('SOCKS5: CONNECT tunnel works', text.includes('"ok":true'));
    } finally {
      await bridge3.close();
    }

    /* 5. malformed proxy URLs are rejected up front */
    let rejected = false;
    try {
      await startBridge('ftp://127.0.0.1:21');
    } catch {
      rejected = true;
    }
    check('unsupported proxy schemes are rejected', rejected);
  } finally {
    await new Promise((r) => target.close(r));
    await new Promise((r) => httpProxy.server.close(r));
    await new Promise((r) => socks.server.close(r));
  }

  const failed = results.filter((r) => !r.ok);
  console.log('');
  if (failed.length) {
    console.log(red(`  ${failed.length} из ${results.length} проверок провалено`));
    return 1;
  }
  console.log(green(`  все ${results.length} проверок пройдены`));
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(red(`✗ ${err.stack ?? err.message}`));
    process.exit(1);
  });
