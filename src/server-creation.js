import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { detectPortConflicts, extractContainerNetworking } from './networking.js';
import {
  describeContainer,
  describeMount,
  dockerMount,
  isPreviousManagerContainer,
  overlaps,
} from './safety.js';

const FACTORIO_IMAGE_RE = /^(?:(?:docker\.io|index\.docker\.io)\/)?factoriotools\/factorio(?::[^/\s]+|@sha256:[a-f0-9]{64})?$/i;
const SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const CONTAINER_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
const SAVE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NETWORK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const STORE_VERSION = 1;

export const defaultServerDefaults = Object.freeze({
  image: 'factoriotools/factorio:stable',
  saveMode: 'fixed',
  saveName: 'world',
  generateNewSave: false,
  rconEnabled: false,
  networkMode: 'bridge',
  autoAdopt: true,
  updatedAt: null,
});

export class ServerCreationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ServerCreationError';
    this.statusCode = statusCode;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertNoControlChars(value, label) {
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new ServerCreationError(`${label} must not contain control characters.`, 400);
  }
}

function parsePort(value, label, fallback = null) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== null) return fallback;
    throw new ServerCreationError(`${label} is required.`, 400);
  }
  const num = typeof value === 'number' ? value : (/^\d+$/.test(String(value).trim()) ? Number(String(value).trim()) : NaN);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new ServerCreationError(`${label} must be an integer between 1 and 65535.`, 400);
  }
  return num;
}

export function validateServerDefaults(body) {
  if (!isPlainObject(body)) {
    throw new ServerCreationError('Server template defaults must be a JSON object.', 400);
  }
  const image = body.image === undefined || body.image === ''
    ? defaultServerDefaults.image
    : String(body.image).trim();
  if (!FACTORIO_IMAGE_RE.test(image) || image.length > 160) {
    throw new ServerCreationError('Default image must be an official factoriotools/factorio image reference.', 400);
  }
  const saveMode = body.saveMode === undefined || body.saveMode === '' ? 'fixed' : String(body.saveMode);
  if (!['fixed', 'latest'].includes(saveMode)) {
    throw new ServerCreationError('saveMode must be "fixed" or "latest".', 400);
  }
  let saveName = body.saveName === undefined || body.saveName === '' ? 'world' : String(body.saveName).trim();
  saveName = saveName.replace(/\.zip$/i, '');
  if (!SAVE_NAME_RE.test(saveName)) {
    throw new ServerCreationError('saveName must be a simple ASCII name (letters, digits, ".", "_", "-").', 400);
  }
  const generateNewSave = body.generateNewSave === true;
  const rconEnabled = body.rconEnabled === true;
  const networkMode = body.networkMode === undefined || body.networkMode === ''
    ? 'bridge'
    : String(body.networkMode).trim();
  if (networkMode !== 'bridge' && networkMode !== 'host' && !NETWORK_NAME_RE.test(networkMode)) {
    throw new ServerCreationError('networkMode must be "bridge", "host", or a valid Docker network name.', 400);
  }
  const autoAdopt = body.autoAdopt !== false;

  // Legacy persisted keys (e.g. traefik / traefikEnabled) are safely ignored.
  return {
    image,
    saveMode,
    saveName,
    generateNewSave,
    rconEnabled,
    networkMode,
    autoAdopt,
  };
}

export class ServerTemplateStore {
  #filePath;
  #queue = Promise.resolve();

