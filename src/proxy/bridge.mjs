import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';

/**
 * A local HTTP proxy that Chrome talks to, which forwards to the real upstream
 * proxy (HTTP/SOCKS5, with authentication).
 *
 * Routing through this bridge means:
 *   - Chrome sees an unauthenticated local proxy on 127.0.0.1
 *   - SOCKS5 and HTTP Basic credentials are handled here
 *   - DNS is resolved remotely by the upstream proxy (no local DNS leak)
 *   - When a system TUN VPN (NekoBox, Sing-box, Clash, etc.) is active,
 *     outbound sockets bind to the physical NIC so the VPN TUN does not
 *     hijack or drop proxy connections
 *   - If the user specifies socks5:// for an HTTP proxy (or vice versa),
 *     the bridge automatically detects and switches to the working protocol
 */

const VIRTUAL_IFACE_RE = /^(nb_|tun|tap|wintun|sing|clash|meta|nekoray|neko|vpn|wg|utun|ppp|vethernet| WSL|docker|vmware|vbox)/i;

/**
 * Finds the IPv4 address of the real physical network interface (Ethernet/Wi-Fi)
 * so outbound proxy connections can bypass virtual TUN adapters (e.g. NekoBox
 * 172.19.0.1) that intercept and drop traffic to external proxy ports.
 */
export function detectPhysicalAddress() {
  if (process.env.ANTIDETECT_BIND_IP) return process.env.ANTIDETECT_BIND_IP;
  try {
    const ifaces = os.networkInterfaces();
    let hasTun = false;
    const candidates = [];

    for (const [name, addrs] of Object.entries(ifaces)) {
      if (!Array.isArray(addrs)) continue;
      for (const addr of addrs) {
        if (addr.family !== 'IPv4' || addr.internal) continue;
        const isZeroMac = !addr.mac || addr.mac === '00:00:00:00:00:00';
        const isTunSubnet = /^172\.19\.|^198\.1[89]\.|^169\.254\./.test(addr.address);
        if ( isZeroMac || isTunSubnet || VIRTUAL_IFACE_RE.test(name)) {
          if (isZeroMac || isTunSubnet || /^(nb_|tun|wintun|sing|clash|neko)/i.test(name)) {
            hasTun = true;
          }
          continue;
        }
        candidates.push({ name, address: addr.address });
      }
    }

    if (candidates.length > 0 && (hasTun || process.env.ANTIDETECT_FORCE_PHYSICAL === '1')) {
      return candidates[0].address;
    }
    return candidates[0]?.address ?? null;
  } catch {
    return null;
  }
}

function isLocalHost(host) {
  return (
    host === '127.0.0.1' ||
    host === 'localhost' ||
    host === '::1' ||
    host.startsWith('127.') ||
    host === '0.0.0.0'
  );
}

/**
 * Normalizes any common proxy string format into a standard URL:
 *   - ip:port:user:pass
 *   - scheme://ip:port:user:pass
 *   - ip:port@user:pass
 *   - user:pass@ip:port
 *   - scheme://user:pass@ip:port
 *   - ip:port
 */
