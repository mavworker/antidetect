import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { getSyncCaPem } from './assets.mjs';
import { readStoredCookies, writeStoredCookies } from './cookies.mjs';
import {
  deleteProfile,
  isRunning,
  listProfiles,
  profileDir,
  readProfile,
  userDataDir,
  writeProfile,
} from './profiles.mjs';
import { DATA_ROOT } from './runtime-env.mjs';

export const DEFAULT_SYNC_URL = process.env.ANTIDETECT_SYNC_URL || 'https://179.253.146.58:8443';

function stateFile() {
  return path.join(DATA_ROOT, 'sync-state.json');
}

function defaultState() {
  return {
    serverUrl: DEFAULT_SYNC_URL,
    token: null,
    user: null,
    teams: [],
    activeTeamId: null,
    lastSyncAt: null,
    lastError: null,
    synced: {},
    pendingDeletes: {},
  };
}

function readState() {
  const file = stateFile();
  if (!fs.existsSync(file)) return defaultState();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...defaultState(), ...parsed };
  } catch {
    return defaultState();
  }
}

function writeState(state) {
  const file = stateFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function readTabs(id) {
  const tf = path.join(profileDir(id), 'tabs.json');
  if (!fs.existsSync(tf)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(tf, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function writeTabs(id, tabs) {
  const tf = path.join(profileDir(id), 'tabs.json');
  if (Array.isArray(tabs) && tabs.length > 0) {
    fs.mkdirSync(path.dirname(tf), { recursive: true });
    fs.writeFileSync(tf, JSON.stringify(tabs, null, 2), 'utf8');
  } else if (fs.existsSync(tf)) {
    try {
      fs.rmSync(tf, { force: true });
    } catch {
      /* ignore */
    }
  }
}

function computeLocalHash(profile, cookies, tabs) {
  const payload = JSON.stringify({ profile, cookies, tabs });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function requestJson(serverUrl, method, apiPath, { token = null, body = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(apiPath, serverUrl.endsWith('/') ? serverUrl : `${serverUrl}/`);
    const isHttps = url.protocol === 'https:';
    const mod = isHttps ? https : http;
    const rawBody = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const headers = {
      Accept: 'application/json',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (rawBody !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = String(rawBody.length);
    }

    const opts = {
      method,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      headers,
      timeout: timeoutMs,
    };

    if (isHttps) {
      const ca = getSyncCaPem();
      if (ca && url.hostname === '179.253.146.58') {
        opts.ca = ca;
      }
    }

    const req = mod.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = {};
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          data = { error: text || `HTTP ${res.statusCode}` };
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(data);
        } else {
          const err = new Error(data.error || `HTTP ${res.statusCode}`);
          err.statusCode = res.statusCode;
          reject(err);
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('Таймаут подключения к серверу синхронизации'));
    });
    req.on('error', (err) => {
      reject(new Error(`Ошибка сети sync: ${err.message}`));
    });
    if (rawBody !== null) req.write(rawBody);
    req.end();
  });
}

let inFlightSync = null;
let autoSyncTimer = null;

export function getSyncStatus() {
  const s = readState();
  const activeTeam = (s.teams || []).find((t) => t.id === s.activeTeamId) || null;
  return {
    serverUrl: s.serverUrl || DEFAULT_SYNC_URL,
    loggedIn: Boolean(s.token && s.user),
    user: s.user,
    teams: s.teams || [],
    activeTeamId: activeTeam ? activeTeam.id : null,
    activeTeam,
    syncing: Boolean(inFlightSync),
    lastSyncAt: s.lastSyncAt,
    lastError: s.lastError,
  };
}

export async function registerUser({ username, password, serverUrl } = {}) {
  const s = readState();
  const url = String(serverUrl || s.serverUrl || DEFAULT_SYNC_URL).trim();
  const data = await requestJson(url, 'POST', '/api/auth/register', {
    body: { username, password },
  });
  s.serverUrl = url;
  s.token = data.token;
  s.user = data.user;
  s.teams = data.teams || [];
  s.activeTeamId = null;
  s.lastError = null;
  writeState(s);
  return getSyncStatus();
}

export async function loginUser({ username, password, serverUrl } = {}) {
  const s = readState();
  const url = String(serverUrl || s.serverUrl || DEFAULT_SYNC_URL).trim();
  const data = await requestJson(url, 'POST', '/api/auth/login', {
    body: { username, password },
  });
  s.serverUrl = url;
  s.token = data.token;
  s.user = data.user;
  s.teams = data.teams || [];
  if (!s.teams.some((t) => t.id === s.activeTeamId)) {
    s.activeTeamId = s.teams[0]?.id ?? null;
  }
  s.lastError = null;
  writeState(s);
  if (s.activeTeamId) {
    await syncNow().catch(() => {});
  }
  return getSyncStatus();
}

export async function logoutUser() {
  const s = readState();
  if (s.token) {
    await requestJson(s.serverUrl || DEFAULT_SYNC_URL, 'POST', '/api/auth/logout', {
      token: s.token,
      body: {},
    }).catch(() => {});
  }
  s.token = null;
  s.user = null;
  s.teams = [];
  s.activeTeamId = null;
  s.lastError = null;
  writeState(s);
  return getSyncStatus();
}

export async function refreshAccountInfo() {
  const s = readState();
  if (!s.token) return getSyncStatus();
  try {
    const data = await requestJson(s.serverUrl || DEFAULT_SYNC_URL, 'GET', '/api/auth/me', {
      token: s.token,
    });
    s.user = data.user;
    s.teams = data.teams || [];
    if (!s.teams.some((t) => t.id === s.activeTeamId)) {
      s.activeTeamId = s.teams[0]?.id ?? null;
    }
    s.lastError = null;
    writeState(s);
  } catch (err) {
    if (err.statusCode === 401) {
      s.token = null;
      s.user = null;
      s.teams = [];
      s.activeTeamId = null;
    }
    s.lastError = err.message;
    writeState(s);
    throw err;
  }
  return getSyncStatus();
}

export async function createTeam({ name } = {}) {
  const s = readState();
  if (!s.token) throw new Error('Сначала войдите в аккаунт');
  const data = await requestJson(s.serverUrl || DEFAULT_SYNC_URL, 'POST', '/api/teams/create', {
    token: s.token,
    body: { name },
  });
  s.teams = data.teams || [];
  s.activeTeamId = data.team?.id ?? s.activeTeamId;
  s.lastError = null;
  writeState(s);
  if (s.activeTeamId) {
    await syncNow().catch(() => {});
  }
  return getSyncStatus();
}

export async function joinTeam({ inviteCode } = {}) {
  const s = readState();
  if (!s.token) throw new Error('Сначала войдите в аккаунт');
  const data = await requestJson(s.serverUrl || DEFAULT_SYNC_URL, 'POST', '/api/teams/join', {
    token: s.token,
    body: { inviteCode },
  });
  s.teams = data.teams || [];
  s.activeTeamId = data.team?.id ?? s.activeTeamId;
  s.lastError = null;
  writeState(s);
  if (s.activeTeamId) {
    await syncNow().catch(() => {});
  }
  return getSyncStatus();
}

export async function leaveTeam({ teamId } = {}) {
  const s = readState();
  if (!s.token) throw new Error('Сначала войдите в аккаунт');
  const tid = teamId || s.activeTeamId;
  const data = await requestJson(s.serverUrl || DEFAULT_SYNC_URL, 'POST', '/api/teams/leave', {
    token: s.token,
    body: { teamId: tid },
  });
  s.teams = data.teams || [];
  if (s.activeTeamId === tid) {
    s.activeTeamId = s.teams[0]?.id ?? null;
  }
  delete s.synced[tid];
  delete s.pendingDeletes[tid];
  writeState(s);
  return getSyncStatus();
}

export async function regenerateTeamCode({ teamId } = {}) {
  const s = readState();
  if (!s.token) throw new Error('Сначала войдите в аккаунт');
  const tid = teamId || s.activeTeamId;
  const data = await requestJson(s.serverUrl || DEFAULT_SYNC_URL, 'POST', '/api/teams/regenerate-code', {
    token: s.token,
    body: { teamId: tid },
  });
  s.teams = data.teams || [];
  writeState(s);
  return getSyncStatus();
}

export async function setActiveTeam({ teamId } = {}) {
  const s = readState();
  if (!s.token) throw new Error('Сначала войдите в аккаунт');
  if (teamId && !s.teams.some((t) => t.id === teamId)) {
    throw new Error('Команда не найдена');
  }
  s.activeTeamId = teamId || null;
  writeState(s);
  if (s.activeTeamId) {
    await syncNow().catch(() => {});
  }
  return getSyncStatus();
}

export function markProfileDeleted(profileId) {
  const s = readState();
  if (!s.token || !s.activeTeamId) return;
  const tid = s.activeTeamId;
  const list = new Set(s.pendingDeletes[tid] || []);
  list.add(profileId);
  s.pendingDeletes[tid] = [...list];
  writeState(s);
}

export function syncNow() {
  if (inFlightSync) return inFlightSync;
  inFlightSync = _doSync().finally(() => {
    inFlightSync = null;
  });
  return inFlightSync;
}

async function _doSync() {
  const s = readState();
  if (!s.token || !s.activeTeamId) {
    return { ok: false, skipped: true, reason: 'not in active team' };
  }
  const teamId = s.activeTeamId;
  const serverUrl = s.serverUrl || DEFAULT_SYNC_URL;
  const teamSynced = s.synced[teamId] || (s.synced[teamId] = {});
  const pendingDeletes = new Set(s.pendingDeletes[teamId] || []);

  try {
    const listResp = await requestJson(
      serverUrl,
      'GET',
      `/api/sync/list?teamId=${encodeURIComponent(teamId)}`,
      { token: s.token }
    );
    const remoteItems = listResp.profiles || [];
    const remoteMap = new Map(remoteItems.map((r) => [r.profileId, r]));

    const localProfiles = listProfiles();
    const localMap = new Map();
    for (const p of localProfiles) {
      const cookies = readStoredCookies(p.id);
      const tabs = readTabs(p.id);
      localMap.set(p.id, {
        profile: p,
        cookies,
        tabs,
        localHash: computeLocalHash(p, cookies, tabs),
      });
    }

    const toPullIds = [];
    const toPush = [];
    let skippedRunning = 0;

    // 1. Check remote items for pull
    for (const r of remoteItems) {
      if (pendingDeletes.has(r.profileId)) continue;
      const syncedRec = teamSynced[r.profileId];
      const localItem = localMap.get(r.profileId);

      if (!syncedRec) {
        if (!r.deleted) {
          toPullIds.push(r.profileId);
        } else {
          teamSynced[r.profileId] = { version: r.version, remoteHash: r.contentHash, localHash: null };
        }
        continue;
      }

      if (r.version > syncedRec.version) {
        if (localItem && isRunning(r.profileId)) {
          skippedRunning++;
          continue;
        }
        // If local did not change since last sync, or remote is newer, pull remote.
        const localChanged = localItem ? localItem.localHash !== syncedRec.localHash : false;
        if (!localChanged || new Date(r.updatedAt).getTime() >= new Date(localItem?.profile?.updatedAt || 0).getTime()) {
          toPullIds.push(r.profileId);
        }
      }
    }

    const pullSet = new Set(toPullIds);

    // 2. Pull remote changes
    let pulled = 0;
    let deletedLocal = 0;
    if (toPullIds.length > 0) {
      const pullResp = await requestJson(serverUrl, 'POST', '/api/sync/pull', {
        token: s.token,
        body: { teamId, profileIds: toPullIds },
      });
      for (const item of pullResp.profiles || []) {
        if (isRunning(item.profileId)) {
          skippedRunning++;
          continue;
        }
        if (item.deleted) {
          if (readProfile(item.profileId)) {
            deleteProfile(item.profileId);
            deletedLocal++;
          }
          teamSynced[item.profileId] = {
            version: item.version,
            remoteHash: item.contentHash,
            localHash: null,
          };
          continue;
        }
        const prof = { ...item.profile, id: item.profileId };
        fs.mkdirSync(profileDir(item.profileId), { recursive: true });
        fs.mkdirSync(userDataDir(item.profileId), { recursive: true });
        writeProfile(prof);
        const cookies = Array.isArray(item.cookies) ? item.cookies : [];
        const tabs = Array.isArray(item.tabs) ? item.tabs : [];
        writeStoredCookies(item.profileId, cookies);
        writeTabs(item.profileId, tabs);
        // Re-read after writeProfile (which stamps updatedAt) so localHash matches disk
        const savedProf = readProfile(item.profileId) || prof;
        const localHash = computeLocalHash(savedProf, cookies, tabs);
        teamSynced[item.profileId] = {
          version: item.version,
          remoteHash: item.contentHash,
          localHash,
        };
        pulled++;
      }
    }

    // 3. Collect local changes & pending deletes to push
    for (const pid of pendingDeletes) {
      toPush.push({ profileId: pid, deleted: true, profile: {}, cookies: [], tabs: [] });
    }

    for (const [pid, item] of localMap.entries()) {
      if (pullSet.has(pid) || pendingDeletes.has(pid)) continue;
      if (isRunning(pid)) continue;
      const syncedRec = teamSynced[pid];
      const remoteItem = remoteMap.get(pid);
      if (!syncedRec && !remoteItem) {
        toPush.push({
          profileId: pid,
          deleted: false,
          profile: item.profile,
          cookies: item.cookies,
          tabs: item.tabs,
        });
      } else if (syncedRec && item.localHash !== syncedRec.localHash) {
        toPush.push({
          profileId: pid,
          deleted: false,
          profile: item.profile,
          cookies: item.cookies,
          tabs: item.tabs,
        });
      }
    }

    let pushed = 0;
    if (toPush.length > 0) {
      const pushResp = await requestJson(serverUrl, 'POST', '/api/sync/push', {
        token: s.token,
        body: { teamId, profiles: toPush },
      });
      const pushByPid = new Map(toPush.map((x) => [x.profileId, x]));
      for (const res of pushResp.results || []) {
        const sent = pushByPid.get(res.profileId);
        if (sent?.deleted) {
          pendingDeletes.delete(res.profileId);
          teamSynced[res.profileId] = {
            version: res.version,
            remoteHash: res.contentHash,
            localHash: null,
          };
        } else if (sent) {
          const item = localMap.get(res.profileId);
          teamSynced[res.profileId] = {
            version: res.version,
            remoteHash: res.contentHash,
            localHash: item?.localHash ?? null,
          };
        }
        pushed++;
      }
    }

    s.pendingDeletes[teamId] = [...pendingDeletes];
    s.lastSyncAt = new Date().toISOString();
    s.lastError = null;
    writeState(s);
    return { ok: true, pulled, pushed, deletedLocal, skippedRunning, lastSyncAt: s.lastSyncAt };
  } catch (err) {
    if (err.statusCode === 401) {
      s.token = null;
      s.user = null;
      s.teams = [];
      s.activeTeamId = null;
    }
    s.lastError = err.message;
    writeState(s);
    throw err;
  }
}

export function startAutoSync(intervalMs = 15000) {
  if (autoSyncTimer) return;
  autoSyncTimer = setInterval(() => {
    const s = readState();
    if (s.token && s.activeTeamId && !inFlightSync) {
      syncNow().catch(() => {});
    }
  }, intervalMs);
  autoSyncTimer.unref?.();
}

export function stopAutoSync() {
  if (autoSyncTimer) {
    clearInterval(autoSyncTimer);
    autoSyncTimer = null;
  }
}

export async function pushClientLog({ profileId = null, profileName = null, kind = 'launcher', content = '' } = {}) {
  const s = readState();
  if (!s.token || !content || !String(content).trim()) return { skipped: true };
  return requestJson(s.serverUrl || DEFAULT_SYNC_URL, 'POST', '/api/logs/push', {
    token: s.token,
    timeoutMs: 4000,
    body: {
      teamId: s.activeTeamId || null,
      profileId,
      profileName,
      kind,
      content: String(content).slice(-32768),
    },
  });
}

export async function uploadProfileLogs(profile) {
  if (!profile?.id) return;
  const s = readState();
  if (!s.token) return;
  const dir = profileDir(profile.id);
  const parts = [];
  for (const name of ['launcher.log', 'browser.log']) {
    const f = path.join(dir, name);
    if (!fs.existsSync(f)) continue;
    try {
      const txt = fs.readFileSync(f, 'utf8');
      if (txt.trim()) parts.push(`=== ${name} ===\n${txt.slice(-12000)}`);
    } catch {
      /* ignore */
    }
  }
  if (!parts.length) return;
  await pushClientLog({
    profileId: profile.id,
    profileName: profile.name || profile.id,
    kind: 'session',
    content: parts.join('\n\n'),
  });
}