  constructor(filePath) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new TypeError('Server templates file path is required');
    }
    this.#filePath = filePath;
  }

  async getDefaults() {
    return this.#serialize(async () => {
      const state = await this.#read();
      return state.defaults;
    });
  }

  async saveDefaults(input, now = new Date()) {
    const validated = validateServerDefaults(input);
    return this.#serialize(async () => {
      const defaults = {
        ...validated,
        updatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
      };
      await this.#write({ version: STORE_VERSION, defaults });
      return defaults;
    });
  }

  async #read() {
    let text;
    try {
      text = await readFile(this.#filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { version: STORE_VERSION, defaults: structuredClone(defaultServerDefaults) };
      }
      throw new ServerCreationError('Saved server templates could not be read.', 503);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ServerCreationError('Saved server templates file is not valid JSON.', 503);
    }
    if (!isPlainObject(parsed) || parsed.version !== STORE_VERSION || !isPlainObject(parsed.defaults)) {
      throw new ServerCreationError('Saved server templates file has an unsupported format.', 503);
    }
    const validated = validateServerDefaults(parsed.defaults);
    return {
      version: STORE_VERSION,
      defaults: {
        ...validated,
        updatedAt: typeof parsed.defaults.updatedAt === 'string' ? parsed.defaults.updatedAt : null,
      },
    };
  }

  async #write(state) {
    const directory = dirname(this.#filePath);
    const temporaryPath = `${this.#filePath}.${randomUUID()}.tmp`;
    let handle;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      handle = await open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporaryPath, this.#filePath);
      const dirHandle = await open(directory, 'r');
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    } catch {
      await handle?.close().catch(() => {});
      await unlink(temporaryPath).catch(() => {});
      throw new ServerCreationError('Saved server templates could not be persisted.', 500);
    }
  }

  async #serialize(action) {
    let release;
    const previous = this.#queue;
    this.#queue = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await action();
    } finally {
      release();
    }
  }
}

export function validateCreateServerRequest(body, savedDefaults = defaultServerDefaults) {
  if (!isPlainObject(body)) {
    throw new ServerCreationError('Create server request must be a JSON object.', 400);
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!SERVER_NAME_RE.test(name)) {
    throw new ServerCreationError('Server name must match ^[a-z0-9][a-z0-9_-]{0,47}$ (lowercase ASCII, digits, "_" or "-").', 400);
  }
  const containerName = body.containerName !== undefined && body.containerName !== null && body.containerName !== ''
    ? String(body.containerName).trim()
    : (name.startsWith('factorio-') ? name : `factorio-${name}`);
  if (!CONTAINER_NAME_RE.test(containerName)) {
    throw new ServerCreationError('Container name must match ^[a-z0-9][a-z0-9_.-]{0,62}$.', 400);
  }

  const image = body.image !== undefined && body.image !== null && body.image !== ''
    ? String(body.image).trim()
    : (savedDefaults?.image || defaultServerDefaults.image);
  if (!FACTORIO_IMAGE_RE.test(image) || image.length > 160) {
    throw new ServerCreationError('Image must be an official factoriotools/factorio image reference.', 400);
  }

  const gamePort = parsePort(body.gamePort, 'gamePort', 34197);
  const rconEnabled = body.rconEnabled === true;
  if (body.rconBindIp !== undefined && body.rconBindIp !== null && body.rconBindIp !== '' && body.rconBindIp !== '127.0.0.1') {
    throw new ServerCreationError('RCON port binding is restricted to loopback (127.0.0.1) for security.', 400);
  }
  const rconPort = rconEnabled ? parsePort(body.rconPort, 'rconPort', 27015) : null;

  const saveMode = body.saveMode !== undefined && body.saveMode !== ''
    ? String(body.saveMode)
    : (savedDefaults?.saveMode || 'fixed');
  if (!['fixed', 'latest'].includes(saveMode)) {
    throw new ServerCreationError('saveMode must be "fixed" or "latest".', 400);
  }
  let saveName = body.saveName !== undefined && body.saveName !== null && body.saveName !== ''
    ? String(body.saveName).trim()
    : (savedDefaults?.saveName || 'world');
  saveName = saveName.replace(/\.zip$/i, '');
  if (saveMode === 'fixed' && !SAVE_NAME_RE.test(saveName)) {
    throw new ServerCreationError('saveName must be a simple ASCII filename without path separators.', 400);
  }
  const generateNewSave = body.generateNewSave === true;

  const networkMode = body.networkMode !== undefined && body.networkMode !== null && body.networkMode !== ''
    ? String(body.networkMode).trim()
    : (savedDefaults?.networkMode || 'bridge');
  if (networkMode !== 'bridge' && networkMode !== 'host' && !NETWORK_NAME_RE.test(networkMode)) {
    throw new ServerCreationError('networkMode must be "bridge", "host", or a valid Docker network name.', 400);
  }

  const autoAdopt = body.autoAdopt !== false;
  const saveAsDefault = body.saveAsDefault === true;

  let publicEndpoint = null;
  if (body.publicEndpoint !== undefined && body.publicEndpoint !== null && String(body.publicEndpoint).trim() !== '') {
    const rawPublic = String(body.publicEndpoint).trim().toLowerCase();
    assertNoControlChars(rawPublic, 'publicEndpoint');
    if (rawPublic.includes('/') || /\s/.test(rawPublic)) {
      throw new ServerCreationError('publicEndpoint must be a hostname/FQDN or hostname:port (without scheme or path).', 400);
    }
    const colonIdx = rawPublic.indexOf(':');
    if (colonIdx === -1) {
      if (rawPublic.length > 253 || !HOSTNAME_RE.test(rawPublic)) {
        throw new ServerCreationError('publicEndpoint must be a valid DNS hostname/FQDN or host:port.', 400);
      }
      publicEndpoint = rawPublic;
    } else {
      if (rawPublic.indexOf(':', colonIdx + 1) !== -1) {
        throw new ServerCreationError('publicEndpoint must be a valid DNS hostname/FQDN or host:port.', 400);
      }
      const hostPart = rawPublic.slice(0, colonIdx);
      const portPart = rawPublic.slice(colonIdx + 1);
      if (!hostPart || hostPart.length > 253 || !HOSTNAME_RE.test(hostPart)) {
        throw new ServerCreationError('publicEndpoint hostname must be a valid DNS hostname.', 400);
      }
      const parsedPort = parsePort(portPart, 'publicEndpoint port');
      publicEndpoint = `${hostPart}:${parsedPort}`;
    }
  }

  return {
    name,
    containerName,
    image,
    gamePort,
    rconEnabled,
    rconPort,
    saveMode,
    saveName: saveMode === 'fixed' ? saveName : null,
    generateNewSave,
    networkMode,
    autoAdopt,
    saveAsDefault,
    publicEndpoint,
  };
}

