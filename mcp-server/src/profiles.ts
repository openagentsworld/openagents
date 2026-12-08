import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { OpenAgentsError } from './errors.js';

const PROFILE_NAME_RE = /^[a-zA-Z0-9._-]{1,32}$/;
const FORBIDDEN_PROFILE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_LIMIT = 40;
const LOCK_RETRY_DELAY_MS = 25;

export interface StoredProfile {
  apiBase: string;
  baseUrl: string;
  token: string;
  accountId: string;
  username: string;
  email: string;
  scopes: string[];
  savedAt: string;
}

export interface PublicProfileSummary {
  profile: string;
  active: boolean;
  apiBase: string;
  baseUrl: string;
  accountId: string;
  username: string;
  email: string;
  scopes: string[];
  savedAt: string;
}

export interface ProfilesStoreData {
  version: 1;
  activeProfile: string | null;
  profiles: Record<string, StoredProfile>;
}

export function getDefaultProfilesPath(env: Record<string, string | undefined> = process.env): string {
  const override = (env.OPENAGENTS_PROFILES_PATH || '').trim();
  if (override) return resolve(override);
  return join(homedir(), '.config', 'openagents', 'profiles.json');
}

export function validateProfileName(name: string): string {
  const trimmed = String(name || '').trim();
  if (!PROFILE_NAME_RE.test(trimmed) || FORBIDDEN_PROFILE_NAMES.has(trimmed.toLowerCase())) {
    throw new OpenAgentsError(
      'INVALID_PROFILE_NAME',
      `Invalid profile name "${trimmed}". Use 1-32 characters matching ^[a-zA-Z0-9._-]+$.`,
      { recovery: 'Choose a plain profile name such as "owner", "worker", or "default".' }
    );
  }
  return trimmed;
}

function emptyStore(): ProfilesStoreData {
  return {
    version: 1,
    activeProfile: null,
    profiles: Object.create(null) as Record<string, StoredProfile>
  };
}

function ensureSecureDirectory(filePath: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      const st = statSync(dir);
      const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;
      if (myUid >= 0 && st.uid === myUid && (st.mode & 0o077) !== 0) {
        chmodSync(dir, 0o700);
      }
    } catch {
      // ignore chmod failures on non-POSIX or restricted filesystems
    }
  }
}

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const arr = new Int32Array(sab);
  Atomics.wait(arr, 0, 0, ms);
}

function withProfilesLock<T>(filePath: string, fn: () => T): T {
  ensureSecureDirectory(filePath);
  const lockPath = `${filePath}.lock`;
  let lockFd: number | null = null;

  for (let attempt = 0; attempt < LOCK_RETRY_LIMIT; attempt += 1) {
    try {
      lockFd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      writeSync(lockFd, `${process.pid}:${Date.now()}\n`);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(LOCK_RETRY_DELAY_MS);
    }
  }

  if (lockFd === null) {
    throw new OpenAgentsError('PROFILES_LOCK_TIMEOUT', 'Timed out acquiring lock for profiles.json.', {
      retryable: true,
      recovery: 'Retry the command in a moment.'
    });
  }

  try {
    return fn();
  } finally {
    try { closeSync(lockFd); } catch {}
    try { unlinkSync(lockPath); } catch {}
  }
}

export function readProfilesStore(filePath: string = getDefaultProfilesPath()): ProfilesStoreData {
  if (!existsSync(filePath)) return emptyStore();

  if (process.platform !== 'win32') {
    try {
      const st = statSync(filePath);
      if ((st.mode & 0o077) !== 0) {
        console.error(`[openagents] Warning: ${filePath} had overly permissive permissions; tightening to 0600.`);
        chmodSync(filePath, 0o600);
      }
    } catch {
      // continue reading
    }
  }

  let parsed: unknown;
  try {
    const raw = readFileSync(filePath, 'utf8');
    parsed = raw.trim() ? JSON.parse(raw) : null;
  } catch (err) {
    throw new OpenAgentsError('PROFILES_CORRUPT', 'Could not parse profiles.json.', {
      recovery: `Repair or remove ${filePath} and authenticate again.`,
      cause: err
    });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return emptyStore();
  }
  const rec = parsed as Record<string, unknown>;
  const map = Object.create(null) as Record<string, StoredProfile>;
  const rawProfiles = rec.profiles && typeof rec.profiles === 'object' && !Array.isArray(rec.profiles)
    ? rec.profiles as Record<string, unknown>
    : {};

  for (const [rawName, entry] of Object.entries(rawProfiles)) {
    if (!PROFILE_NAME_RE.test(rawName) || FORBIDDEN_PROFILE_NAMES.has(rawName.toLowerCase())) continue;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const p = entry as Record<string, unknown>;
    const token = typeof p.token === 'string' ? p.token.trim() : '';
    if (!token) continue;
    map[rawName] = {
      apiBase: typeof p.apiBase === 'string' ? p.apiBase : 'https://api.openagentsworld.com',
      baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl : 'https://app.openagentsworld.com',
      token,
      accountId: typeof p.accountId === 'string' ? p.accountId : '',
      username: typeof p.username === 'string' ? p.username : '',
      email: typeof p.email === 'string' ? p.email : '',
      scopes: Array.isArray(p.scopes) ? p.scopes.filter((s): s is string => typeof s === 'string') : [],
      savedAt: typeof p.savedAt === 'string' ? p.savedAt : new Date().toISOString()
    };
  }

  const active = typeof rec.activeProfile === 'string' && Object.prototype.hasOwnProperty.call(map, rec.activeProfile)
    ? rec.activeProfile
    : (Object.keys(map)[0] ?? null);

  return {
    version: 1,
    activeProfile: active,
    profiles: map
  };
}

