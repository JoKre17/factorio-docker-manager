import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

const stateVersion = 1;
const serverIdPattern = /^[a-f0-9]{64}$/;
const versionPattern = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9._-]+)?$/;
const factorioImagePattern = /^(?:(?:docker\.io|index\.docker\.io)\/)?factoriotools\/factorio(?::[^/]+|@sha256:[a-f0-9]{64})?$/i;

export const FACTORIO_RELEASES_URL = 'https://factorio.com/api/latest-releases';
export const RELEASES_TIMEOUT_MS = 10_000;
export const RELEASES_MAX_BYTES = 64 * 1024;
export const VALID_CHANNELS = Object.freeze(['stable', 'latest', 'pinned']);

export const defaultUpdatePolicy = Object.freeze({
  autoCheckEnabled: true,
  checkIntervalMinutes: 60,
  channel: 'stable',
  autoUpgradeEnabled: false,
  requireZeroPlayers: true,
  healthTimeoutSeconds: 150,
});

export const updatePolicyLimits = Object.freeze({
  minCheckIntervalMinutes: 30,
  maxCheckIntervalMinutes: 1440,
  minHealthTimeoutSeconds: 60,
  maxHealthTimeoutSeconds: 300,
  maxFailedVersionsPerServer: 100,
});

export class UpdateError extends Error {
  constructor(message, statusCode = 400, options = {}) {
    super(message, options);
    this.name = 'UpdateError';
    this.statusCode = statusCode;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function validateUpdatePolicy(input, base = defaultUpdatePolicy) {
  if (!isPlainObject(input)) {
    throw new UpdateError('Update policy must be a JSON object.', 400);
  }
  const allowedKeys = new Set(Object.keys(defaultUpdatePolicy));
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new UpdateError(`Unknown update policy field "${key}".`, 400);
    }
  }
  const baseline = isPlainObject(base) ? base : defaultUpdatePolicy;
  const pick = (key) => (Object.hasOwn(input, key)
    ? input[key]
    : (Object.hasOwn(baseline, key) ? baseline[key] : defaultUpdatePolicy[key]));

  const autoCheckEnabled = pick('autoCheckEnabled');
  if (typeof autoCheckEnabled !== 'boolean') {
    throw new UpdateError('Update policy "autoCheckEnabled" must be a boolean.', 400);
  }
  const checkIntervalMinutes = pick('checkIntervalMinutes');
  if (typeof checkIntervalMinutes !== 'number' || !Number.isSafeInteger(checkIntervalMinutes)
    || checkIntervalMinutes < updatePolicyLimits.minCheckIntervalMinutes
    || checkIntervalMinutes > updatePolicyLimits.maxCheckIntervalMinutes) {
    throw new UpdateError(
      `Update policy "checkIntervalMinutes" must be an integer between ${updatePolicyLimits.minCheckIntervalMinutes} and ${updatePolicyLimits.maxCheckIntervalMinutes}.`,
      400,
    );
  }
  const channel = pick('channel');
  if (typeof channel !== 'string' || !VALID_CHANNELS.includes(channel)) {
    throw new UpdateError(`Update policy "channel" must be one of: ${VALID_CHANNELS.join(', ')}.`, 400);
  }
  const autoUpgradeEnabled = pick('autoUpgradeEnabled');
  if (typeof autoUpgradeEnabled !== 'boolean') {
    throw new UpdateError('Update policy "autoUpgradeEnabled" must be a boolean.', 400);
  }
  const requireZeroPlayers = pick('requireZeroPlayers');
  if (typeof requireZeroPlayers !== 'boolean') {
    throw new UpdateError('Update policy "requireZeroPlayers" must be a boolean.', 400);
  }
  const healthTimeoutSeconds = pick('healthTimeoutSeconds');
  if (typeof healthTimeoutSeconds !== 'number' || !Number.isSafeInteger(healthTimeoutSeconds)
    || healthTimeoutSeconds < updatePolicyLimits.minHealthTimeoutSeconds
    || healthTimeoutSeconds > updatePolicyLimits.maxHealthTimeoutSeconds) {
    throw new UpdateError(
      `Update policy "healthTimeoutSeconds" must be an integer between ${updatePolicyLimits.minHealthTimeoutSeconds} and ${updatePolicyLimits.maxHealthTimeoutSeconds}.`,
      400,
    );
  }
  return {
    autoCheckEnabled,
    checkIntervalMinutes,
    channel,
    autoUpgradeEnabled,
    requireZeroPlayers,
    healthTimeoutSeconds,
  };
}

