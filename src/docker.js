import { request } from 'node:http';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { extractContainerNetworking, isLoopbackIp, isWildcardIp } from './networking.js';
import { resolveRconTargetsFromDetails } from './rcon.js';

export function extractDockerHostInfo(info, env = process.env) {
  const isDaemonInfo = Boolean(info && typeof info === 'object' && !(typeof info.Name === 'string' && info.Name.trim().startsWith('/')));
  const rawName = isDaemonInfo && typeof info.Name === 'string' ? info.Name.trim() : '';
  const hostname = rawName && rawName.length <= 253 && !/[\u0000-\u001f\u007f\s/]/.test(rawName)
    ? rawName
    : null;
  let ip = null;
  const candidates = [isDaemonInfo ? info?.Swarm?.NodeAddr : null, env?.MANAGER_HOST_IP];
  for (const rawCandidate of candidates) {
    if (typeof rawCandidate !== 'string') continue;
    const candidate = rawCandidate.trim();
    if (!candidate) continue;
    if (isIP(candidate) !== 0 && !isWildcardIp(candidate) && !isLoopbackIp(candidate)) {
      ip = candidate;
      break;
    }
  }
  return { hostname, ip };
}

export async function readDockerHostInfo(socketPath) {
  try {
    const info = await dockerGet(socketPath, '/info');
    return extractDockerHostInfo(info);
  } catch {
    return { hostname: null, ip: null };
  }
}

const factorioImage = /^(?:(?:docker\.io|index\.docker\.io)\/)?factoriotools\/factorio(?::[^/]+|@sha256:[a-f0-9]{64})?$/i;
const imageIdPattern = /^sha256:[a-f0-9]{64}$/;

function isManagedFactorioImage(image, labels = null) {
  if (typeof image !== 'string') return false;
  if (factorioImage.test(image)) return true;
  if (imageIdPattern.test(image) && factorioImage.test(labels?.['factorio-docker-manager.managed-image'] ?? '')) {
    return true;
  }
  return false;
}

function dockerGet(socketPath, path, signal) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: 'GET', signal }, (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`Docker API returned HTTP ${response.statusCode} for ${path}`));
        response.destroy();
        return;
      }

      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          response.destroy(new Error('Docker API response exceeded 8 MiB'));
        } else {
          chunks.push(chunk);
        }
      });
      response.on('error', reject);
      response.on('aborted', () => reject(new Error(`Docker API connection interrupted for ${path}`)));
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(new Error(`Invalid Docker API response for ${path}: ${error.message}`));
        }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error(`Docker API timed out for ${path}`)), 5000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end();
  });
}

export async function discoverInventory(socketPath, { selfId } = {}) {
  const containers = await dockerGet(socketPath, '/containers/json?all=1');
  if (!Array.isArray(containers)) {
    throw new Error('Invalid Docker container list');
  }

  const identities = new Set();
  for (const container of containers) {
    if (!container || typeof container.Id !== 'string' || !/^[a-f0-9]{64}$/.test(container.Id)) {
      throw new Error('Invalid Docker container ID');
    }
    if (identities.has(container.Id)) {
      throw new Error(`Ambiguous Docker container identity: ${container.Id}`);
    }
    identities.add(container.Id);
  }

  const networkProfiles = new Map();
  const candidates = containers.filter((container) => (
    isManagedFactorioImage(container.Image, container.Labels)
    && container.Labels?.['factorio-docker-manager.role'] !== 'worldgen'
  ));
  const candidateIds = new Set(candidates.map((container) => container.Id));
  const servers = await Promise.all(candidates.map(async (container) => {
    const details = await dockerGet(socketPath, `/containers/${container.Id}/json`);
    if (!details || !details.State || !details.Config || !details.HostConfig
      || typeof details.Image !== 'string' || !Object.hasOwn(details.HostConfig, 'PortBindings')
      || !Array.isArray(details.Mounts)
      || !Array.isArray(container.Ports)) {
      throw new Error(`Invalid Docker container details for ${container.Id}`);
    }
    if (details.Id !== container.Id || details.Config.Image !== container.Image) {
      throw new Error(`Docker container identity changed during inspection: ${container.Id}`);
    }
    networkProfiles.set(container.Id, extractContainerNetworking(details, container, { isFactorio: true }));

    return {
      id: container.Id,
      name: typeof details.Name === 'string' ? details.Name.replace(/^\//, '') : container.Id,
      image: container.Image,
      imageId: details.Image,
      version: details.Config.Labels?.['factorio.version'] ?? null,
      state: details.State.Status,
      health: details.State.Health?.Status ?? null,
      exitCode: details.State.Running ? null : details.State.ExitCode,
      startedAt: details.State.StartedAt,
      finishedAt: details.State.FinishedAt,
      restartPolicy: details.HostConfig.RestartPolicy?.Name ?? null,
      restartRetries: details.HostConfig.RestartPolicy?.MaximumRetryCount ?? null,
      networkMode: details.HostConfig.NetworkMode,
      ports: container.Ports.map((port) => ({
        ip: port.IP ?? null,
        hostPort: port.PublicPort ?? null,
        containerPort: port.PrivatePort,
        protocol: port.Type,
      })),
      portBindings: details.HostConfig.PortBindings ?? {},
      mounts: details.Mounts.map((mount) => ({
        type: mount.Type,
        source: mount.Source,
        destination: mount.Destination,
        readWrite: mount.RW,
        name: mount.Name ?? null,
      })),
    };
  }));
  let info = null;
  let ownershipContext = null;
  if (selfId) {
    ownershipContext = { selfId, self: null, daemon: null, volumes: new Map() };
    try {
      info = await dockerGet(socketPath, '/info');
      ownershipContext.daemon = { osType: info?.OSType, securityOptions: info?.SecurityOptions };
    } catch {
      // An unavailable daemon description makes ownership unverifiable.
    }
    if (/^[a-f0-9]{12,64}$/.test(selfId)) {
      try {
        ownershipContext.self = await dockerGet(socketPath, `/containers/${selfId}/json`);
      } catch {
        // An unavailable self-inspection makes ownership unverifiable.
      }
    }
    const names = new Set();
    for (const container of containers) {
      for (const mount of Array.isArray(container.Mounts) ? container.Mounts : []) {
        if (mount?.Type === 'volume' && typeof mount.Name === 'string' && mount.Name) names.add(mount.Name);
      }
    }
    for (const server of servers) {
      for (const mount of server.mounts) {
        if (mount.type === 'volume' && mount.name) names.add(mount.name);
      }
    }
    await Promise.all([...names].map(async (name) => {
      try {
        ownershipContext.volumes.set(name, await dockerGet(socketPath, `/volumes/${encodeURIComponent(name)}`));
      } catch {
        ownershipContext.volumes.set(name, null);
      }
    }));
    // Best-effort inspection of non-Factorio containers so stopped containers' configured
    // HostConfig.PortBindings are also checked for host UDP/TCP port conflicts.
    await Promise.all(containers.map(async (container) => {
      if (candidateIds.has(container.Id) || container.Labels?.['factorio-docker-manager.role'] === 'worldgen') return;
      if (ownershipContext.self && container.Id === ownershipContext.self.Id) {
        networkProfiles.set(container.Id, extractContainerNetworking(ownershipContext.self, container, { isFactorio: false }));
        return;
      }
      try {
        const details = await dockerGet(socketPath, `/containers/${container.Id}/json`);
        if (details && details.Id === container.Id && details.HostConfig) {
          networkProfiles.set(container.Id, extractContainerNetworking(details, container, { isFactorio: false }));
        }
      } catch {
        // Fall back to /containers/json summary Ports/HostConfig when inspect is unavailable.
      }
    }));
  }
  const dockerHost = extractDockerHostInfo(info);
  return { servers, containers, ownershipContext, networkProfiles, dockerHost };
}

export async function discoverServers(socketPath) {
  return (await discoverInventory(socketPath)).servers;
}

export async function inspectContainerRconTargets(socketPath, id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) {
    throw new TypeError('Invalid container ID for RCON target inspection');
  }
  const details = await dockerGet(socketPath, `/containers/${id}/json`);
  if (!details || details.Id !== id || !isManagedFactorioImage(details.Config?.Image ?? '', details.Config?.Labels)) {
    throw new Error('Container is missing or is not a Factorio candidate.');
  }
  return {
    running: Boolean(details.State?.Running),
    state: details.State?.Status ?? 'unknown',
    targets: resolveRconTargetsFromDetails(details),
  };
}

