import net from 'node:net';
import tls from 'node:tls';
import { startBridge, parseProxy } from './proxy/bridge.mjs';

const COUNTRY_LOCALE = {
  RU: 'ru-RU', BY: 'ru-BY', KZ: 'ru-KZ', UA: 'uk-UA', US: 'en-US', CA: 'en-CA', GB: 'en-GB', AU: 'en-AU',
  DE: 'de-DE', AT: 'de-AT', CH: 'de-CH', FR: 'fr-FR', IT: 'it-IT', ES: 'es-ES', MX: 'es-MX', AR: 'es-AR',
  BR: 'pt-BR', PT: 'pt-PT', NL: 'nl-NL', BE: 'nl-BE', PL: 'pl-PL', CZ: 'cs-CZ', SE: 'sv-SE', NO: 'nb-NO',
  FI: 'fi-FI', DK: 'da-DK', TR: 'tr-TR', JP: 'ja-JP', KR: 'ko-KR', CN: 'zh-CN', TW: 'zh-TW', HK: 'zh-HK',
  IN: 'en-IN', ID: 'id-ID', VN: 'vi-VN', TH: 'th-TH', IL: 'he-IL', AE: 'ar-AE', SA: 'ar-SA', SG: 'en-SG',
  RO: 'ro-RO', HU: 'hu-HU', GR: 'el-GR', BG: 'bg-BG', RS: 'sr-RS', GE: 'ka-GE', AM: 'hy-AM', AZ: 'az-AZ',
  UZ: 'uz-UZ', LT: 'lt-LT', LV: 'lv-LV', EE: 'et-EE', IE: 'en-IE', NZ: 'en-NZ', ZA: 'en-ZA',
};

export const localeForCountry = (cc) => COUNTRY_LOCALE[String(cc ?? '').toUpperCase()] ?? null;

/**
 * Performs an HTTPS GET through the local proxy bridge via HTTP CONNECT :443.
 * Using CONNECT :443 (instead of plain HTTP :80) matches how Chrome actually
 * uses the proxy, avoids 3proxy port-80 blocks on ip-api.com, and triggers the
 * bridge's automatic HTTP <-> SOCKS5 protocol detection.
 */
function httpsGetViaBridge(bridgePort, urlString, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlString);
    const host = target.hostname;
    const port = Number(target.port) || 443;
    const path = `${target.pathname}${target.search}` || '/';

    const socket = net.connect({ host: '127.0.0.1', port: bridgePort });
    socket.setNoDelay(true);

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      reject(err);
    };

    const timer = setTimeout(() => fail(new Error('timeout')), timeout);

    socket.once('error', fail);
    socket.once('connect', () => {
      socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
    });

    let headBuf = Buffer.alloc(0);
    const onConnectData = (chunk) => {
      headBuf = Buffer.concat([headBuf, chunk]);
      const idx = headBuf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      socket.removeListener('data', onConnectData);
      const statusLine = headBuf.subarray(0, idx).toString('latin1').split('\r\n')[0];
      if (!/^HTTP\/1\.[01] 200/.test(statusLine)) {
        return fail(new Error(`proxy tunnel failed (${statusLine})`));
      }

      const tlsSocket = tls.connect({ socket, servername: host }, () => {
        tlsSocket.write(
          `GET ${path} HTTP/1.1\r\n` +
            `Host: ${host}\r\n` +
            'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36\r\n' +
            'Accept: application/json\r\n' +
            'Connection: close\r\n\r\n'
        );
      });

      let rawResp = '';
      tlsSocket.setEncoding('utf8');
      tlsSocket.on('data', (d) => {
        rawResp += d;
      });
      tlsSocket.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const sep = rawResp.indexOf('\r\n\r\n');
        const head = sep !== -1 ? rawResp.slice(0, sep) : '';
        const body = sep !== -1 ? rawResp.slice(sep + 4) : rawResp;
        const code = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 200);
        resolve({ status: code, body: body.trim() });
      });
      tlsSocket.on('error', fail);
    };

    socket.on('data', onConnectData);
  });
}

function rebuildProxyUrl(upstream) {
  const authPart = upstream.auth
    ? `${encodeURIComponent(upstream.auth.username)}:${encodeURIComponent(upstream.auth.password)}@`
    : '';
  return `${upstream.protocol}://${authPart}${upstream.host}:${upstream.port}`;
}

/**
 * Exit IP and geo as seen through the profile's proxy (or directly, without
 * one). Also returns the auto-detected proxy protocol (http vs socks5) and
 * normalized proxy URL.
 */
export async function checkProxy(proxyInput) {
  let lastErr = null;
  const bridge = proxyInput
    ? await startBridge(proxyInput, { onError: (e) => { lastErr = e; } })
    : null;
  const started = Date.now();
  try {
    const get = async (url) => {
      if (bridge) return httpsGetViaBridge(bridge.port, url);
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      return { status: res.status, body: await res.text() };
    };

    const decorate = (payload) => {
      if (bridge) {
        payload.protocol = bridge.upstream.protocol;
        payload.normalizedProxy = rebuildProxyUrl(bridge.upstream);
      } else if (proxyInput) {
        const p = parseProxy(proxyInput);
        if (p) {
          payload.protocol = p.protocol;
          payload.normalizedProxy = p.url;
        }
      }
      return payload;
    };

    // 1. Primary HTTPS Geo provider: ipwho.is
    try {
      const res = await get('https://ipwho.is/');
      const d = JSON.parse(res.body);
      if (d && d.success !== false && d.ip) {
        const tz = typeof d.timezone === 'object' ? d.timezone?.id : d.timezone;
        return decorate({
          ok: true,
          ip: d.ip,
          country: d.country,
          countryCode: d.country_code,
          city: d.city,
          region: d.region,
          timezone: tz || null,
          latitude: d.latitude,
          longitude: d.longitude,
          isp: d.connection?.isp || d.connection?.org || d.isp || null,
          asn: d.connection?.asn ? `AS${d.connection.asn}` : null,
          flags: d.security
            ? { proxy: Boolean(d.security.proxy), hosting: Boolean(d.security.hosting), vpn: Boolean(d.security.vpn) }
            : null,
          suggestedLocale: localeForCountry(d.country_code),
          latencyMs: Date.now() - started,
        });
      }
    } catch {
      /* fall through to next provider */
    }

    // 2. Secondary HTTPS Geo provider: ipinfo.io
    try {
      const res = await get('https://ipinfo.io/json');
      const d = JSON.parse(res.body);
      if (d && d.ip) {
        const [lat, lon] = String(d.loc ?? '').split(',').map(Number);
        return decorate({
          ok: true,
          ip: d.ip,
          country: d.country,
          countryCode: d.country,
          city: d.city,
          region: d.region,
          timezone: d.timezone || null,
          latitude: Number.isFinite(lat) ? lat : null,
          longitude: Number.isFinite(lon) ? lon : null,
          isp: d.org || null,
          asn: null,
          flags: null,
          suggestedLocale: localeForCountry(d.country),
          latencyMs: Date.now() - started,
        });
      }
    } catch {
      /* fall through to ipify */
    }

    // 3. Minimal fallback: api.ipify.org
    try {
      const res = await get('https://api.ipify.org?format=json');
      const d = JSON.parse(res.body);
      if (d && d.ip) {
        return decorate({
          ok: true,
          ip: d.ip,
          latencyMs: Date.now() - started,
        });
      }
    } catch (err) {
      throw lastErr || err;
    }

    throw lastErr || new Error('proxy did not return a valid response');
  } finally {
    await bridge?.close();
  }
}