function validFailedVersionItem(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\0\r\n]/.test(value);
}

function validStoredState(value) {
  if (!isPlainObject(value) || value.version !== stateVersion || !isPlainObject(value.servers)) {
    return false;
  }
  for (const [serverId, entry] of Object.entries(value.servers)) {
    if (!serverIdPattern.test(serverId) || !isPlainObject(entry)) return false;
    try {
      validateUpdatePolicy(entry.policy);
    } catch {
      return false;
    }
    if (!Array.isArray(entry.failedVersions)
      || entry.failedVersions.length > updatePolicyLimits.maxFailedVersionsPerServer
      || !entry.failedVersions.every(validFailedVersionItem)) {
      return false;
    }
    if (entry.lastCheckedAt !== null && entry.lastCheckedAt !== undefined
      && (typeof entry.lastCheckedAt !== 'string' || !Number.isFinite(Date.parse(entry.lastCheckedAt)))) {
      return false;
    }
    if (entry.lastCheck !== null && entry.lastCheck !== undefined && !isPlainObject(entry.lastCheck)) {
      return false;
    }
    if (entry.updatedAt !== null && entry.updatedAt !== undefined
      && (typeof entry.updatedAt !== 'string' || !Number.isFinite(Date.parse(entry.updatedAt)))) {
      return false;
    }
  }
  return true;
}

export function compareFactorioVersions(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return 0;
  const parse = (value) => {
    const [core, pre = ''] = value.trim().split('-', 2);
    const parts = core.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : Number.NaN));
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
    return { parts, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    if (pa.parts[i] !== pb.parts[i]) return pa.parts[i] - pb.parts[i];
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

async function readBoundedText(response, maxBytes) {
  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          throw new UpdateError(`Upstream release feed exceeded ${maxBytes}-byte limit.`, 502);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new UpdateError(`Upstream release feed exceeded ${maxBytes}-byte limit.`, 502);
  }
  return text;
}

function extractReleaseVersion(branch) {
  if (!branch || typeof branch !== 'object') return null;
  for (const key of ['headless', 'alpha', 'demo']) {
    const candidate = branch[key];
    if (typeof candidate === 'string' && versionPattern.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  return null;
}

export async function checkLatestReleases({
  fetchReleasesFn = null,
  timeoutMs = RELEASES_TIMEOUT_MS,
  maxBytes = RELEASES_MAX_BYTES,
  nowFn = () => new Date(),
} = {}) {
  const fetchedAt = nowFn().toISOString();
  try {
    let payload;
    if (fetchReleasesFn) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`Release check timed out after ${timeoutMs} ms.`)), timeoutMs);
      let result;
      try {
        result = await fetchReleasesFn(FACTORIO_RELEASES_URL, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (result && typeof result.ok === 'boolean') {
        if (!result.ok) {
          throw new UpdateError(`Upstream release API returned HTTP ${result.status ?? 'error'}.`, 502);
        }
        const raw = await readBoundedText(result, maxBytes);
        payload = JSON.parse(raw);
      } else {
        const serialized = JSON.stringify(result);
        if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > maxBytes) {
          throw new UpdateError(`Upstream release payload exceeded ${maxBytes}-byte limit.`, 502);
        }
        payload = result;
      }
    } else {
      const response = await fetch(FACTORIO_RELEASES_URL, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new UpdateError(`Upstream release API returned HTTP ${response.status}.`, 502);
      }
      const raw = await readBoundedText(response, maxBytes);
      payload = JSON.parse(raw);
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new UpdateError('Upstream release feed returned an invalid JSON structure.', 502);
    }
    const stable = extractReleaseVersion(payload.stable);
    const experimental = extractReleaseVersion(payload.experimental);
    if (!stable && !experimental) {
      throw new UpdateError('Upstream release feed did not contain recognizable Factorio versions.', 502);
    }
    return {
      stable,
      experimental,
      fetchedAt,
      error: null,
    };
  } catch (error) {
    return {
      stable: null,
      experimental: null,
      fetchedAt,
      error: error?.message || 'Unable to fetch upstream Factorio releases.',
    };
  }
}