export function normalizeProxyInput(input) {
  if (!input || input === 'none' || input === 'direct') return null;
  let raw = String(input).trim();
  if (!raw) return null;

  let scheme = null;
  const schemeMatch = /^([a-z0-9+]+):\/\//i.exec(raw);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    raw = raw.slice(schemeMatch[0].length).trim();
  }

  // Remove trailing slash if any
  raw = raw.replace(/\/+$/, '');

  // Format: host:port@user:pass (when left side ends with :port and right side has user:pass)
  if (raw.includes('@')) {
    const atIdx = raw.lastIndexOf('@');
    const left = raw.slice(0, atIdx);
    const right = raw.slice(atIdx + 1);
    if (/^[^:]+:\d{1,5}$/.test(left) && /^[^:]+:.+$/.test(right) && !/:\d{1,5}$/.test(right)) {
      const [host, port] = left.split(':');
      const colonIdx = right.indexOf(':');
      const user = right.slice(0, colonIdx);
      const pass = right.slice(colonIdx + 1);
      const proto = scheme || 'http';
      return `${proto}://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
    }
    const proto = scheme || 'http';
    return `${proto}://${raw}`;
  }

  // Format: host:port:user:pass (4+ colon-separated parts where part[1] is a numeric port)
  const parts = raw.split(':');
  if (parts.length >= 4 && /^\d{1,5}$/.test(parts[1])) {
    const host = parts[0];
    const port = parts[1];
    const user = parts[2];
    const pass = parts.slice(3).join(':');
    const proto = scheme || 'http';
    return `${proto}://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }

  const proto = scheme || 'http';
  return `${proto}://${raw}`;
}

/**
 * Extracts all valid proxy strings from a multi-line text block (ignores
 * headers like "✅ Покупка успешна. Ваши прокси:", blank lines, comments).
 */
export function extractProxiesFromText(text) {
  if (!text) return [];
  const lines = String(text)
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out = [];
  for (const line of lines) {
    if (line.startsWith('#') || line.startsWith('//')) continue;
    // Look for a token on the line that looks like a proxy (contains host:port)
    const tokens = line.split(/\s+/);
    for (const tok of tokens) {
      const cleaned = tok.replace(/^[,;|]+|[,;|]+$/g, '');
      if (!/(?:[a-z0-9.-]+\.[a-z0-9.-]+|localhost|\d+\.\d+\.\d+\.\d+):\d{2,5}/i.test(cleaned)) continue;
      try {
        const parsed = parseProxy(cleaned);
        if (parsed) {
          out.push(parsed.url);
          break;
        }
      } catch {
        /* ignore non-proxy lines */
      }
    }
  }
  return out;
}

export function parseProxy(input) {
  const normalized = normalizeProxyInput(input);
  if (!normalized) return null;

  let url;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error(`invalid proxy URL: ${input}`);
  }
  const protocol = url.protocol.replace(':', '').toLowerCase();
  if (!['http', 'https', 'socks5', 'socks5h', 'socks4', 'socks4a'].includes(protocol)) {
    throw new Error(`unsupported proxy protocol "${protocol}" (use http, https or socks5)`);
  }
  if (protocol.startsWith('socks4')) throw new Error('socks4 is not supported; use socks5');
  const port = Number(url.port) || (protocol === 'https' ? 443 : protocol.startsWith('socks') ? 1080 : 8080);
  const auth = url.username
    ? { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) }
    : null;
  const normProto = protocol === 'socks5h' ? 'socks5' : protocol;
  const authPart = auth
    ? `${encodeURIComponent(auth.username)}:${encodeURIComponent(auth.password)}@`
    : '';
  return {
    protocol: normProto,
    explicitProtocol:/^[a-z0-9+]+:\/\//i.test(String(input).trim()),
    host: url.hostname,
    port,
    auth,
    url: `${normProto}://${authPart}${url.hostname}:${port}`,
    label: `${normProto}://${url.hostname}:${port}${auth ? ' (auth)' : ''}`,
  };
}

/**
 * Opens a TCP (or TLS) connection to the upstream proxy server.
 * Automatically binds to the physical network adapter when connecting to an
 * external IP so active TUN VPNs (like NekoBox) don't drop the proxy connection,
 * and falls back to the default route if direct binding fails.
 */
async function connectUpstreamSocket(upstream, timeout = 10000) {
  const tryConnect = (localAddress) =>
    new Promise((resolve, reject) => {
      const opts = { host: upstream.host, port: upstream.port };
      if (localAddress) opts.localAddress = localAddress;
      const socket =
        upstream.protocol === 'https'
          ? tls.connect({ ...opts, servername: upstream.host })
          : net.connect(opts);
      socket.setNoDelay(true);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`proxy connection timeout (${upstream.host}:${upstream.port})`));
      }, timeout);
      const onReady = () => {
        clearTimeout(timer);
        socket.removeListener('error', onErr);
        resolve(socket);
      };
      const onErr = (err) => {
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      };
      socket.once(upstream.protocol === 'https' ? 'secureConnect' : 'connect', onReady);
      socket.once('error', onErr);
    });

  if (!isLocalHost(upstream.host)) {
    const physIp = detectPhysicalAddress();
    if (physIp && physIp !== upstream.host) {
      try {
        return await tryConnect(physIp);
      } catch {
        // Fallback to default system route if physical bind couldn't reach host
      }
    }
  }
  return tryConnect(null);
}