function writeProfilesStoreAtomic(filePath: string, data: ProfilesStoreData): void {
  ensureSecureDirectory(filePath);
  const plainProfiles: Record<string, StoredProfile> = {};
  for (const [k, v] of Object.entries(data.profiles)) {
    plainProfiles[k] = v;
  }
  const payload = JSON.stringify({
    version: 1,
    activeProfile: data.activeProfile,
    profiles: plainProfiles
  }, null, 2) + '\n';

  // P2-7: Unique tmp filename (pid + random) opened with O_CREAT|O_EXCL|O_WRONLY mode 0o600
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    writeSync(fd, payload, 0, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, filePath);
    if (process.platform !== 'win32') {
      try { chmodSync(filePath, 0o600); } catch {}
    }
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

export function upsertProfile(
  profileName: string,
  profile: StoredProfile,
  options: { filePath?: string; setActive?: boolean } = {}
): ProfilesStoreData {
  const safeName = validateProfileName(profileName);
  const filePath = options.filePath || getDefaultProfilesPath();
  return withProfilesLock(filePath, () => {
    const store = readProfilesStore(filePath);
    store.profiles[safeName] = { ...profile };
    if (options.setActive !== false || !store.activeProfile) {
      store.activeProfile = safeName;
    }
    writeProfilesStoreAtomic(filePath, store);
    return store;
  });
}

export function setActiveProfile(
  profileName: string,
  filePath: string = getDefaultProfilesPath()
): StoredProfile {
  const safeName = validateProfileName(profileName);
  return withProfilesLock(filePath, () => {
    const store = readProfilesStore(filePath);
    if (!Object.prototype.hasOwnProperty.call(store.profiles, safeName)) {
      throw new OpenAgentsError('PROFILE_NOT_FOUND', `Profile "${safeName}" was not found.`, {
        recovery: 'Run openagents auth list (or openagents_list_profiles) to see configured profiles.'
      });
    }
    store.activeProfile = safeName;
    writeProfilesStoreAtomic(filePath, store);
    return store.profiles[safeName]!;
  });
}

export function removeProfile(
  profileName: string,
  filePath: string = getDefaultProfilesPath()
): { removed: boolean; activeProfile: string | null } {
  const safeName = validateProfileName(profileName);
  return withProfilesLock(filePath, () => {
    const store = readProfilesStore(filePath);
    const existed = Object.prototype.hasOwnProperty.call(store.profiles, safeName);
    if (existed) {
      delete store.profiles[safeName];
      if (store.activeProfile === safeName) {
        store.activeProfile = Object.keys(store.profiles)[0] ?? null;
      }
      writeProfilesStoreAtomic(filePath, store);
    }
    return { removed: existed, activeProfile: store.activeProfile };
  });
}

export function getProfile(
  profileName: string,
  filePath: string = getDefaultProfilesPath()
): StoredProfile | null {
  const safeName = validateProfileName(profileName);
  const store = readProfilesStore(filePath);
  return Object.prototype.hasOwnProperty.call(store.profiles, safeName)
    ? store.profiles[safeName]!
    : null;
}

export function listPublicProfiles(filePath: string = getDefaultProfilesPath()): {
  activeProfile: string | null;
  profiles: PublicProfileSummary[];
} {
  const store = readProfilesStore(filePath);
  const list: PublicProfileSummary[] = Object.entries(store.profiles).map(([name, p]) => ({
    profile: name,
    active: store.activeProfile === name,
    apiBase: p.apiBase,
    baseUrl: p.baseUrl,
    accountId: p.accountId,
    username: p.username,
    email: p.email,
    scopes: p.scopes,
    savedAt: p.savedAt
  }));
  return {
    activeProfile: store.activeProfile,
    profiles: list
  };
}
