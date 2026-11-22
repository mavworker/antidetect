import fs from 'node:fs';
import path from 'node:path';
import { randomId, shortHash, sha256 } from './util.mjs';
import { DATA_ROOT } from './runtime-env.mjs';

export const ROOT = DATA_ROOT;
export const PROFILES_DIR = path.join(ROOT, 'profiles');

export function ensureDirs() {
  fs.mkdirSync(PROFILES_DIR, { recursive: true });
}

export function profileDir(id) {
  return path.join(PROFILES_DIR, id);
}

export function profileFile(id) {
  return path.join(profileDir(id), 'profile.json');
}

export function userDataDir(id) {
  return path.join(profileDir(id), 'userdata');
}

const DEFAULT_PROFILE = {
  os: 'auto',
  archetype: 'auto',
  chromeVersion: 'auto',
  proxy: null,
  locale: 'ru-RU',
  timezone: 'auto',
  languages: null,
  screen: 'auto',
  hardware: { cores: 'auto', memory: 'auto' },
  webgl: 'auto',
  canvas: { noise: 0.5 },
  audio: { noise: 0.35 },
  webrtc: 'proxy',
  ua: 'native',
  browser: { channel: null, path: null },
  notes: '',
  lastLaunch: null,
  launches: 0,
};

export function createProfile(input = {}) {
  ensureDirs();
  const name = String(input.name ?? '').trim();
  if (!name) throw new Error('profile name is required');
  const existing = listProfiles().find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (existing) throw new Error(`profile "${name}" already exists (${existing.id})`);

  const seed = input.seed != null ? Number(input.seed) >>> 0 : parseInt(shortHash(`${name}:${Date.now()}`, 8), 16) >>> 0;
  const id = input.id ?? randomId('p');

  const profile = {
    ...structuredClone(DEFAULT_PROFILE),
    ...input,
    id,
    name,
    seed,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const dir = profileDir(id);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(userDataDir(id), { recursive: true });
  writeProfile(profile);
  return profile;
}

export function writeProfile(profile) {
  ensureDirs();
  profile.updatedAt = new Date().toISOString();
  const file = profileFile(profile.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(profile, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function readProfile(id) {
  const file = profileFile(id);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function listProfiles() {
  ensureDirs();
  const out = [];
  for (const entry of fs.readdirSync(PROFILES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const profile = readProfile(entry.name);
    if (profile) out.push(profile);
  }
  out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return out;
}

/** Accepts an id, an exact name, or a case-insensitive name. */
export function resolveProfile(ref) {
  if (!ref) throw new Error('profile reference is required');
  const direct = readProfile(ref);
  if (direct) return direct;
  const all = listProfiles();
  const exact = all.find((p) => p.name === ref);
  if (exact) return exact;
  const loose = all.find((p) => p.name.toLowerCase() === String(ref).toLowerCase());
  if (loose) return loose;
  const idPrefix = all.filter((p) => p.id.startsWith(ref));
  if (idPrefix.length === 1) return idPrefix[0];
  throw new Error(`profile not found: ${ref}`);
}

export function deleteProfile(ref, { keepData = false } = {}) {
  const profile = resolveProfile(ref);
  const dir = profileDir(profile.id);
  if (keepData) {
    fs.rmSync(profileFile(profile.id), { force: true });
    return profile;
  }
  assertInsideProfiles(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  return profile;
}

function assertInsideProfiles(dir) {
  const resolved = path.resolve(dir);
  const root = path.resolve(PROFILES_DIR);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`refusing to delete outside the profiles directory: ${resolved}`);
  }
  if (resolved === root) throw new Error('refusing to delete the profiles directory itself');
}

export function seedFor(profile) {
  if (profile.seed != null) return Number(profile.seed) >>> 0;
  return parseInt(sha256(String(profile.id)).slice(0, 8), 16) >>> 0;
}

/* ------------------------------- locking ------------------------------- */

export function lockPath(id) {
  return path.join(profileDir(id), '.lock');
}

export function runtimePath(id) {
  return path.join(profileDir(id), '.runtime.json');
}

export function readRuntimeInfo(id) {
  if (!isRunning(id)) return null;
  try {
    return JSON.parse(fs.readFileSync(runtimePath(id), 'utf8'));
  } catch {
    return null;
  }
}

/** True while a launcher process holds the profile's lock. */
export function isRunning(id) {
  try {
    const raw = fs.readFileSync(lockPath(id), 'utf8').trim();
    const pid = Number(raw.split(':')[0]);
    return Boolean(pid) && isAlive(pid);
  } catch {
    return false;
  }
}

export function acquireLock(id) {
  const file = lockPath(id);
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8').trim();
    const [pidStr] = raw.split(':');
    const pid = Number(pidStr);
    if (pid && isAlive(pid)) {
      throw new Error(`profile is already running (pid ${pid}). Close that window or remove ${file}`);
    }
    fs.rmSync(file, { force: true });
  }
  fs.writeFileSync(file, `${process.pid}:${new Date().toISOString()}`, 'utf8');
  return () => {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
  };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}