class SocketReader {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.pending = [];
    this.done = false;
    this.error = null;
    this.onData = (chunk) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.tick();
    };
    this.onEnd = () => {
      this.done = true;
      this.tick();
    };
    this.onErr = (err) => {
      this.error = err;
      this.tick();
    };
    socket.on('data', this.onData);
    socket.on('end', this.onEnd);
    socket.on('close', this.onEnd);
    socket.on('error', this.onErr);
  }

  tick() {
    while (this.pending.length) {
      const w = this.pending[0];
      let handled = false;
      if (w.kind === 'n') {
        if (this.buf.length >= w.n) {
          this.pending.shift();
          const out = this.buf.subarray(0, w.n);
          this.buf = this.buf.subarray(w.n);
          w.resolve(out);
          handled = true;
        }
      } else {
        const idx = this.buf.indexOf(w.delim);
        if (idx !== -1) {
          this.pending.shift();
          const out = this.buf.subarray(0, idx);
          this.buf = this.buf.subarray(idx + w.delim.length);
          w.resolve(out);
          handled = true;
        } else if (this.buf.length > w.limit) {
          this.pending.shift();
          w.reject(new Error('header block too large'));
          handled = true;
        }
      }
      if (handled) continue;
      if (this.done || this.error) {
        this.pending.shift();
        w.reject(this.error ?? new Error('connection closed by peer'));
        continue;
      }
      break;
    }
  }

  read(n) {
    return new Promise((resolve, reject) => {
      this.pending.push({ kind: 'n', n, resolve, reject });
      this.tick();
    });
  }

  readUntil(delim, limit = 65536) {
    return new Promise((resolve, reject) => {
      this.pending.push({ kind: 'until', delim: Buffer.from(delim), limit, resolve, reject });
      this.tick();
    });
  }

  detach() {
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('end', this.onEnd);
    this.socket.removeListener('close', this.onEnd);
    this.socket.removeListener('error', this.onErr);
    const left = this.buf;
    this.buf = Buffer.alloc(0);
    return left;
  }
}

