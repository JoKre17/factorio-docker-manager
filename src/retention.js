import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

const stateVersion = 1;
const serverIdPattern = /^[a-f0-9]{64}$/;
const backupIdPattern = /^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{16}$/;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const MONTH_MS = 30 * DAY_MS;

export const defaultRetentionPolicy = Object.freeze({
  keepAllMinutes: 60,
  hourly: 24,
  daily: 7,
  weekly: 4,
  monthly: 3,
  lowDiskBytes: 1024 * 1024 * 1024,
});

export const retentionLimits = Object.freeze({
  maxKeepAllMinutes: 7 * 24 * 60,
  maxHourly: 720,
  maxDaily: 365,
  maxWeekly: 104,
  maxMonthly: 60,
  maxLowDiskBytes: 1024 * 1024 * 1024 * 1024,
  maxProtectedIdsPerServer: 500,
});

const policyBounds = Object.freeze({
  keepAllMinutes: [0, retentionLimits.maxKeepAllMinutes],
  hourly: [0, retentionLimits.maxHourly],
  daily: [0, retentionLimits.maxDaily],
  weekly: [0, retentionLimits.maxWeekly],
  monthly: [0, retentionLimits.maxMonthly],
  lowDiskBytes: [0, retentionLimits.maxLowDiskBytes],
});

export class RetentionError extends Error {
  constructor(message, statusCode = 400, options = {}) {
    super(message, options);
    this.name = 'RetentionError';
    this.statusCode = statusCode;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function validateRetentionPolicy(input) {
  if (!isPlainObject(input)) {
    throw new RetentionError('Retention policy must be a JSON object.', 400);
  }
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(policyBounds, key)) {
      throw new RetentionError(`Unknown retention policy field "${key}".`, 400);
    }
  }
  const normalized = {};
  for (const [key, [min, max]] of Object.entries(policyBounds)) {
    const raw = Object.hasOwn(input, key) ? input[key] : defaultRetentionPolicy[key];
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
      throw new RetentionError(`Retention policy "${key}" must be an integer between ${min} and ${max}.`, 400);
    }
    normalized[key] = raw;
  }
  return normalized;
}