export function buildServerContainerPlan(spec, { hostRoot = null, uid = null, gid = null } = {}) {
  const effectiveNetwork = spec.networkMode;
  const isHost = effectiveNetwork === 'host';
  const exposedPorts = isHost ? {} : { '34197/udp': {} };
  const portBindings = isHost ? {} : {
    '34197/udp': [{ HostIp: '0.0.0.0', HostPort: String(spec.gamePort) }],
  };
  const portsSummary = isHost
    ? [`host:0.0.0.0:${spec.gamePort}/udp`]
    : [`0.0.0.0:${spec.gamePort}:34197/udp`];

  if (spec.rconEnabled && spec.rconPort !== null) {
    if (!isHost) {
      exposedPorts['27015/tcp'] = {};
      portBindings['27015/tcp'] = [{ HostIp: '127.0.0.1', HostPort: String(spec.rconPort) }];
      portsSummary.push(`127.0.0.1:${spec.rconPort}:27015/tcp`);
    } else {
      portsSummary.push(`host:127.0.0.1:${spec.rconPort}/tcp`);
    }
  }

  // Non-secret Factorio environment variables only.
  const effectiveUid = Number.isInteger(uid) && uid > 0 ? uid : 1000;
  const effectiveGid = Number.isInteger(gid) && gid >= 0 ? gid : 1000;
  const env = [
    `PUID=${effectiveUid}`,
    `PGID=${effectiveGid}`,
    `LOAD_LATEST_SAVE=${spec.saveMode === 'latest' ? 'true' : 'false'}`,
    `GENERATE_NEW_SAVE=${spec.generateNewSave ? 'true' : 'false'}`,
  ];
  if (spec.saveMode === 'fixed' && spec.saveName) {
    env.push(`SAVE_NAME=${spec.saveName}`);
  }
  if (isHost && spec.gamePort !== 34197) {
    env.push(`PORT=${spec.gamePort}`);
  }
  if (isHost && spec.rconEnabled && spec.rconPort !== null && spec.rconPort !== 27015) {
    env.push(`RCON_PORT=${spec.rconPort}`);
  }

  const labels = spec.publicEndpoint
    ? { 'factorio-docker-manager.advertised-endpoint': spec.publicEndpoint }
    : {};

  const hostDir = hostRoot ? `${hostRoot}/${spec.name}` : `\${DEDICATED_DATA_DIR}/${spec.name}`;
  const userString = Number.isInteger(uid) && Number.isInteger(gid) ? `${uid}:${gid}` : '${MANAGER_UID:-1000}:${MANAGER_GID:-1000}';
  const publicHostOnly = spec.publicEndpoint ? spec.publicEndpoint.split(':')[0] : '';
  const dnsSrvExample = publicHostOnly
    ? `_factorio._udp.${publicHostOnly} 300 IN SRV 0 5 ${spec.gamePort} <target-host>.`
    : `_factorio._udp.${spec.name}.<your-domain> 300 IN SRV 0 5 ${spec.gamePort} <target-host>.`;

  return {
    name: spec.name,
    containerName: spec.containerName,
    image: spec.image,
    user: userString,
    hostDir,
    gamePort: spec.gamePort,
    rconEnabled: spec.rconEnabled,
    rconPort: spec.rconPort,
    saveMode: spec.saveMode,
    saveName: spec.saveName,
    generateNewSave: spec.generateNewSave,
    networkMode: effectiveNetwork,
    customNetwork: !['bridge', 'host', 'none'].includes(effectiveNetwork) ? effectiveNetwork : null,
    portsSummary,
    exposedPorts,
    portBindings,
    env,
    labels,
    publicEndpoint: spec.publicEndpoint ?? null,
    autoAdopt: spec.autoAdopt,
    dnsSrvExample,
  };
}