/**
 * Read a single small regular file from `/opt/factorio/data/...` inside a container
 * via Docker's `/containers/:id/archive` endpoint without `docker exec`.
 */
export async function readContainerFileFromArchive(socketPath, containerId, filePath, { maxBytes = 512 * 1024 } = {}) {
  if (typeof containerId !== 'string' || !/^[a-f0-9]{64}$/.test(containerId)) {
    throw new TypeError('Invalid container ID for archive read');
  }
  if (typeof filePath !== 'string' || !filePath.startsWith('/opt/factorio/data/')
    || filePath.includes('..') || filePath.includes('\0') || filePath.includes('\\')) {
    throw new Error('Invalid container config path for archive read');
  }
  const path = `/containers/${containerId}/archive?path=${encodeURIComponent(filePath)}`;
  const archive = await new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: 'GET' }, (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`Docker API returned HTTP ${response.statusCode} for ${path}`));
        response.destroy();
        return;
      }
      const chunks = [];
      let total = 0;
      const limit = maxBytes + 64 * 1024;
      response.on('data', (chunk) => {
        total += chunk.length;
        if (total > limit) {
          response.destroy(new Error(`Container archive response exceeded ${limit} bytes`));
        } else {
          chunks.push(chunk);
        }
      });
      response.on('error', reject);
      response.on('aborted', () => reject(new Error(`Docker archive transfer interrupted for ${path}`)));
      response.on('end', () => resolve(Buffer.concat(chunks)));
    });
    const timer = setTimeout(() => req.destroy(new Error(`Docker archive read timed out for ${filePath}`)), 5000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end();
  });

  if (archive.length < 512) {
    throw new Error(`Truncated tar archive returned for ${filePath}`);
  }
  const typeflag = archive[156];
  if (typeflag !== 0 && typeflag !== 0x30) {
    throw new Error(`Container path ${filePath} is not a regular file in archive`);
  }
  const sizeField = archive.subarray(124, 136).toString('ascii').replace(/[\0\s]+$/g, '').trim();
  if (!/^[0-7]+$/.test(sizeField)) {
    throw new Error(`Invalid tar header size for ${filePath}`);
  }
  const fileSize = Number.parseInt(sizeField, 8);
  if (!Number.isSafeInteger(fileSize) || fileSize < 0 || fileSize > maxBytes) {
    throw new Error(`Container archive file ${filePath} exceeds ${maxBytes}-byte limit`);
  }
  if (512 + fileSize > archive.length) {
    throw new Error(`Truncated tar payload for ${filePath}`);
  }
  return archive.subarray(512, 512 + fileSize).toString('utf8');
}

