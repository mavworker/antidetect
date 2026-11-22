import fs from 'node:fs';
import path from 'node:path';
import { profileDir } from './profiles.mjs';

export function cookiesFile(id) {
  return path.join(profileDir(id), 'cookies.json');
}

export function readStoredCookies(id) {
  const file = cookiesFile(id);
  if (!fs.existsSync(file)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export function writeStoredCookies(id, cookies) {
  const file = cookiesFile(id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cookies, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function normalizeSameSite(val) {
  if (!val) return undefined;
  const s = String(val).toLowerCase().trim();
  if (s === 'none' || s === 'no_restriction') return 'None';
  if (s === 'lax') return 'Lax';
  if (s === 'strict') return 'Strict';
  return undefined;
}

/**
 * Normalizes a single cookie object into a valid CDP Network.CookieParam.
 */
export function toCdpCookie(c, defaultDomain = '') {
  if (!c || typeof c !== 'object') return null;
  const name = String(c.name ?? '').trim();
  if (!name) return null;
  const value = String(c.value ?? '');
  let domain = String(c.domain ?? c.host ?? defaultDomain ?? '').trim();
  const url = c.url ? String(c.url).trim() : undefined;
  if (!domain && !url) return null;

  const out = {
    name,
    value,
    path: String(c.path || '/'),
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
  };

  if (domain) out.domain = domain;
  if (url) out.url = url;

  const sameSite = normalizeSameSite(c.sameSite);
  if (sameSite) {
    out.sameSite = sameSite;
    if (sameSite === 'None') out.secure = true;
  }

  const rawExp = c.expires ?? c.expirationDate ?? c.expiry;
  if (rawExp !== undefined && rawExp !== null && !c.session) {
    const num = Number(rawExp);
    if (Number.isFinite(num) && num > 0) {
      // Convert ms timestamps to seconds if > year 2286 in seconds
      out.expires = num > 1e11 ? Math.floor(num / 1000) : num;
    }
  }

  return out;
}

/**
 * Parses cookies from:
 *   1. JSON array (EditThisCookie, Cookie-Editor, Dolphin, AdsPower, Playwright)
 *   2. JSON object ({ cookies: [...] } or { key: value })
 *   3. Netscape HTTP Cookie File (7 tab-separated fields)
 *   4. Raw Cookie header string ("a=1; b=2") when defaultDomain is provided
 */
export function parseCookiesInput(input, defaultDomain = '') {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input.map((c) => toCdpCookie(c, defaultDomain)).filter(Boolean);
  }
  if (typeof input === 'object') {
    if (Array.isArray(input.cookies)) {
      return input.cookies.map((c) => toCdpCookie(c, defaultDomain)).filter(Boolean);
    }
    return Object.entries(input)
      .map(([name, value]) => toCdpCookie({ name, value, domain: defaultDomain }, defaultDomain))
      .filter(Boolean);
  }

  const text = String(input).trim();
  if (!text) return [];

  // Try JSON first
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      return parseCookiesInput(parsed, defaultDomain);
    } catch {
      /* fall through to text parsers */
    }
  }

  // Check for Netscape format (lines with at least 6 tabs)
  const lines = text.split(/[\r\n]+/);
  const netscapeCookies = [];
  for (let line of lines) {
    line = line.trim();
    if (!line) continue;
    let httpOnly = false;
    if (line.startsWith('#HttpOnly_')) {
      httpOnly = true;
      line = line.slice('#HttpOnly_'.length);
    } else if (line.startsWith('#')) {
      continue;
    }
    const parts = line.split('\t');
    if (parts.length >= 7) {
      const [domain, , cookiePath, secureStr, expStr, name, ...valParts] = parts;
      const value = valParts.join('\t');
      const exp = Number(expStr);
      const cookie = toCdpCookie(
        {
          domain,
          path: cookiePath || '/',
          secure: /^true$/i.test(secureStr),
          httpOnly,
          expires: Number.isFinite(exp) && exp > 0 ? exp : undefined,
          name,
          value,
        },
        defaultDomain
      );
      if (cookie) netscapeCookies.push(cookie);
    }
  }
  if (netscapeCookies.length > 0) return netscapeCookies;

  // Fallback: semicolon-separated `name=value; name2=value2`
  if (defaultDomain && text.includes('=')) {
    const pairs = text.split(/;\s*/);
    const out = [];
    for (const pair of pairs) {
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const c = toCdpCookie({ name, value, domain: defaultDomain }, defaultDomain);
      if (c) out.push(c);
    }
    if (out.length > 0) return out;
  }

  throw new Error('Не удалось распознать формат куков. Поддерживаются JSON, Netscape (из логов) или key=value с указанием домена.');
}

/**
 * Formats an array of cookies into Netscape HTTP Cookie File format.
 */
export function formatCookiesNetscape(cookies) {
  const lines = ['# Netscape HTTP Cookie File', '# Generated by AntiDetect Studio', ''];
  for (const c of cookies || []) {
    if (!c || !c.name) continue;
    const domain = String(c.domain || '');
    const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const cookiePath = String(c.path || '/');
    const secure = c.secure ? 'TRUE' : 'FALSE';
    const rawExp = c.expires ?? c.expirationDate ?? 0;
    const exp = Number.isFinite(Number(rawExp)) && Number(rawExp) > 0 ? Math.floor(Number(rawExp)) : 0;
    const prefix = c.httpOnly ? '#HttpOnly_' : '';
    lines.push(`${prefix}${domain}\t${includeSubdomains}\t${cookiePath}\t${secure}\t${exp}\t${c.name}\t${c.value ?? ''}`);
  }
  return lines.join('\n');
}