export function evaluateRetention({
  backups = [],
  incomplete = [],
  unrecognized = 0,
  policy = defaultRetentionPolicy,
  now = new Date(),
  protectedBackupIds = [],
  referencedBackupIds = [],
} = {}) {
  const validPolicy = validateRetentionPolicy(policy);
  const nowMs = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.parse(now);
  if (!Number.isFinite(nowMs)) {
    throw new RetentionError('Invalid evaluation clock timestamp.', 500);
  }

  const manualProtectedSet = new Set(Array.isArray(protectedBackupIds) ? protectedBackupIds : []);
  const referencedSet = new Set(Array.isArray(referencedBackupIds) ? referencedBackupIds : []);

  const skipped = [];
  for (const item of incomplete) {
    skipped.push({
      id: item?.id ?? 'unknown',
      status: 'incomplete',
      reason: 'Incomplete staging directory; never deleted automatically by retention.',
    });
  }

  const usable = [];
  for (const backup of backups) {
    if (!backup || backup.status !== 'complete') {
      skipped.push({
        id: backup?.id ?? 'unknown',
        status: backup?.status ?? 'invalid',
        reason: backup?.reason ?? 'Invalid or unreadable backup; never deleted automatically by retention.',
      });
      continue;
    }
    const tsMs = typeof backup.createdAt === 'string' ? Date.parse(backup.createdAt) : Number.NaN;
    if (!Number.isFinite(tsMs)) {
      skipped.push({
        id: backup.id,
        status: 'unreadable-timestamp',
        reason: 'Backup createdAt timestamp is unreadable; never deleted automatically by retention.',
      });
      continue;
    }
    usable.push({ id: backup.id, tsMs, backup });
  }

  // Newest first; tie-break by lexicographically greatest backup ID.
  usable.sort((a, b) => (b.tsMs !== a.tsMs ? b.tsMs - a.tsMs : (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)));

  const reasonsById = new Map();
  const addReason = (backupId, reason) => {
    let set = reasonsById.get(backupId);
    if (!set) {
      set = new Set();
      reasonsById.set(backupId, set);
    }
    set.add(reason);
  };

  // Always preserve the last usable recovery point regardless of policy windows.
  if (usable.length > 0) {
    addReason(usable[0].id, 'last-usable-recovery-point');
  }

  const keepAllMs = validPolicy.keepAllMinutes * MINUTE_MS;
  for (const item of usable) {
    if (item.backup.protected === true) addReason(item.id, 'protected-manifest');
    if (manualProtectedSet.has(item.id)) addReason(item.id, 'protected-manual');
    if (referencedSet.has(item.id)) addReason(item.id, 'referenced-by-recovery');
    const ageMs = nowMs - item.tsMs;
    if (ageMs < 0) {
      addReason(item.id, 'future-timestamp');
    } else if (validPolicy.keepAllMinutes > 0 && ageMs <= keepAllMs) {
      addReason(item.id, 'keep-all-window');
    }
  }

  const tiers = [
    ['hourly', validPolicy.hourly, HOUR_MS],
    ['daily', validPolicy.daily, DAY_MS],
    ['weekly', validPolicy.weekly, WEEK_MS],
    ['monthly', validPolicy.monthly, MONTH_MS],
  ];
  for (const [tierName, count, unitMs] of tiers) {
    if (count <= 0) continue;
    const seenBuckets = new Set();
    for (const item of usable) {
      const ageMs = nowMs - item.tsMs;
      if (ageMs < 0) continue;
      const bucketIndex = Math.floor(ageMs / unitMs);
      if (bucketIndex >= 0 && bucketIndex < count && !seenBuckets.has(bucketIndex)) {
        seenBuckets.add(bucketIndex);
        addReason(item.id, `${tierName}:${bucketIndex}`);
      }
    }
  }

  const keep = [];
  const candidates = [];
  for (const item of usable) {
    const reasons = [...(reasonsById.get(item.id) ?? [])];
    const manifestProtected = item.backup.protected === true;
    const manualProtected = manualProtectedSet.has(item.id);
    const totalBytes = Number.isSafeInteger(item.backup.totalBytes) ? item.backup.totalBytes : 0;
    if (reasons.length > 0) {
      keep.push({
        id: item.id,
        createdAt: item.backup.createdAt,
        completedAt: item.backup.completedAt,
        totalBytes,
        protected: manifestProtected || manualProtected,
        manifestProtected,
        manualProtected,
        reasons,
      });
    } else {
      candidates.push({
        id: item.id,
        createdAt: item.backup.createdAt,
        completedAt: item.backup.completedAt,
        totalBytes,
      });
    }
  }

  const keptBytes = keep.reduce((sum, item) => sum + item.totalBytes, 0);
  const reclaimableBytes = candidates.reduce((sum, item) => sum + item.totalBytes, 0);

  return {
    evaluatedAt: new Date(nowMs).toISOString(),
    policy: validPolicy,
    keep,
    delete: candidates,
    skipped,
    unrecognizedCount: Number.isSafeInteger(unrecognized) && unrecognized >= 0 ? unrecognized : 0,
    keptBytes,
    reclaimableBytes,
    totalBackupBytes: keptBytes + reclaimableBytes,
  };
}

function validStoredState(value) {
  if (!isPlainObject(value) || value.version !== stateVersion || !isPlainObject(value.servers)) {
    return false;
  }
  for (const [serverId, entry] of Object.entries(value.servers)) {
    if (!serverIdPattern.test(serverId) || !isPlainObject(entry)) return false;
    try {
      validateRetentionPolicy(entry.policy);
    } catch {
      return false;
    }
    if (!Array.isArray(entry.protectedBackupIds)
      || entry.protectedBackupIds.length > retentionLimits.maxProtectedIdsPerServer
      || !entry.protectedBackupIds.every((id) => typeof id === 'string' && backupIdPattern.test(id))) {
      return false;
    }
    if (entry.updatedAt !== null && typeof entry.updatedAt !== 'string') return false;
  }
  return true;
}

export class RetentionPolicyStore {
  #path;
  #queue = Promise.resolve();

  constructor(path) {
    this.#path = path;
  }

