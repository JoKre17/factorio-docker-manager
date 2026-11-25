import { request } from 'node:http';
import { createHash } from 'node:crypto';

const factorioImage = /^(?:(?:docker\.io|index\.docker\.io)\/)?factoriotools\/factorio(?::[^/]+|@sha256:[a-f0-9]{64})?$/i;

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

  const candidates = containers.filter((container) => (
    typeof container.Image === 'string' && factorioImage.test(container.Image)
  ));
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
  let ownershipContext = null;
  if (selfId) {
    ownershipContext = { selfId, self: null, daemon: null, volumes: new Map() };
    try {
      const info = await dockerGet(socketPath, '/info');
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
  }
  return { servers, containers, ownershipContext };
}

export async function discoverServers(socketPath) {
  return (await discoverInventory(socketPath)).servers;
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
  return {
    fingerprint,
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
  if (!details || details.Id !== id || !factorioImage.test(details.Config?.Image ?? '')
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

// The only mutating Docker requests the manager can send; the path is fixed to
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