function yamlQuote(value) {
  return JSON.stringify(String(value));
}

export function renderFactorioCompose(plan) {
  const lines = [
    'services:',
    `  ${plan.name}:`,
    `    image: ${yamlQuote(plan.image)}`,
    `    container_name: ${yamlQuote(plan.containerName)}`,
    '    restart: "no"',
  ];

  if (plan.networkMode === 'host') {
    lines.push('    network_mode: "host"');
  } else if (plan.portsSummary.length > 0) {
    lines.push('    ports:');
    for (const entry of plan.portsSummary) {
      lines.push(`      - ${yamlQuote(entry)}`);
    }
  }

  lines.push('    environment:');
  for (const item of plan.env) {
    const eq = item.indexOf('=');
    lines.push(`      ${item.slice(0, eq)}: ${yamlQuote(item.slice(eq + 1))}`);
  }

  lines.push('    volumes:');
  lines.push(`      - ${yamlQuote(`${plan.hostDir}:/factorio:rw`)}`);

  const labelEntries = Object.entries(plan.labels ?? {});
  if (labelEntries.length > 0) {
    lines.push('    labels:');
    for (const [key, value] of labelEntries) {
      lines.push(`      ${yamlQuote(key)}: ${yamlQuote(value)}`);
    }
  }

  if (plan.customNetwork) {
    lines.push('    networks:');
    lines.push(`      - ${plan.customNetwork}`);
    lines.push('');
    lines.push('networks:');
    lines.push(`  ${plan.customNetwork}:`);
    lines.push('    external: true');
  }

  return `${lines.join('\n')}\n`;
}