export function resolveTargetForChannel({ server, channel, releases, localImage = null }) {
  const currentVersion = server.version ?? null;
  const currentImage = server.image ?? null;
  const currentImageId = server.imageId ?? null;

  if (channel === 'pinned') {
    return {
      channel,
      currentVersion,
      currentImage,
      currentImageId,
      targetVersion: currentVersion,
      targetImage: currentImage,
      targetImageId: currentImageId,
      updateAvailable: false,
      source: 'pinned',
      reason: 'Update channel is pinned to the current image.',
    };
  }

  const releaseVersion = channel === 'latest'
    ? (releases?.experimental || releases?.stable || null)
    : (releases?.stable || null);

  if (releaseVersion) {
    const newerVersion = currentVersion
      ? compareFactorioVersions(releaseVersion, currentVersion) > 0
      : false;
    const tagTargetImage = `factoriotools/factorio:${releaseVersion}`;
    const localDiffers = Boolean(localImage?.id && currentImageId && localImage.id !== currentImageId
      && (!localImage.labels?.['factorio.version'] || !currentVersion
        || compareFactorioVersions(localImage.labels['factorio.version'], currentVersion) >= 0));

    const updateAvailable = newerVersion || (localDiffers && releaseVersion === localImage?.labels?.['factorio.version']);
    return {
      channel,
      currentVersion,
      currentImage,
      currentImageId,
      targetVersion: releaseVersion,
      targetImage: tagTargetImage,
      targetImageId: localImage?.id ?? null,
      updateAvailable,
      source: 'factorio-api',
      reason: updateAvailable
        ? `Factorio ${releaseVersion} is available on the ${channel} channel.`
        : (currentVersion ? `Server is up to date (${currentVersion}).` : 'Current server version label is unknown.'),
    };
  }

  // Fallback to locally pulled image inspection when offline/unreachable.
  const localVersion = typeof localImage?.labels?.['factorio.version'] === 'string'
    && versionPattern.test(localImage.labels['factorio.version'].trim())
    ? localImage.labels['factorio.version'].trim()
    : null;
  if (localImage?.id && currentImageId && localImage.id !== currentImageId) {
    const versionOk = !localVersion || !currentVersion || compareFactorioVersions(localVersion, currentVersion) >= 0;
    if (versionOk) {
      return {
        channel,
        currentVersion,
        currentImage,
        currentImageId,
        targetVersion: localVersion ?? currentVersion,
        targetImage: localImage.imageRef || currentImage,
        targetImageId: localImage.id,
        updateAvailable: true,
        source: 'local-image',
        reason: localVersion
          ? `Locally pulled image has Factorio ${localVersion} (digest ${localImage.id.slice(0, 19)}).`
          : `Locally pulled image has a newer digest (${localImage.id.slice(0, 19)}).`,
      };
    }
  }

  return {
    channel,
    currentVersion,
    currentImage,
    currentImageId,
    targetVersion: localVersion ?? currentVersion,
    targetImage: currentImage,
    targetImageId: localImage?.id ?? null,
    updateAvailable: false,
    source: releases?.error ? 'offline' : 'local-image',
    reason: releases?.error
      ? `Release check failed (${releases.error}) and no newer local image was found.`
      : 'No newer update was found.',
  };
}