const saveEnvironmentKeys = new Set([
  'PATH', 'PORT', 'RCON_PORT', 'SAVES', 'PRESET', 'CONFIG', 'MODS', 'SCENARIOS', 'SCRIPTOUTPUT',
  'PUID', 'PGID', 'DLC_SPACE_AGE', 'VERSION', 'SHA256', 'LOAD_LATEST_SAVE', 'GENERATE_NEW_SAVE',
  'SAVE_NAME', 'BIND', 'CONSOLE_LOG_LOCATION', 'UPDATE_MODS_ON_START', 'UPDATE_IGNORE', 'USERNAME',
  'TOKEN', 'SERVER_SETTINGS_FILE', 'SERVER_ID_FILE', 'SERVER_ADMINLIST_FILE', 'SERVER_BANLIST_FILE',
  'SERVER_WHITELIST_FILE',
]);
const saveFixedEnvironment = {
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  SAVES: '/factorio/saves',
  CONFIG: '/factorio/config',
  MODS: '/factorio/mods',
  SCENARIOS: '/factorio/scenarios',
  SCRIPTOUTPUT: '/factorio/script-output',
};

// Configuration values stay in memory and never enter registration snapshots or API responses.
const configFileKeys = ['SERVER_SETTINGS_FILE', 'SERVER_ID_FILE', 'SERVER_ADMINLIST_FILE', 'SERVER_BANLIST_FILE', 'SERVER_WHITELIST_FILE'];

// With requireDefaultConfigFiles, an active settings/admin/ban/whitelist/id file must be a canonical
// path directly inside /factorio/config, so a backup of that directory covers it.
export async function inspectUpstreamRestoreProfile(socketPath, server, { requireDefaultConfigFiles = false } = {}) {
  const details = await dockerGet(socketPath, `/containers/${server.id}/json`);
  const config = details?.Config;
  if (details?.Id !== server.id || details.Image !== server.imageId || config?.Image !== server.image
    || !Array.isArray(config.Env) || !config.Env.every((item) => typeof item === 'string' && /^[^=\0]+=[^\0]*$/.test(item))
    || !Array.isArray(config.Entrypoint) || config.Entrypoint.length !== 1
    || config.Entrypoint[0] !== '/docker-entrypoint.sh'
    || !(config.Cmd === null || (Array.isArray(config.Cmd) && config.Cmd.length === 0))) {
    return null;
  }
  const values = new Map();
  for (const item of config.Env) {
    const split = item.indexOf('=');
    const key = item.slice(0, split);
    if (!saveEnvironmentKeys.has(key) || values.has(key)) return null;
    values.set(key, item.slice(split + 1));
  }
  for (const [key, value] of Object.entries(saveFixedEnvironment)) {
    if (values.get(key) !== value) return null;
  }
  for (const key of ['LOAD_LATEST_SAVE', 'GENERATE_NEW_SAVE', 'UPDATE_MODS_ON_START']) {
    const value = values.get(key);
    if (value !== undefined && !['', 'true', 'false'].includes(value)) return null;
  }
  if (values.get('UPDATE_MODS_ON_START') === 'true') return null;
  if (requireDefaultConfigFiles) {
    for (const key of configFileKeys) {
      const value = values.get(key);
      if (value === undefined || value === '') continue;
      const file = value.startsWith('/factorio/config/') ? value.slice('/factorio/config/'.length) : null;
      if (!file || file === '.' || file === '..' || /[\\/\0]/.test(file)) return null;
    }
  }
  const name = values.get('SAVE_NAME');
  if (name && (name === '.' || name === '..' || name.includes('/') || name.includes('\\'))) return null;
  const loadLatest = values.get('LOAD_LATEST_SAVE') !== 'false';
  const generateNew = values.get('GENERATE_NEW_SAVE') === 'true';
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ values: [...values].sort(([a], [b]) => a.localeCompare(b)),
      entrypoint: config.Entrypoint, command: config.Cmd }))
    .digest('hex');
  const serverSettingsFile = values.get('SERVER_SETTINGS_FILE') || '/factorio/config/server-settings.json';
  return {
    fingerprint,
    serverSettingsFile,
    loadingMode: {
      selection: loadLatest ? 'latest-save' : 'fixed-save-name',
      loadLatestSave: loadLatest,
      saveName: name || null,
      generateNewSave: generateNew,
      semantics: 'Observed from the inspected upstream container environment; the manager does not change it.',
    },
  };
}

export async function inspectSaveFolderConfiguration(socketPath, server, options = {}) {
  return (await inspectUpstreamRestoreProfile(socketPath, server, options))?.fingerprint ?? null;
}

const logWireLimit = 4 * 1024 * 1024;
const logOutputLimit = 256 * 1024;
const logPath = (id) => `/containers/${id}/logs?stdout=1&stderr=1&timestamps=1&tail=200&follow=0`;