export async function checkServerCreationConflicts(plan, {
  view = null,
  hostRoot = null,
  selfId = null,
  self = null,
  containers = [],
  networkProfiles = new Map(),
  registrations = [],
} = {}) {
  const conflicts = [];

  if (view) {
    const targetPath = join(view, plan.name);
    try {
      await lstat(targetPath);
      conflicts.push(`Server data directory "${plan.name}" already exists in the dedicated data directory; refusing to overwrite existing data.`);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        conflicts.push(`Could not inspect target directory "${plan.name}" (${error.code || 'error'}).`);
      }
    }
  }

  for (const reg of registrations) {
    if (reg.name === plan.containerName) {
      conflicts.push(`An existing registration already uses container name "${plan.containerName}".`);
    }
  }

  const effectiveSelfId = self?.Id ?? selfId;
  const normalizedView = typeof view === 'string' && view ? posix.normalize(view) : null;
  const targetHostDir = hostRoot ? posix.normalize(`${hostRoot}/${plan.name}`) : null;
  const normalizedHostRoot = hostRoot ? posix.normalize(hostRoot) : null;
  for (const container of containers) {
    const containerMeta = describeContainer(container, self);
    const names = Array.isArray(container?.Names) ? container.Names.map((n) => String(n).replace(/^\//, '')) : [];
    if (names.includes(plan.containerName)) {
      const details = [containerMeta.id, containerMeta.state].filter(Boolean).join(', ');
      conflicts.push(`Docker container "${plan.containerName}" already exists${details ? ` (${details})` : ''}.`);
    }
    const isManagerContainer = Boolean(
      (effectiveSelfId && container?.Id === effectiveSelfId)
      || isPreviousManagerContainer(container, self, { selfId: effectiveSelfId }),
    );
    if (targetHostDir && Array.isArray(container?.Mounts)) {
      for (const mount of container.Mounts) {
        if (mount?.Type !== 'bind' || typeof mount.Source !== 'string') continue;
        const normalizedSource = posix.normalize(mount.Source);
        const normalizedDest = typeof mount.Destination === 'string' ? posix.normalize(mount.Destination) : null;
        // Skip the current or stopped previous manager container's own dedicated-data-root bind mount.
        if (isManagerContainer && normalizedView && normalizedHostRoot
          && normalizedDest === normalizedView && normalizedSource === normalizedHostRoot) {
          continue;
        }
        if (overlaps(normalizedSource, targetHostDir)) {
          conflicts.push(
            `Host data path "${targetHostDir}" overlaps an existing mount (${describeMount(dockerMount(mount))}) on ${containerMeta.label}.`,
          );
        }
      }
    }
  }

  const syntheticProfile = extractContainerNetworking({
    Id: '0'.repeat(64),
    Name: `/${plan.containerName}`,
    State: { Status: 'created', Running: false },
    Config: { Env: plan.env, Cmd: null, Labels: plan.labels },
    HostConfig: { NetworkMode: plan.networkMode, PortBindings: plan.portBindings },
  }, null, { isFactorio: true });

  const portConflicts = detectPortConflicts(syntheticProfile, containers, networkProfiles);
  for (const conflict of portConflicts) {
    conflicts.push(conflict.message);
  }

  return conflicts;
}

export async function createServerDirectories(view, name) {
  if (!view || !SERVER_NAME_RE.test(name)) {
    throw new ServerCreationError('Invalid dedicated data view or server name.', 400);
  }
  const serverDir = join(view, name);
  try {
    // Non-recursive mkdir fails with EEXIST if directory already exists (never overwrite).
    await mkdir(serverDir, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new ServerCreationError(`Server directory "${name}" already exists; refusing to overwrite existing data.`, 409);
    }
    throw new ServerCreationError(`Could not create server directory "${name}": ${error.message}`, 500);
  }
  try {
    await mkdir(join(serverDir, 'saves'), { mode: 0o700 });
    await mkdir(join(serverDir, 'config'), { mode: 0o700 });
    await mkdir(join(serverDir, 'mods'), { mode: 0o700 });
  } catch (error) {
    await rm(serverDir, { recursive: true, force: true }).catch(() => {});
    throw new ServerCreationError(`Could not initialize server subdirectories for "${name}": ${error.message}`, 500);
  }
  return serverDir;
}

export async function cleanupServerDirectories(serverDir) {
  if (!serverDir) return;
  await rm(serverDir, { recursive: true, force: true }).catch(() => {});
}