export function validateTargetImageReference(targetImage) {
  if (typeof targetImage !== 'string' || !factorioImagePattern.test(targetImage) || /[\0\r\n]/.test(targetImage)) {
    throw new UpdateError('Target image must be a valid factoriotools/factorio reference.', 400);
  }
  return targetImage.trim();
}

export function validateTargetVersionString(targetVersion) {
  if (targetVersion === null || targetVersion === undefined || targetVersion === '') return null;
  if (typeof targetVersion !== 'string' || !versionPattern.test(targetVersion.trim())) {
    throw new UpdateError('Target version must be a valid Factorio version string (e.g. 2.1.25).', 400);
  }
  return targetVersion.trim();
}

export const FATAL_FACTORIO_LOG_PATTERNS = Object.freeze([
  /Error Util\.cpp/i,
  /Failed to load mods/i,
  /mod\b.*\bnot compatible/i,
  /Error ModManager\.cpp/i,
  /Error Main\.cpp.*Error/i,
  /Cannot load save.*version/i,
  /Save\b.*\bwas saved with a newer version/i,
]);

export function scanLogsForFatalErrors(logText) {
  if (typeof logText !== 'string' || !logText) return null;
  const lines = logText.split(/\r?\n/);
  for (const line of lines) {
    for (const pattern of FATAL_FACTORIO_LOG_PATTERNS) {
      if (pattern.test(line)) {
        return line.trim().slice(0, 300);
      }
    }
  }
  return null;
}

export class UpdatePolicyStore {
  #path;
  #queue = Promise.resolve();
  #now;

  constructor(path, { nowFn = () => new Date() } = {}) {
    if (typeof path !== 'string' || path.length === 0) {
      throw new TypeError('Update policy store path is required');
    }
    this.#path = path;
    this.#now = nowFn;
  }