export async function readContainerLogs(socketPath, id, signal) {
  let details;
  try {
    details = await dockerGet(socketPath, `/containers/${id}/json`, signal);
  } catch (error) {
    const status = /^Docker API returned HTTP (\d+) for /.exec(error.message);
    if (status) throw new Error(`Docker container inspection unavailable (HTTP ${status[1]}).`);
    throw error;
  }
  if (!details || details.Id !== id || !isManagedFactorioImage(details.Config?.Image ?? '', details.Config?.Labels)
    || typeof details.Config?.Tty !== 'boolean') {
    throw new Error('Container is missing, is not a Factorio candidate, or has invalid Docker details.');
  }
  if (signal.aborted) throw new Error('Log request disconnected.');

  const raw = await new Promise((resolve, reject) => {
    const req = request({ socketPath, path: logPath(id), method: 'GET', signal }, (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`Docker logs unavailable (HTTP ${response.statusCode}).`));
        response.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > logWireLimit) {
          reject(new Error('Docker logs exceeded the 4 MiB response limit.'));
          response.destroy();
        } else {
          chunks.push(chunk);
        }
      });
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('Docker logs connection interrupted.')));
      response.on('end', () => resolve(Buffer.concat(chunks, size)));
    });
    const timer = setTimeout(() => req.destroy(new Error('Docker logs request timed out.')), 5000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end();
  });

  let outputLength = raw.length;
  if (!details.Config.Tty) {
    let offset = 0;
    outputLength = 0;
    while (offset < raw.length) {
      if (raw.length - offset < 8 || ![1, 2].includes(raw[offset])
        || raw[offset + 1] !== 0 || raw[offset + 2] !== 0 || raw[offset + 3] !== 0) {
        throw new Error('Invalid or interrupted Docker log stream.');
      }
      const size = raw.readUInt32BE(offset + 4);
      offset += 8;
      if (size > raw.length - offset) throw new Error('Invalid or interrupted Docker log stream.');
      raw.copy(raw, outputLength, offset, offset + size);
      outputLength += size;
      offset += size;
    }
  }
  const truncated = outputLength > logOutputLimit;
  return {
    text: raw.subarray(Math.max(0, outputLength - logOutputLimit), outputLength).toString('utf8'),
    truncated,
  };
}

// Docker's own restart endpoint is deliberately absent: it hides force-kills and starts regardless.
const lifecycleActions = new Set(['start', 'stop']);

export class DockerControlError extends Error {
  constructor(message, { status = null, definitive = false } = {}) {
    super(message);
    this.name = 'DockerControlError';
    this.status = status;
    this.definitive = definitive;
  }
}

// The only mutating Docker requests for managed server containers; the path is fixed to
// start or stop of one validated container ID.
export function controlContainer(socketPath, id, action, { graceSeconds, timeoutMs }) {
  if (!lifecycleActions.has(action) || !/^[a-f0-9]{64}$/.test(id)) {
    return Promise.reject(new TypeError('Unsupported container operation'));
  }
  const query = action === 'stop' ? `?t=${Number(graceSeconds)}` : '';
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: `/containers/${id}/${action}${query}`, method: 'POST' }, (response) => {
      response.resume();
      response.on('aborted', () => reject(new DockerControlError('Docker connection was interrupted.')));
      response.on('end', () => {
        const status = response.statusCode;
        if (status === 204) resolve({ changed: true });
        else if (status === 304) resolve({ changed: false });
        else {
          reject(new DockerControlError(`Docker rejected the ${action} request (HTTP ${status}).`,
            { status, definitive: status >= 400 && status < 500 }));
        }
      });
    });
    const timer = setTimeout(() => req.destroy(new DockerControlError(`Docker did not answer the ${action} request within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', (error) => reject(error instanceof DockerControlError ? error
      : new DockerControlError('Docker connection failed.')));
    req.end();
  });
}

function dockerRequest(socketPath, { method, path, body = null, timeoutMs = 15000, maxBytes = 1024 * 1024 }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {};
    const req = request({ socketPath, path, method, headers }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          response.destroy(new DockerControlError(`Docker API response exceeded ${maxBytes} bytes.`));
        } else {
          chunks.push(chunk);
        }
      });
      response.on('error', (error) => reject(error instanceof DockerControlError ? error
        : new DockerControlError('Docker connection failed.')));
      response.on('aborted', () => reject(new DockerControlError('Docker connection was interrupted.')));
      response.on('end', () => resolve({ status: response.statusCode, buffer: Buffer.concat(chunks, size) }));
    });
    const timer = setTimeout(() => req.destroy(new DockerControlError(`Docker request timed out after ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', (error) => reject(error instanceof DockerControlError ? error
      : new DockerControlError('Docker connection failed.')));
    if (payload) req.write(payload);
    req.end();
  });
}

function demuxDockerLogs(raw) {
  let offset = 0;
  const parts = [];
  while (offset < raw.length) {
    if (raw.length - offset < 8 || ![1, 2].includes(raw[offset])
      || raw[offset + 1] !== 0 || raw[offset + 2] !== 0 || raw[offset + 3] !== 0) {
      return raw.toString('utf8');
    }
    const size = raw.readUInt32BE(offset + 4);
    offset += 8;
    if (size > raw.length - offset) return raw.toString('utf8');
    parts.push(raw.subarray(offset, offset + size));
    offset += size;
  }
  return Buffer.concat(parts).toString('utf8');
}