  async #read() {
    let text;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { version: stateVersion, servers: {} };
      throw new RetentionError('The retention policy store could not be read.', 503);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!validStoredState(parsed)) {
      throw new RetentionError('The retention policy store is invalid or unsupported.', 503);
    }
    return parsed;
  }

  async #write(state) {
    const temporaryPath = `${this.#path}.${randomUUID()}.tmp`;
    let handle;
    try {
      await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
      handle = await open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporaryPath, this.#path);
      const directory = await open(dirname(this.#path), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } catch {
      try { await handle?.close(); } catch { /* write already failed */ }
      try { await unlink(temporaryPath); } catch { /* temp file may not exist */ }
      throw new RetentionError('The retention policy store could not be saved.', 503);
    }
  }

  #update(mutate) {
    const run = this.#queue.then(async () => {
      const state = await this.#read();
      const result = mutate(state);
      await this.#write(state);
      return result;
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  async getServerConfig(serverId) {
    if (!serverIdPattern.test(serverId)) {
      throw new RetentionError('Invalid server identifier.', 400);
    }
    const state = await this.#read();
    const entry = state.servers[serverId];
    if (!entry) {
      return {
        policy: { ...defaultRetentionPolicy },
        protectedBackupIds: [],
        updatedAt: null,
        isDefault: true,
      };
    }
    return {
      policy: validateRetentionPolicy(entry.policy),
      protectedBackupIds: [...entry.protectedBackupIds].sort(),
      updatedAt: entry.updatedAt,
      isDefault: false,
    };
  }

  async setServerPolicy(serverId, policyInput) {
    if (!serverIdPattern.test(serverId)) {
      throw new RetentionError('Invalid server identifier.', 400);
    }
    const policy = validateRetentionPolicy(policyInput);
    return this.#update((state) => {
      const existing = state.servers[serverId];
      const protectedBackupIds = existing ? [...existing.protectedBackupIds] : [];
      const updatedAt = new Date().toISOString();
      state.servers[serverId] = { policy, protectedBackupIds, updatedAt };
      return {
        policy,
        protectedBackupIds: [...protectedBackupIds].sort(),
        updatedAt,
        isDefault: false,
      };
    });
  }

  async setBackupProtection(serverId, backupId, isProtected) {
    if (!serverIdPattern.test(serverId)) {
      throw new RetentionError('Invalid server identifier.', 400);
    }
    if (typeof backupId !== 'string' || !backupIdPattern.test(backupId)) {
      throw new RetentionError('Invalid backup identifier.', 400);
    }
    if (typeof isProtected !== 'boolean') {
      throw new RetentionError('The protected field must be a boolean.', 400);
    }
    return this.#update((state) => {
      const existing = state.servers[serverId] ?? {
        policy: { ...defaultRetentionPolicy },
        protectedBackupIds: [],
        updatedAt: null,
      };
      const set = new Set(existing.protectedBackupIds);
      if (isProtected) {
        if (!set.has(backupId) && set.size >= retentionLimits.maxProtectedIdsPerServer) {
          throw new RetentionError(`At most ${retentionLimits.maxProtectedIdsPerServer} manually protected backups per server are supported.`, 409);
        }
        set.add(backupId);
      } else {
        set.delete(backupId);
      }
      const protectedBackupIds = [...set].sort();
      const updatedAt = new Date().toISOString();
      state.servers[serverId] = {
        policy: validateRetentionPolicy(existing.policy),
        protectedBackupIds,
        updatedAt,
      };
      return { backupId, protected: isProtected, protectedBackupIds };
    });
  }

  async migrateServerId(oldId, newId) {
    if (!serverIdPattern.test(oldId ?? '') || !serverIdPattern.test(newId ?? '')) {
      throw new RetentionError('Invalid server identifier for retention migration.', 400);
    }
    if (oldId === newId) return { migrated: false };
    return this.#update((state) => {
      const existing = state.servers[oldId];
      if (!existing) return { migrated: false };
      state.servers[newId] = {
        policy: validateRetentionPolicy(existing.policy),
        protectedBackupIds: [...existing.protectedBackupIds],
        updatedAt: new Date().toISOString(),
      };
      delete state.servers[oldId];
      return { migrated: true };
    });
  }
}