  async #read() {
    let text;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { version: stateVersion, servers: {} };
      throw new UpdateError('The update policy store could not be read.', 503, { cause: error });
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!validStoredState(parsed)) {
      throw new UpdateError('The update policy store is invalid or unsupported.', 503);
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
    } catch (error) {
      try { await handle?.close(); } catch { /* write already failed */ }
      try { await unlink(temporaryPath); } catch { /* temp file may not exist */ }
      throw new UpdateError('The update policy store could not be saved.', 503, { cause: error });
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

  #serializeRead(readFn) {
    const run = this.#queue.then(() => readFn());
    this.#queue = run.catch(() => {});
    return run;
  }

  #formatEntry(entry) {
    if (!entry) {
      return {
        policy: { ...defaultUpdatePolicy },
        failedVersions: [],
        lastCheckedAt: null,
        lastCheck: null,
        updatedAt: null,
        isDefault: true,
      };
    }
    return {
      policy: validateUpdatePolicy(entry.policy),
      failedVersions: [...entry.failedVersions],
      lastCheckedAt: entry.lastCheckedAt ?? null,
      lastCheck: entry.lastCheck ?? null,
      updatedAt: entry.updatedAt ?? null,
      isDefault: false,
    };
  }

  async listAll() {
    return this.#serializeRead(async () => {
      const state = await this.#read();
      const result = {};
      for (const [serverId, entry] of Object.entries(state.servers)) {
        result[serverId] = this.#formatEntry(entry);
      }
      return result;
    });
  }

  async getServerState(serverId) {
    if (!serverIdPattern.test(serverId ?? '')) {
      throw new UpdateError('Invalid server identifier.', 400);
    }
    return this.#serializeRead(async () => {
      const state = await this.#read();
      return this.#formatEntry(state.servers[serverId]);
    });
  }

  async setServerPolicy(serverId, policyInput) {
    if (!serverIdPattern.test(serverId ?? '')) {
      throw new UpdateError('Invalid server identifier.', 400);
    }
    return this.#update((state) => {
      const existing = state.servers[serverId];
      const policy = validateUpdatePolicy(policyInput, existing?.policy ?? defaultUpdatePolicy);
      const nowIso = this.#now().toISOString();
      state.servers[serverId] = {
        policy,
        failedVersions: existing ? [...existing.failedVersions] : [],
        lastCheckedAt: existing?.lastCheckedAt ?? null,
        lastCheck: existing?.lastCheck ?? null,
        updatedAt: nowIso,
      };
      return this.#formatEntry(state.servers[serverId]);
    });
  }

  async recordCheckResult(serverId, checkResult) {
    if (!serverIdPattern.test(serverId ?? '')) {
      throw new UpdateError('Invalid server identifier.', 400);
    }
    if (!isPlainObject(checkResult)) {
      throw new UpdateError('Check result must be an object.', 400);
    }
    return this.#update((state) => {
      const existing = state.servers[serverId];
      const nowIso = typeof checkResult.checkedAt === 'string' && Number.isFinite(Date.parse(checkResult.checkedAt))
        ? checkResult.checkedAt
        : this.#now().toISOString();
      state.servers[serverId] = {
        policy: existing ? validateUpdatePolicy(existing.policy) : { ...defaultUpdatePolicy },
        failedVersions: existing ? [...existing.failedVersions] : [],
        lastCheckedAt: nowIso,
        lastCheck: checkResult,
        updatedAt: nowIso,
      };
      return this.#formatEntry(state.servers[serverId]);
    });
  }

  async addFailedVersion(serverId, versionOrIds) {
    if (!serverIdPattern.test(serverId ?? '')) {
      throw new UpdateError('Invalid server identifier.', 400);
    }
    const items = (Array.isArray(versionOrIds) ? versionOrIds : [versionOrIds])
      .filter((item) => validFailedVersionItem(item));
    if (items.length === 0) {
      throw new UpdateError('At least one valid failed version or image ID is required.', 400);
    }
    return this.#update((state) => {
      const existing = state.servers[serverId];
      const set = new Set(existing?.failedVersions ?? []);
      for (const item of items) {
        set.add(item);
      }
      const next = [...set].slice(-updatePolicyLimits.maxFailedVersionsPerServer);
      const nowIso = this.#now().toISOString();
      state.servers[serverId] = {
        policy: existing ? validateUpdatePolicy(existing.policy) : { ...defaultUpdatePolicy },
        failedVersions: next,
        lastCheckedAt: existing?.lastCheckedAt ?? null,
        lastCheck: existing?.lastCheck ?? null,
        updatedAt: nowIso,
      };
      return this.#formatEntry(state.servers[serverId]);
    });
  }

  async clearFailedVersion(serverId, versionOrId) {
    if (!serverIdPattern.test(serverId ?? '')) {
      throw new UpdateError('Invalid server identifier.', 400);
    }
    if (!validFailedVersionItem(versionOrId)) {
      throw new UpdateError('A valid version or image ID is required to clear.', 400);
    }
    return this.#update((state) => {
      const existing = state.servers[serverId];
      if (!existing) {
        return this.#formatEntry(null);
      }
      const filtered = existing.failedVersions.filter((item) => item !== versionOrId);
      const nowIso = this.#now().toISOString();
      state.servers[serverId] = {
        policy: validateUpdatePolicy(existing.policy),
        failedVersions: filtered,
        lastCheckedAt: existing.lastCheckedAt ?? null,
        lastCheck: existing.lastCheck ?? null,
        updatedAt: nowIso,
      };
      return this.#formatEntry(state.servers[serverId]);
    });
  }

  async migrateServerId(oldId, newId) {
    if (!serverIdPattern.test(oldId ?? '') || !serverIdPattern.test(newId ?? '')) {
      throw new UpdateError('Invalid server identifier for update policy migration.', 400);
    }
    if (oldId === newId) return { migrated: false };
    return this.#update((state) => {
      const existing = state.servers[oldId];
      if (!existing) return { migrated: false };
      const nextEntry = {
        ...existing,
        lastCheck: existing.lastCheck ? { ...existing.lastCheck, serverId: newId } : null,
        updatedAt: this.#now().toISOString(),
      };
      state.servers[newId] = nextEntry;
      delete state.servers[oldId];
      return { migrated: true };
    });
  }
}