// Narrowly scoped Docker helpers for disposable, network-isolated world-generation containers.
export async function createWorldGenContainer(socketPath, {
  imageId, hostFactorioDir, args, user, serverId, operationId,
  memoryBytes, nanoCpus, pidsLimit, timeoutMs = 15000,
}) {
  if (typeof imageId !== 'string' || !imageId || /[\0\r\n]/.test(imageId)) {
    throw new TypeError('Invalid Factorio image ID for world generation');
  }
  if (typeof hostFactorioDir !== 'string' || !hostFactorioDir.startsWith('/')
    || !hostFactorioDir.includes('/.manager/worldgen/') || hostFactorioDir.includes('..') || hostFactorioDir.includes('\0')) {
    throw new TypeError('Invalid staging mount path for world generation');
  }
  if (typeof user !== 'string' || !/^[1-9]\d*:\d+$/.test(user)) {
    throw new TypeError('World generation container must run as a non-root numeric UID:GID');
  }
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string' && !arg.includes('\0'))) {
    throw new TypeError('Invalid arguments for world generation');
  }
  if (!/^[a-f0-9]{64}$/.test(serverId) || !/^[a-f0-9-]{36}$/.test(operationId)) {
    throw new TypeError('Invalid identifiers for world generation');
  }
  const spec = {
    Image: imageId,
    User: user,
    Entrypoint: [
      '/bin/sh', '-ec',
      'if [ -x /bin/box64 ]; then exec /bin/box64 /opt/factorio/bin/x64/factorio "$@"; else exec /opt/factorio/bin/x64/factorio "$@"; fi',
    ],
    Cmd: ['--', ...args],
    Env: ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'],
    Labels: {
      'factorio-docker-manager.role': 'worldgen',
      'factorio-docker-manager.server-id': serverId,
      'factorio-docker-manager.operation-id': operationId,
    },
    HostConfig: {
      Binds: [`${hostFactorioDir}:/factorio:rw`],
      NetworkMode: 'none',
      RestartPolicy: { Name: 'no' },
      Privileged: false,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=64m' },
      Memory: memoryBytes,
      NanoCpus: nanoCpus,
      PidsLimit: pidsLimit,
    },
  };
  const { status, buffer } = await dockerRequest(socketPath, {
    method: 'POST', path: '/containers/create', body: spec, timeoutMs,
  });
  if (status !== 201) {
    throw new DockerControlError(`Docker rejected disposable world-generation container creation (HTTP ${status}).`,
      { status, definitive: status >= 400 && status < 500 });
  }
  let created;
  try { created = JSON.parse(buffer.toString('utf8')); } catch { created = null; }
  if (!created || typeof created.Id !== 'string' || !/^[a-f0-9]{64}$/.test(created.Id)) {
    throw new DockerControlError('Docker returned an invalid container ID for world generation.');
  }
  return { id: created.Id };
}

export async function startWorldGenContainer(socketPath, id, { timeoutMs = 15000 } = {}) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new TypeError('Invalid world-generation container ID');
  const { status } = await dockerRequest(socketPath, {
    method: 'POST', path: `/containers/${id}/start`, timeoutMs,
  });
  if (status !== 204) {
    throw new DockerControlError(`Docker rejected starting the world-generation container (HTTP ${status}).`,
      { status, definitive: status >= 400 && status < 500 });
  }
}

export async function waitWorldGenContainer(socketPath, id, { timeoutMs = 120000 } = {}) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new TypeError('Invalid world-generation container ID');
  const { status, buffer } = await dockerRequest(socketPath, {
    method: 'POST', path: `/containers/${id}/wait`, timeoutMs,
  });
  if (status !== 200) {
    throw new DockerControlError(`Docker wait for world-generation container failed (HTTP ${status}).`,
      { status, definitive: status >= 400 && status < 500 });
  }
  let result;
  try { result = JSON.parse(buffer.toString('utf8')); } catch { result = null; }
  if (!result || !Number.isInteger(result.StatusCode)) {
    throw new DockerControlError('Docker returned an invalid wait response for world generation.');
  }
  return { statusCode: result.StatusCode, error: result.Error?.Message ?? null };
}

export async function readWorldGenLogs(socketPath, id, { timeoutMs = 5000 } = {}) {
  if (!/^[a-f0-9]{64}$/.test(id)) return '';
  try {
    const { status, buffer } = await dockerRequest(socketPath, {
      method: 'GET', path: `/containers/${id}/logs?stdout=1&stderr=1&tail=60`, timeoutMs, maxBytes: 128 * 1024,
    });
    if (status !== 200) return '';
    const text = demuxDockerLogs(buffer);
    return text.length > 4096 ? text.slice(-4096) : text;
  } catch {
    return '';
  }
}

export async function removeWorldGenContainer(socketPath, id, { timeoutMs = 15000 } = {}) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new TypeError('Invalid world-generation container ID');
  const { status } = await dockerRequest(socketPath, {
    method: 'DELETE', path: `/containers/${id}?force=1&v=1`, timeoutMs,
  });
  if (status !== 204 && status !== 404) {
    throw new DockerControlError(`Docker failed to remove disposable world-generation container (HTTP ${status}).`,
      { status, definitive: false });
  }
}

const managedCreateEnvKeys = new Set(['PUID', 'PGID', 'LOAD_LATEST_SAVE', 'SAVE_NAME', 'GENERATE_NEW_SAVE', 'PORT', 'RCON_PORT']);

function parseDockerErrorMessage(buffer) {
  try {
    const parsed = JSON.parse(buffer.toString('utf8'));
    if (typeof parsed?.message === 'string' && parsed.message) return parsed.message;
  } catch { /* ignore non-JSON error body */ }
  return '';
}