function parseHeaders(lines) {
  /** @type {Record<string,string>} */
  const out = {};
  for (const line of lines) {
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    out[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  return out;
}

const HEADER_CANONICAL = {
  host: 'Host',
  'user-agent': 'User-Agent',
  accept: 'Accept',
  'accept-language': 'Accept-Language',
  'accept-encoding': 'Accept-Encoding',
  connection: 'Connection',
  'proxy-authorization': 'Proxy-Authorization',
  'proxy-connection': 'Proxy-Connection',
  'content-type': 'Content-Type',
  'content-length': 'Content-Length',
};

function serializeHeaders(headers) {
  return Object.entries(headers)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${HEADER_CANONICAL[k.toLowerCase()] ?? k}: ${v}`)
    .join('\r\n');
}

function splitHostPort(target) {
  const idx = target.lastIndexOf(':');
  if (idx === -1) return [target, 80];
  return [target.slice(0, idx).replace(/^\[|\]$/g, ''), Number(target.slice(idx + 1)) || 80];
}

function basicAuth(auth) {
  return `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`;
}

async function socks5Tunnel(upstream, host, port) {
  const socket = await connectUpstreamSocket({ ...upstream, protocol: 'socks5' });
  try {
    const reader = new SocketReader(socket);
    const methods = upstream.auth ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));

    const hello = await reader.read(2);
    if (hello[0] !== 0x05) throw new Error('socks5: bad version');
    if (hello[1] === 0xff) throw new Error('socks5: proxy rejected all auth methods');
    if (hello[1] === 0x02) {
      if (!upstream.auth) throw new Error('socks5: proxy requires credentials');
      const user = Buffer.from(upstream.auth.username, 'utf8');
      const pass = Buffer.from(upstream.auth.password, 'utf8');
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      const res = await reader.read(2);
      if (res[1] !== 0x00) {
        const authErr = new Error('socks5: authentication failed');
        authErr.authFailed = true;
        throw authErr;
      }
    }

    const hostBuf = Buffer.from(host, 'utf8');
    const req = Buffer.alloc(7 + hostBuf.length);
    req[0] = 0x05;
    req[1] = 0x01;
    req[2] = 0x00;
    req[3] = 0x03; // ATYP domain: the *proxy* resolves, we never do
    req[4] = hostBuf.length;
    hostBuf.copy(req, 5);
    req.writeUInt16BE(port, 5 + hostBuf.length);
    socket.write(req);

    const head = await reader.read(4);
    if (head[1] !== 0x00) {
      const codes = {
        1: 'general failure', 2: 'not allowed', 3: 'network unreachable',
        4: 'host unreachable', 5: 'connection refused', 6: 'TTL expired',
        7: 'command not supported', 8: 'address type not supported',
      };
      const targetErr = new Error(`socks5: ${codes[head[1]] ?? `error ${head[1]}`}`);
      targetErr.targetFailed = true;
      throw targetErr;
    }
    const atyp = head[3];
    if (atyp === 0x01) await reader.read(6);
    else if (atyp === 0x04) await reader.read(18);
    else if (atyp === 0x03) {
      const len = (await reader.read(1))[0];
      await reader.read(len + 2);
    }
    return { socket, leftover: reader.detach() };
  } catch (err) {
    try { socket.destroy(); } catch { /* ignore */ }
    throw err;
  }
}

async function httpProxyTunnel(upstream, host, port) {
  const proto = upstream.protocol === 'https' ? 'https' : 'http';
  const socket = await connectUpstreamSocket({ ...upstream, protocol: proto });
  try {
    const reader = new SocketReader(socket);
    const authLine = upstream.auth ? `Proxy-Authorization: ${basicAuth(upstream.auth)}\r\n` : '';
    socket.write(
      `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${authLine}Proxy-Connection: keep-alive\r\n\r\n`
    );
    const head = await reader.readUntil('\r\n\r\n', 32768);
    const status = head.toString('latin1').split('\r\n')[0];
    const code = Number(/^HTTP\/1\.[01] (\d{3})/.exec(status)?.[1] ?? 0);
    if (code === 407) {
      const authErr = new Error(`proxy authentication failed (${status})`);
      authErr.authFailed = true;
      throw authErr;
    }
    if (code !== 200) {
      const connectErr = new Error(`proxy CONNECT failed: ${status}`);
      if (code >= 400) connectErr.targetFailed = true;
      throw connectErr;
    }
    return { socket, leftover: reader.detach() };
  } catch (err) {
    try { socket.destroy(); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Opens a tunnel to host:port through the upstream proxy.
 * If the configured protocol fails with a protocol mismatch (e.g. the user
 * entered `socks5://` for an HTTP proxy, or `http://` for a SOCKS5 proxy),
 * automatically probes the alternative protocol and locks it in if it succeeds.
 */
async function openTunnel(upstream, host, port) {
  const primaryIsHttp = upstream.protocol === 'https' || upstream.protocol === 'http';
  const primaryFn = primaryIsHttp ? httpProxyTunnel : socks5Tunnel;
  const fallbackFn = primaryIsHttp ? socks5Tunnel : httpProxyTunnel;
  const fallbackProto = primaryIsHttp ? 'socks5' : 'http';

  try {
    return await primaryFn(upstream, host, port);
  } catch (primaryErr) {
    if (primaryErr.authFailed || primaryErr.targetFailed || upstream.protocolLocked) {
      throw primaryErr;
    }
    try {
      const res = await fallbackFn(upstream, host, port);
      upstream.protocol = fallbackProto;
      upstream.protocolLocked = true;
      upstream.label = `${fallbackProto}://${upstream.host}:${upstream.port}${upstream.auth ? ' (auth)' : ''}`;
      return res;
    } catch {
      throw primaryErr;
    }
  }
}

/** Forwards a plain-HTTP request without CONNECT. */
async function openForward(upstream, host, port) {
  if (upstream.protocol === 'socks5') return socks5Tunnel(upstream, host, port);
  const socket = await connectUpstreamSocket(upstream);
  return { socket, leftover: Buffer.alloc(0) };
}

function wire(client, upstreamSocket, leftover, stats) {
  if (leftover && leftover.length) upstreamSocket.write(leftover);
  client.on('data', (chunk) => {
    stats.bytesUp += chunk.length;
  });
  upstreamSocket.on('data', (chunk) => {
    stats.bytesDown += chunk.length;
  });
  client.pipe(upstreamSocket);
  upstreamSocket.pipe(client);
  const teardown = () => {
    try { client.destroy(); } catch { /* ignore */ }
    try { upstreamSocket.destroy(); } catch { /* ignore */ }
  };
  client.on('error', teardown);
  upstreamSocket.on('error', teardown);
  client.on('close', () => { try { upstreamSocket.destroy(); } catch { /* ignore */ } });
  upstreamSocket.on('close', () => { try { client.destroy(); } catch { /* ignore */ } });
}

export const DEFAULT_BYPASS_DOMAINS = [
  'steamcommunity.com',
  'steampowered.com',
  'steamstatic.com',
];

export function parseBypassDomains(input) {
  if (!input) return [...DEFAULT_BYPASS_DOMAINS];
  const raw = Array.isArray(input) ? input : String(input).split(/[\s,;]+/);
  const list = raw
    .map((s) => String(s).trim().toLowerCase().replace(/^\*\./, '').replace(/^\.+/, ''))
    .filter(Boolean);
  return list.length ? [...new Set(list)] : [...DEFAULT_BYPASS_DOMAINS];
}

function matchesBypassDomain(hostname, domains) {
  if (!hostname || !domains?.length) return false;
  const h = String(hostname).trim().toLowerCase().replace(/\.+$/, '');
  return domains.some((d) => h === d || h.endsWith(`.${d}`));
}

async function handleClient(client, upstream, stats, bypass = null) {
  client.setNoDelay(true);
  const reader = new SocketReader(client);
  const head = await reader.readUntil('\r\n\r\n', 65536);
  const text = head.toString('latin1');
  const lines = text.split('\r\n');
  const requestLine = lines[0] ?? '';
  const parts = requestLine.split(' ');
  const [method, target, version = 'HTTP/1.1'] = parts;
  const headers = parseHeaders(lines.slice(1));
  const leftover = reader.detach();

  if (!method || !target) throw new Error('malformed request line');

  if (method.toUpperCase() === 'CONNECT') {
    const [host, port] = splitHostPort(target);
    const chosen = bypass && matchesBypassDomain(host, bypass.domains) ? bypass.upstream : upstream;
    stats.tunnels++;
    const { socket, leftover: rest } = await openTunnel(chosen, host, port);
    chosen.protocolLocked = true;
    client.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: ad-bridge\r\n\r\n');
    wire(client, socket, Buffer.concat([leftover, rest ?? Buffer.alloc(0)]), stats);
    return;
  }

  // Plain HTTP: Chrome sends the absolute URI. Rewrite to origin-form when the
  // upstream is SOCKS, keep absolute-form when it is an HTTP proxy.
  const url = new URL(target);
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const chosen = bypass && matchesBypassDomain(url.hostname, bypass.domains) ? bypass.upstream : upstream;
  const { socket, leftover: rest } = await openForward(chosen, url.hostname, port);

  const outHeaders = Object.assign({}, headers);
  delete outHeaders['proxy-authorization'];
  delete outHeaders['proxy-connection'];
  outHeaders.connection = 'close';
  if (chosen.protocol !== 'socks5' && chosen.auth) {
    outHeaders['proxy-authorization'] = basicAuth(chosen.auth);
  }
  const requestTarget = chosen.protocol === 'socks5' ? `${url.pathname}${url.search}` || '/' : target;
  const headOut = `${method} ${requestTarget} ${version}\r\n${serializeHeaders(outHeaders)}\r\n\r\n`;
  socket.write(headOut);
  if (leftover.length) socket.write(leftover);
  if (rest.length) socket.write(rest);
  stats.requests++;
  client.on('data', (chunk) => {
    stats.bytesUp += chunk.length;
  });
  client.pipe(socket);
  socket.pipe(client);
  socket.on('end', () => client.end());
  socket.on('error', () => client.destroy());
  client.on('error', () => socket.destroy());
  client.on('close', () => socket.destroy());
}

export async function startBridge(proxyInput, { onError, bypassProxy = null, bypassDomains = null } = {}) {
  const upstream = parseProxy(proxyInput);
  if (!upstream) throw new Error('startBridge requires a proxy URL');

  const bypassUpstream = bypassProxy && bypassProxy !== 'none' && bypassProxy !== 'direct' ? parseProxy(bypassProxy) : null;
  const bypass = bypassUpstream ? { upstream: bypassUpstream, domains: parseBypassDomains(bypassDomains) } : null;

  const stats = { tunnels: 0, requests: 0, bytesUp: 0, bytesDown: 0, errors: 0 };
  const server = net.createServer((client) => {
    handleClient(client, upstream, stats, bypass).catch((err) => {
      stats.errors++;
      onError?.(err);
      try {
        if (!client.destroyed && client.writable) {
          client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
        }
        client.destroy();
      } catch {
        /* ignore */
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const port = server.address().port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    upstream,
    bypass,
    stats,
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