export function pullFactorioImage(socketPath, image, { timeoutMs = 300000 } = {}) {
  if (typeof image !== 'string' || !factorioImage.test(image) || /[\0\r\n]/.test(image)) {
    throw new TypeError('Invalid Factorio image reference');
  }
  const maxLineBytes = 64 * 1024;
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath,
      path: `/images/create?fromImage=${encodeURIComponent(image)}`,
      method: 'POST',
    }, (response) => {
      const status = response.statusCode ?? 0;
      let lineBuf = '';
      let streamError = '';
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const processLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line) return;
        let parsed = null;
        try { parsed = JSON.parse(line); } catch { /* ignore non-JSON status line */ }
        if (parsed && typeof parsed === 'object') {
          const errMsg = parsed.errorDetail?.message || parsed.error;
          if (typeof errMsg === 'string' && errMsg) {
            streamError = errMsg;
          } else if (typeof parsed.message === 'string' && parsed.message && status !== 200) {
            streamError = parsed.message;
          }
        }
      };

      response.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8');
        let newlineIdx;
        while ((newlineIdx = lineBuf.indexOf('\n')) !== -1) {
          const line = lineBuf.slice(0, newlineIdx);
          lineBuf = lineBuf.slice(newlineIdx + 1);
          if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
            response.destroy(new DockerControlError(`Docker image pull response line exceeded ${maxLineBytes} bytes.`));
            return;
          }
          processLine(line);
        }
        if (Buffer.byteLength(lineBuf, 'utf8') > maxLineBytes) {
          response.destroy(new DockerControlError(`Docker image pull response line exceeded ${maxLineBytes} bytes.`));
        }
      });
      response.on('error', (error) => fail(error instanceof DockerControlError ? error
        : new DockerControlError('Docker connection failed while pulling Factorio image.')));
      response.on('aborted', () => fail(new DockerControlError('Docker image pull connection was interrupted.')));
      response.on('end', () => {
        if (settled) return;
        if (lineBuf) processLine(lineBuf);
        if (status !== 200 || streamError) {
          const detail = streamError ? ` (${streamError.slice(0, 200)})` : '';
          fail(new DockerControlError(`Docker failed to pull Factorio image (HTTP ${status})${detail}.`,
            { status, definitive: status >= 400 && status < 500 }));
          return;
        }
        settled = true;
        resolve();
      });
    });
    const timer = setTimeout(() => {
      req.destroy(new DockerControlError(`Docker image pull timed out after ${Math.round(timeoutMs / 1000)} s.`));
    }, timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', (error) => reject(error instanceof DockerControlError ? error
      : new DockerControlError('Docker connection failed while pulling Factorio image.')));
    req.end();
  });
}

// Narrowly scoped Docker helper to create a new stopped Factorio server container.
export async function createManagedFactorioContainer(socketPath, {
  containerName,
  image,
  hostFactorioDir,
  user,
  env = [],
  exposedPorts = {},
  portBindings = {},
  labels = {},
  networkMode = 'bridge',
  timeoutMs = 15000,
  pullMissing = true,
  pullTimeoutMs = 300000,
}) {
  if (typeof containerName !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(containerName)) {
    throw new TypeError('Invalid container name for managed Factorio server');
  }
  if (typeof image !== 'string' || !factorioImage.test(image) || /[\0\r\n]/.test(image)) {
    throw new TypeError('Invalid Factorio image reference');
  }
  if (typeof hostFactorioDir !== 'string' || !hostFactorioDir.startsWith('/') || hostFactorioDir === '/'
    || hostFactorioDir.includes('..') || /[\0\r\n]/.test(hostFactorioDir)) {
    throw new TypeError('Invalid host data directory for managed Factorio server');
  }
  if (typeof user !== 'string' || !/^[1-9]\d*:\d+$/.test(user)) {
    throw new TypeError('Managed Factorio server must run as a non-root numeric UID:GID');
  }
  if (!Array.isArray(env) || !env.every((item) => {
    if (typeof item !== 'string' || /[\0\r\n]/.test(item)) return false;
    const eq = item.indexOf('=');
    return eq > 0 && managedCreateEnvKeys.has(item.slice(0, eq));
  })) {
    throw new TypeError('Invalid or disallowed environment variable for managed Factorio server');
  }
  if (typeof networkMode !== 'string' || !networkMode || /[\0\r\n]/.test(networkMode)) {
    throw new TypeError('Invalid network mode for managed Factorio server');
  }
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)
    || !Object.entries(labels).every(([k, v]) => typeof k === 'string' && typeof v === 'string' && !/[\0\r\n]/.test(k) && !/[\0\r\n]/.test(v))) {
    throw new TypeError('Invalid labels for managed Factorio server');
  }

  const [puid, pgid] = user.split(':');
  const resolvedEnv = [...env];
  if (!resolvedEnv.some((item) => item.startsWith('PUID='))) resolvedEnv.push(`PUID=${puid}`);
  if (!resolvedEnv.some((item) => item.startsWith('PGID='))) resolvedEnv.push(`PGID=${pgid}`);

  const hostConfig = {
    Binds: [`${hostFactorioDir}:/factorio:rw`],
    NetworkMode: networkMode,
    RestartPolicy: { Name: 'no' },
  };
  if (networkMode !== 'host') {
    hostConfig.PortBindings = portBindings;
  }

  // Upstream factoriotools/factorio must start as root so /docker-entrypoint.sh
  // can update /opt/factorio/config/config.ini and step down to PUID:PGID.
  const body = {
    Image: image,
    Env: resolvedEnv,
    Labels: labels,
    HostConfig: hostConfig,
  };
  if (networkMode !== 'host' && exposedPorts && Object.keys(exposedPorts).length > 0) {
    body.ExposedPorts = exposedPorts;
  }
  if (!['bridge', 'host', 'none'].includes(networkMode)) {
    body.NetworkingConfig = { EndpointsConfig: { [networkMode]: {} } };
  }

  const createOnce = () => dockerRequest(socketPath, {
    method: 'POST',
    path: `/containers/create?name=${encodeURIComponent(containerName)}`,
    body,
    timeoutMs,
  });

  let imagePulled = false;
  let { status, buffer } = await createOnce();
  if (status === 404 && pullMissing && /no such image/i.test(parseDockerErrorMessage(buffer))) {
    await pullFactorioImage(socketPath, image, { timeoutMs: pullTimeoutMs });
    imagePulled = true;
    ({ status, buffer } = await createOnce());
  }
  if (status !== 201) {
    const errorMessage = parseDockerErrorMessage(buffer);
    const detail = errorMessage ? ` (${errorMessage.slice(0, 200)})` : '';
    throw new DockerControlError(`Docker rejected Factorio container creation (HTTP ${status})${detail}.`,
      { status, definitive: status >= 400 && status < 500 });
  }
  let created;
  try { created = JSON.parse(buffer.toString('utf8')); } catch { created = null; }
  if (!created || typeof created.Id !== 'string' || !/^[a-f0-9]{64}$/.test(created.Id)) {
    throw new DockerControlError('Docker returned an invalid container ID.');
  }
  return { id: created.Id, imagePulled };
}

export async function removeStoppedFactorioContainer(socketPath, id, { timeoutMs = 15000 } = {}) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) {
    throw new TypeError('Invalid container ID for removal');
  }
  // Never pass force=1 or v=1: Docker itself refuses running containers and preserves volumes.
  const { status, buffer } = await dockerRequest(socketPath, {
    method: 'DELETE',
    path: `/containers/${id}`,
    timeoutMs,
  });
  if (status !== 204 && status !== 404) {
    const detail = parseDockerErrorMessage(buffer);
    throw new DockerControlError(
      `Docker refused container removal (HTTP ${status})${detail ? ` (${detail.slice(0, 200)})` : ''}.`,
      { status, definitive: status >= 400 && status < 500 },
    );
  }
}

export async function inspectImage(socketPath, imageRef, { timeoutMs = 10000 } = {}) {
  if (typeof imageRef !== 'string' || (!factorioImage.test(imageRef) && !imageIdPattern.test(imageRef)) || /[\0\r\n]/.test(imageRef)) {
    throw new TypeError('Invalid Factorio image reference or ID');
  }
  const { status, buffer } = await dockerRequest(socketPath, {
    method: 'GET',
    path: `/images/${encodeURIComponent(imageRef)}/json`,
    timeoutMs,
    maxBytes: 2 * 1024 * 1024,
  });
  if (status !== 200) {
    const detail = parseDockerErrorMessage(buffer);
    throw new DockerControlError(
      `Docker image inspection failed for "${imageRef}" (HTTP ${status})${detail ? ` (${detail.slice(0, 200)})` : ''}.`,
      { status, definitive: status >= 400 && status < 500 },
    );
  }
  let parsed;
  try { parsed = JSON.parse(buffer.toString('utf8')); } catch { parsed = null; }
  if (!parsed || typeof parsed.Id !== 'string' || !parsed.Id) {
    throw new DockerControlError('Docker returned invalid image inspection details.');
  }
  return {
    id: parsed.Id,
    labels: parsed.Config?.Labels && typeof parsed.Config.Labels === 'object' ? { ...parsed.Config.Labels } : {},
    repoTags: Array.isArray(parsed.RepoTags) ? [...parsed.RepoTags] : [],
  };
}

export async function inspectContainerFull(socketPath, id, { timeoutMs = 10000 } = {}) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) {
    throw new TypeError('Invalid container ID for inspection');
  }
  const { status, buffer } = await dockerRequest(socketPath, {
    method: 'GET',
    path: `/containers/${id}/json`,
    timeoutMs,
    maxBytes: 2 * 1024 * 1024,
  });
  if (status !== 200) {
    const detail = parseDockerErrorMessage(buffer);
    throw new DockerControlError(
      `Docker container inspection failed (HTTP ${status})${detail ? ` (${detail.slice(0, 200)})` : ''}.`,
      { status, definitive: status >= 400 && status < 500 },
    );
  }
  let details;
  try { details = JSON.parse(buffer.toString('utf8')); } catch { details = null; }
  if (!details || details.Id !== id || !details.Config || !details.HostConfig
    || !isManagedFactorioImage(details.Config.Image ?? '', details.Config.Labels)) {
    throw new DockerControlError('Container is missing, is not a Factorio candidate, or has invalid Docker details.');
  }
  return details;
}

const preservedHostConfigKeys = [
  'Binds',
  'PortBindings',
  'NetworkMode',
  'RestartPolicy',
  'ExtraHosts',
  'Dns',
  'CapDrop',
  'SecurityOpt',
  'ReadonlyRootfs',
  'Tmpfs',
  'Memory',
  'NanoCpus',
  'PidsLimit',
  'LogConfig',
];

export async function recreateManagedContainer(socketPath, oldContainerSpec, {
  name,
  newImage,
  managedImageLabel = null,
  timeoutMs = 15000,
} = {}) {
  const oldId = oldContainerSpec?.Id;
  if (typeof oldId !== 'string' || !/^[a-f0-9]{64}$/.test(oldId)) {
    throw new TypeError('Invalid original container specification for recreation');
  }
  const resolvedName = typeof name === 'string' && name
    ? name.replace(/^\//, '')
    : (typeof oldContainerSpec?.Name === 'string' ? oldContainerSpec.Name.replace(/^\//, '') : '');
  if (!/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(resolvedName)) {
    throw new TypeError('Invalid container name for recreation');
  }
  if (typeof newImage !== 'string' || (!factorioImage.test(newImage) && !imageIdPattern.test(newImage)) || /[\0\r\n]/.test(newImage)) {
    throw new TypeError('Invalid target Factorio image for container recreation');
  }

  const oldConfig = oldContainerSpec.Config ?? {};
  const oldHostConfig = oldContainerSpec.HostConfig ?? {};
  const labels = oldConfig.Labels && typeof oldConfig.Labels === 'object' && !Array.isArray(oldConfig.Labels)
    ? { ...oldConfig.Labels }
    : {};
  delete labels['factorio.version'];
  if (imageIdPattern.test(newImage)) {
    const fallbackRef = factorioImage.test(managedImageLabel ?? '')
      ? managedImageLabel
      : (factorioImage.test(oldConfig.Image ?? '') ? oldConfig.Image : 'factoriotools/factorio:stable');
    labels['factorio-docker-manager.managed-image'] = fallbackRef;
  } else {
    delete labels['factorio-docker-manager.managed-image'];
  }

  const hostConfig = {};
  for (const key of preservedHostConfigKeys) {
    if (oldHostConfig[key] !== undefined && oldHostConfig[key] !== null) {
      hostConfig[key] = structuredClone(oldHostConfig[key]);
    }
  }
  if (Array.isArray(oldHostConfig.Mounts) && oldHostConfig.Mounts.length > 0) {
    hostConfig.Mounts = structuredClone(oldHostConfig.Mounts);
  } else if ((!Array.isArray(hostConfig.Binds) || hostConfig.Binds.length === 0) && Array.isArray(oldContainerSpec.Mounts)) {
    const derivedBinds = oldContainerSpec.Mounts
      .filter((m) => m && m.Destination && (m.Type === 'bind' ? m.Source : (m.Type === 'volume' && m.Name)))
      .map((m) => `${m.Type === 'volume' ? m.Name : m.Source}:${m.Destination}:${m.RW === false ? 'ro' : 'rw'}`);
    if (derivedBinds.length > 0) {
      hostConfig.Binds = derivedBinds;
    }
  }

  const body = {
    Image: newImage,
    Labels: labels,
    HostConfig: hostConfig,
  };
  if (Array.isArray(oldConfig.Env)) body.Env = [...oldConfig.Env];
  if (Array.isArray(oldConfig.Entrypoint)) body.Entrypoint = [...oldConfig.Entrypoint];
  if (Array.isArray(oldConfig.Cmd)) body.Cmd = [...oldConfig.Cmd];
  if (typeof oldConfig.User === 'string' && oldConfig.User.length > 0) body.User = oldConfig.User;
  if (oldConfig.ExposedPorts && typeof oldConfig.ExposedPorts === 'object' && !Array.isArray(oldConfig.ExposedPorts)) {
    body.ExposedPorts = structuredClone(oldConfig.ExposedPorts);
  }

  const oldNetworks = oldContainerSpec.NetworkSettings?.Networks;
  const customNetworks = [];
  if (oldNetworks && typeof oldNetworks === 'object' && !Array.isArray(oldNetworks)) {
    const shortOldId = oldId.slice(0, 12);
    for (const [netName, netConfig] of Object.entries(oldNetworks)) {
      if (['bridge', 'host', 'none', 'default'].includes(netName)) continue;
      if (!netConfig || typeof netConfig !== 'object') continue;
      const endpoint = {};
      if (Array.isArray(netConfig.Aliases)) {
        const aliases = netConfig.Aliases.filter((alias) => typeof alias === 'string' && alias !== shortOldId && alias !== oldId);
        if (aliases.length > 0) endpoint.Aliases = aliases;
      }
      customNetworks.push([netName, endpoint]);
    }
  }
  const primaryCustomNet = customNetworks.find(([netName]) => netName === hostConfig.NetworkMode) ?? customNetworks[0] ?? null;
  if (primaryCustomNet) {
    body.NetworkingConfig = {
      EndpointsConfig: {
        [primaryCustomNet[0]]: primaryCustomNet[1],
      },
    };
  }

  // Remove the old stopped container WITHOUT v=1 or force=1 so volumes/binds stay untouched.
  const delRes = await dockerRequest(socketPath, {
    method: 'DELETE',
    path: `/containers/${oldId}`,
    timeoutMs,
  });
  if (delRes.status !== 204 && delRes.status !== 404) {
    const detail = parseDockerErrorMessage(delRes.buffer);
    throw new DockerControlError(
      `Docker refused to remove the stopped container during recreation (HTTP ${delRes.status})${detail ? ` (${detail.slice(0, 200)})` : ''}.`,
      { status: delRes.status, definitive: delRes.status >= 400 && delRes.status < 500 },
    );
  }

  const createRes = await dockerRequest(socketPath, {
    method: 'POST',
    path: `/containers/create?name=${encodeURIComponent(resolvedName)}`,
    body,
    timeoutMs,
  });
  if (createRes.status !== 201) {
    const detail = parseDockerErrorMessage(createRes.buffer);
    throw new DockerControlError(
      `Docker failed to create the replacement container (HTTP ${createRes.status})${detail ? ` (${detail.slice(0, 200)})` : ''}.`,
      { status: createRes.status, definitive: createRes.status >= 400 && createRes.status < 500 },
    );
  }
  let created;
  try { created = JSON.parse(createRes.buffer.toString('utf8')); } catch { created = null; }
  if (!created || typeof created.Id !== 'string' || !/^[a-f0-9]{64}$/.test(created.Id)) {
    throw new DockerControlError('Docker returned an invalid container ID after recreation.');
  }

  for (const [netName, endpoint] of customNetworks) {
    if (primaryCustomNet && netName === primaryCustomNet[0]) continue;
    const connectRes = await dockerRequest(socketPath, {
      method: 'POST',
      path: `/networks/${encodeURIComponent(netName)}/connect`,
      body: { Container: created.Id, EndpointConfig: endpoint },
      timeoutMs,
    });
    if (connectRes.status !== 200 && connectRes.status !== 204) {
      const detail = parseDockerErrorMessage(connectRes.buffer);
      throw new DockerControlError(
        `Docker failed to reattach network "${netName}" to recreated container (HTTP ${connectRes.status})${detail ? ` (${detail.slice(0, 200)})` : ''}.`,
        { status: connectRes.status, definitive: false },
      );
    }
  }

  return { id: created.Id };
}
