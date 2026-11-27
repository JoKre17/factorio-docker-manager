import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { detectPortConflicts, extractContainerNetworking } from './networking.js';

const FACTORIO_IMAGE_RE = /^(?:(?:docker\.io|index\.docker\.io)\/)?factoriotools\/factorio(?::[^/\s]+|@sha256:[a-f0-9]{64})?$/i;
const SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const CONTAINER_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
const SAVE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NETWORK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TRAEFIK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const LABEL_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SECRET_LABEL_RE = /(?:password|passwd|secret|token|apikey|api_key|private[_-]?key|credential)/i;
const DEFAULT_TEMPLATE_URL = new URL('../config/traefik-labels.template.json', import.meta.url);
const STORE_VERSION = 1;
const MAX_EXTRA_LABELS = 20;

export const TRAEFIK_UDP_NOTE = 'Traefik cannot route raw Factorio UDP traffic by DNS hostname alone (UDP packets carry no Host/SNI header). Each Factorio server needs its own dedicated Traefik UDP entrypoint (e.g. factorio-34197) and optional DNS SRV record (_factorio._udp.<hostname>) for hostname-to-port discovery.';

export const defaultServerDefaults = Object.freeze({
  image: 'factoriotools/factorio:stable',
  saveMode: 'fixed',
  saveName: 'world',
  generateNewSave: false,
  rconEnabled: false,
  networkMode: 'bridge',
  traefikEnabled: false,
  autoAdopt: true,
  traefik: Object.freeze({
    domain: '',
    network: 'traefik-public',
    udpEntrypointPrefix: 'factorio-',
    routerNameTemplate: 'factorio-{{SERVER_NAME}}',
    serviceNameTemplate: 'factorio-{{SERVER_NAME}}',
    extraLabels: Object.freeze({}),
  }),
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

function validateExtraLabels(raw) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw new ServerCreationError('traefik.extraLabels must be a JSON object of string key/value pairs.', 400);
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_EXTRA_LABELS) {
    throw new ServerCreationError(`traefik.extraLabels supports at most ${MAX_EXTRA_LABELS} labels.`, 400);
  }
  const clean = {};
  for (const [key, value] of entries) {
    if (UNSAFE_KEYS.has(key) || !LABEL_KEY_RE.test(key)) {
      throw new ServerCreationError(`Invalid Docker label key "${key}".`, 400);
    }
    if (SECRET_LABEL_RE.test(key)) {
      throw new ServerCreationError(`Label key "${key}" appears to hold a secret and is not allowed in plain labels.`, 400);
    }
    if (typeof value !== 'string' || value.length > 512) {
      throw new ServerCreationError(`Label value for "${key}" must be a string up to 512 characters.`, 400);
    }
    assertNoControlChars(value, `Label value for "${key}"`);
    clean[key] = value;
  }
  return clean;
}

function validateTraefikTemplateObject(parsed) {
  if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.labels)) {
    throw new ServerCreationError('Traefik label template must be a version 1 JSON object with a "labels" map.', 500);
  }
  const labels = {};
  for (const [key, value] of Object.entries(parsed.labels)) {
    if (UNSAFE_KEYS.has(key) || typeof key !== 'string' || !key || typeof value !== 'string') {
      throw new ServerCreationError('Traefik label template contains an invalid label entry.', 500);
    }
    assertNoControlChars(key, 'Template label key');
    assertNoControlChars(value, 'Template label value');
    labels[key] = value;
  }
  const defaults = isPlainObject(parsed.defaults) ? parsed.defaults : {};
  const advertised = isPlainObject(parsed.advertisedEndpointLabel)
    && typeof parsed.advertisedEndpointLabel.key === 'string'
    && typeof parsed.advertisedEndpointLabel.value === 'string'
    ? { key: parsed.advertisedEndpointLabel.key, value: parsed.advertisedEndpointLabel.value }
    : { key: 'factorio-docker-manager.advertised-endpoint', value: '{{HOSTNAME}}:{{PUBLIC_PORT}}' };

  return {
    version: 1,
    description: typeof parsed.description === 'string' ? parsed.description : '',
    note: typeof parsed.note === 'string' ? parsed.note : TRAEFIK_UDP_NOTE,
    defaults: {
      domain: typeof defaults.domain === 'string' ? defaults.domain : '',
      network: typeof defaults.network === 'string' ? defaults.network : 'traefik-public',
      udpEntrypointPrefix: typeof defaults.udpEntrypointPrefix === 'string' ? defaults.udpEntrypointPrefix : 'factorio-',
      routerNameTemplate: typeof defaults.routerNameTemplate === 'string' ? defaults.routerNameTemplate : 'factorio-{{SERVER_NAME}}',
      serviceNameTemplate: typeof defaults.serviceNameTemplate === 'string' ? defaults.serviceNameTemplate : 'factorio-{{SERVER_NAME}}',
      internalPort: Number.isInteger(defaults.internalPort) ? defaults.internalPort : 34197,
      includeAdvertisedEndpoint: defaults.includeAdvertisedEndpoint !== false,
    },
    labels,
    advertisedEndpointLabel: advertised,
  };
}

export async function loadTraefikTemplate(templatePath = null) {
  const candidates = [];
  if (typeof templatePath === 'string' && templatePath.trim()) {
    candidates.push(templatePath.trim());
  }
  candidates.push(DEFAULT_TEMPLATE_URL);

  let lastError = null;
  for (const target of candidates) {
    try {
      const raw = await readFile(target, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        source: typeof target === 'string' ? target : 'bundled-default',
        template: validateTraefikTemplateObject(parsed),
      };
    } catch (error) {
      lastError = error;
      if (typeof target === 'string' && error?.code === 'ENOENT') {
        continue;
      }
      if (error instanceof ServerCreationError) throw error;
      throw new ServerCreationError(`Could not load Traefik label template: ${error.message}`, 500);
    }
  }
  throw new ServerCreationError(`Traefik label template could not be loaded: ${lastError?.message || 'not found'}`, 500);
}

function validateTemplatePattern(value, label, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || value.length > 96) {
    throw new ServerCreationError(`${label} must be a string up to 96 characters.`, 400);
  }
  assertNoControlChars(value, label);
  if (!/^[A-Za-z0-9._-]+(?:\{\{[A-Z0-9_]+\}\}[A-Za-z0-9._-]*)*$/.test(value)
    && !/^(?:\{\{[A-Z0-9_]+\}\}|[A-Za-z0-9._-])+$/.test(value)) {
    throw new ServerCreationError(`${label} may only contain ASCII letters, digits, ".", "_", "-", and {{PLACEHOLDER}} tokens.`, 400);
  }
  return value;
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
  const traefikEnabled = body.traefikEnabled === true;
  const autoAdopt = body.autoAdopt !== false;

  const rawTraefik = body.traefik === undefined ? {} : body.traefik;
  if (!isPlainObject(rawTraefik)) {
    throw new ServerCreationError('traefik defaults must be a JSON object.', 400);
  }
  const domain = typeof rawTraefik.domain === 'string' ? rawTraefik.domain.trim().toLowerCase() : '';
  if (domain && (domain.length > 200 || !HOSTNAME_RE.test(domain))) {
    throw new ServerCreationError('traefik.domain must be a valid DNS domain name.', 400);
  }
  const network = rawTraefik.network === undefined || rawTraefik.network === ''
    ? 'traefik-public'
    : String(rawTraefik.network).trim();
  if (!NETWORK_NAME_RE.test(network)) {
    throw new ServerCreationError('traefik.network must be a valid Docker network name.', 400);
  }
  const udpEntrypointPrefix = rawTraefik.udpEntrypointPrefix === undefined
    ? 'factorio-'
    : String(rawTraefik.udpEntrypointPrefix).trim();
  if (udpEntrypointPrefix && !/^[A-Za-z0-9._-]{1,32}$/.test(udpEntrypointPrefix)) {
    throw new ServerCreationError('traefik.udpEntrypointPrefix must be 1-32 ASCII identifier characters.', 400);
  }
  const routerNameTemplate = validateTemplatePattern(
    rawTraefik.routerNameTemplate,
    'traefik.routerNameTemplate',
    'factorio-{{SERVER_NAME}}',
  );
  const serviceNameTemplate = validateTemplatePattern(
    rawTraefik.serviceNameTemplate,
    'traefik.serviceNameTemplate',
    'factorio-{{SERVER_NAME}}',
  );
  const extraLabels = validateExtraLabels(rawTraefik.extraLabels);

  return {
    image,
    saveMode,
    saveName,
    generateNewSave,
    rconEnabled,
    networkMode,
    traefikEnabled,
    autoAdopt,
    traefik: {
      domain,
      network,
      udpEntrypointPrefix,
      routerNameTemplate,
      serviceNameTemplate,
      extraLabels,
    },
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

function substituteTokens(text, vars) {
  return text.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, token) => (
    Object.prototype.hasOwnProperty.call(vars, token) ? String(vars[token]) : match
  ));
}

export function renderTraefikLabels(template, vars, extraLabels = {}) {
  const rendered = {};
  const tokenMap = {
    SERVER_NAME: vars.serverName ?? '',
    ROUTER_NAME: vars.routerName ?? '',
    SERVICE_NAME: vars.serviceName ?? '',
    UDP_ENTRYPOINT: vars.udpEntrypoint ?? '',
    TRAEFIK_NETWORK: vars.network || template.defaults?.network || 'traefik-public',
    INTERNAL_PORT: String(vars.internalPort ?? 34197),
    PUBLIC_PORT: String(vars.publicPort ?? 34197),
    HOSTNAME: vars.hostname ?? '',
    DOMAIN: vars.domain ?? '',
  };

  for (const [rawKey, rawValue] of Object.entries(template.labels ?? {})) {
    const key = substituteTokens(rawKey, tokenMap);
    const value = substituteTokens(rawValue, tokenMap);
    if (!LABEL_KEY_RE.test(key)) {
      throw new ServerCreationError(`Rendered Traefik label key "${key}" is invalid.`, 400);
    }
    assertNoControlChars(value, `Rendered label value for "${key}"`);
    rendered[key] = value;
  }

  if (vars.hostname && template.defaults?.includeAdvertisedEndpoint !== false) {
    const advKey = template.advertisedEndpointLabel?.key || 'factorio-docker-manager.advertised-endpoint';
    const advVal = substituteTokens(
      template.advertisedEndpointLabel?.value || '{{HOSTNAME}}:{{PUBLIC_PORT}}',
      tokenMap,
    );
    rendered[advKey] = advVal;
  }

  for (const [key, rawValue] of Object.entries(extraLabels ?? {})) {
    const value = substituteTokens(rawValue, tokenMap);
    if (!LABEL_KEY_RE.test(key) || SECRET_LABEL_RE.test(key)) {
      throw new ServerCreationError(`Extra label "${key}" is invalid or disallowed.`, 400);
    }
    assertNoControlChars(value, `Extra label value for "${key}"`);
    rendered[key] = value;
  }

  return Object.fromEntries(Object.keys(rendered).sort().map((k) => [k, rendered[k]]));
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

  const traefikEnabled = body.traefikEnabled === true;
  const autoAdopt = body.autoAdopt !== false;
  const saveAsDefault = body.saveAsDefault === true;

  const rawTraefik = body.traefik === undefined ? {} : body.traefik;
  if (!isPlainObject(rawTraefik)) {
    throw new ServerCreationError('traefik settings must be a JSON object.', 400);
  }
  const defTraefik = savedDefaults?.traefik || defaultServerDefaults.traefik;

  const domain = rawTraefik.domain !== undefined
    ? String(rawTraefik.domain).trim().toLowerCase()
    : (defTraefik.domain || '');
  if (domain && (domain.length > 200 || !HOSTNAME_RE.test(domain))) {
    throw new ServerCreationError('traefik.domain must be a valid DNS domain name.', 400);
  }

  let hostname = typeof rawTraefik.hostname === 'string' ? rawTraefik.hostname.trim().toLowerCase() : '';
  if (hostname && !hostname.includes('.') && domain) {
    hostname = `${hostname}.${domain}`;
  } else if (!hostname && domain) {
    hostname = `${name}.${domain}`;
  }
  if (hostname && (hostname.length > 253 || !HOSTNAME_RE.test(hostname))) {
    throw new ServerCreationError('traefik.hostname must be a valid DNS hostname.', 400);
  }

  const udpEntrypointPrefix = rawTraefik.udpEntrypointPrefix !== undefined
    ? String(rawTraefik.udpEntrypointPrefix).trim()
    : (defTraefik.udpEntrypointPrefix || 'factorio-');
  const udpEntrypoint = typeof rawTraefik.udpEntrypoint === 'string' && rawTraefik.udpEntrypoint.trim()
    ? rawTraefik.udpEntrypoint.trim()
    : `${udpEntrypointPrefix}${gamePort}`;
  if (traefikEnabled && !TRAEFIK_ID_RE.test(udpEntrypoint)) {
    throw new ServerCreationError('traefik.udpEntrypoint must be a valid Traefik entrypoint identifier.', 400);
  }

  const routerNameTemplate = validateTemplatePattern(
    rawTraefik.routerNameTemplate ?? defTraefik.routerNameTemplate,
    'traefik.routerNameTemplate',
    'factorio-{{SERVER_NAME}}',
  );
  const serviceNameTemplate = validateTemplatePattern(
    rawTraefik.serviceNameTemplate ?? defTraefik.serviceNameTemplate,
    'traefik.serviceNameTemplate',
    'factorio-{{SERVER_NAME}}',
  );
  const routerName = typeof rawTraefik.routerName === 'string' && rawTraefik.routerName.trim()
    ? rawTraefik.routerName.trim()
    : substituteTokens(routerNameTemplate, { SERVER_NAME: name });
  const serviceName = typeof rawTraefik.serviceName === 'string' && rawTraefik.serviceName.trim()
    ? rawTraefik.serviceName.trim()
    : substituteTokens(serviceNameTemplate, { SERVER_NAME: name });
  if (traefikEnabled && (!TRAEFIK_ID_RE.test(routerName) || !TRAEFIK_ID_RE.test(serviceName))) {
    throw new ServerCreationError('traefik.routerName and traefik.serviceName must be valid ASCII identifiers.', 400);
  }

  const traefikNetwork = rawTraefik.network !== undefined && rawTraefik.network !== ''
    ? String(rawTraefik.network).trim()
    : (defTraefik.network || 'traefik-public');
  if (traefikEnabled && !NETWORK_NAME_RE.test(traefikNetwork)) {
    throw new ServerCreationError('traefik.network must be a valid Docker network name.', 400);
  }

  const extraLabels = validateExtraLabels(rawTraefik.extraLabels ?? defTraefik.extraLabels);

  if (traefikEnabled && networkMode === 'host') {
    throw new ServerCreationError('Traefik Docker network labels cannot be combined with host networkMode; use bridge or a custom Docker network (e.g. traefik-public).', 400);
  }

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
    traefikEnabled,
    autoAdopt,
    saveAsDefault,
    publicEndpoint,
    traefik: {
      domain,
      hostname,
      udpEntrypointPrefix,
      udpEntrypoint,
      routerNameTemplate,
      serviceNameTemplate,
      routerName,
      serviceName,
      network: traefikNetwork,
      extraLabels,
    },
  };
}

export function buildServerContainerPlan(spec, { template, hostRoot = null, uid = null, gid = null } = {}) {
  const effectiveNetwork = spec.traefikEnabled && spec.networkMode === 'bridge' && spec.traefik.network
    ? spec.traefik.network
    : spec.networkMode;

  const isHost = effectiveNetwork === 'host';
  const exposedPorts = isHost ? {} : { '34197/udp': {} };
  let portBindings = {};
  let portsSummary = [];

  if (spec.traefikEnabled) {
    // When routed via Traefik UDP, Traefik binds the public host UDP port and
    // forwards over the shared Docker network to container port 34197/udp.
    portBindings = {};
    portsSummary = [];
  } else {
    portBindings = isHost ? {} : {
      '34197/udp': [{ HostIp: '0.0.0.0', HostPort: String(spec.gamePort) }],
    };
    portsSummary = isHost
      ? [`host:0.0.0.0:${spec.gamePort}/udp`]
      : [`0.0.0.0:${spec.gamePort}:34197/udp`];
  }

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

  let labels = {};
  if (spec.traefikEnabled) {
    labels = renderTraefikLabels(template, {
      serverName: spec.name,
      routerName: spec.traefik.routerName,
      serviceName: spec.traefik.serviceName,
      udpEntrypoint: spec.traefik.udpEntrypoint,
      network: effectiveNetwork,
      internalPort: template?.defaults?.internalPort ?? 34197,
      publicPort: spec.gamePort,
      hostname: spec.traefik.hostname,
      domain: spec.traefik.domain,
    }, spec.traefik.extraLabels);
  } else if (spec.traefik.hostname) {
    labels = {
      'factorio-docker-manager.advertised-endpoint': `${spec.traefik.hostname}:${spec.gamePort}`,
    };
  }

  if (spec.publicEndpoint) {
    labels['factorio-docker-manager.advertised-endpoint'] = spec.publicEndpoint;
  }

  const hostDir = hostRoot ? `${hostRoot}/${spec.name}` : `\${DEDICATED_DATA_DIR}/${spec.name}`;
  const userString = Number.isInteger(uid) && Number.isInteger(gid) ? `${uid}:${gid}` : '${MANAGER_UID:-1000}:${MANAGER_GID:-1000}';
  const publicHostOnly = spec.publicEndpoint ? spec.publicEndpoint.split(':')[0] : '';
  const srvHost = publicHostOnly || spec.traefik.hostname;
  const dnsSrvExample = srvHost
    ? `_factorio._udp.${srvHost} 300 IN SRV 0 5 ${spec.gamePort} <target-host>.`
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
    traefikEnabled: spec.traefikEnabled,
    publicEndpoint: spec.publicEndpoint ?? null,
    autoAdopt: spec.autoAdopt,
    dnsSrvExample,
    traefikNote: TRAEFIK_UDP_NOTE,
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
  } else {
    if (plan.portsSummary.length > 0) {
      lines.push('    ports:');
      for (const entry of plan.portsSummary) {
        lines.push(`      - ${yamlQuote(entry)}`);
      }
    }
    if (plan.traefikEnabled) {
      lines.push('    expose:');
      lines.push('      - "34197/udp"');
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

function pathsOverlap(a, b) {
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b === '/' ? '' : b}/`) || b.startsWith(`${a === '/' ? '' : a}/`);
}

function extractTraefikUdpIdentifiers(labels) {
  const entrypoints = new Set();
  const routers = new Set();
  const services = new Set();
  if (!labels || typeof labels !== 'object') {
    return { entrypoints, routers, services };
  }
  for (const [key, rawVal] of Object.entries(labels)) {
    const routerMatch = /^traefik\.udp\.routers\.([^.]+)\.(.+)$/.exec(key);
    if (routerMatch) {
      routers.add(routerMatch[1]);
      if (routerMatch[2] === 'entrypoints' && typeof rawVal === 'string') {
        for (const ep of rawVal.split(',')) {
          const trimmed = ep.trim();
          if (trimmed) entrypoints.add(trimmed);
        }
      }
      continue;
    }
    const serviceMatch = /^traefik\.udp\.services\.([^.]+)\./.exec(key);
    if (serviceMatch) {
      services.add(serviceMatch[1]);
    }
  }
  return { entrypoints, routers, services };
}

export async function checkServerCreationConflicts(plan, {
  view = null,
  hostRoot = null,
  selfId = null,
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

  const targetHostDir = hostRoot ? posix.normalize(`${hostRoot}/${plan.name}`) : null;
  const normalizedHostRoot = hostRoot ? posix.normalize(hostRoot) : null;
  for (const container of containers) {
    const names = Array.isArray(container?.Names) ? container.Names.map((n) => String(n).replace(/^\//, '')) : [];
    if (names.includes(plan.containerName)) {
      conflicts.push(`Docker container "${plan.containerName}" already exists (${String(container.Id || '').slice(0, 12)}).`);
    }
    if (targetHostDir && Array.isArray(container?.Mounts)) {
      for (const mount of container.Mounts) {
        if (mount?.Type !== 'bind' || typeof mount.Source !== 'string') continue;
        const normalizedSource = posix.normalize(mount.Source);
        // Skip the manager container's own dedicated-data-root bind mount.
        if (selfId && container.Id === selfId && mount.Destination === view && normalizedSource === normalizedHostRoot) {
          continue;
        }
        if (pathsOverlap(normalizedSource, targetHostDir)) {
          conflicts.push(`Host data path "${targetHostDir}" overlaps an existing mount on container ${String(container.Id || '').slice(0, 12)}.`);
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

  if (plan.traefikEnabled) {
    const mine = extractTraefikUdpIdentifiers(plan.labels);
    for (const container of containers) {
      if (!container || typeof container.Id !== 'string') continue;
      if (selfId && container.Id === selfId) continue;
      if (container.Labels?.['factorio-docker-manager.role'] === 'worldgen') continue;
      if (container.Labels?.['traefik.enable'] !== 'true') continue;

      const theirs = extractTraefikUdpIdentifiers(container.Labels);
      const shortId = container.Id.slice(0, 12);
      const otherName = (Array.isArray(container.Names) && container.Names[0]
        ? String(container.Names[0]).replace(/^\//, '')
        : '') || shortId;

      for (const ep of mine.entrypoints) {
        if (theirs.entrypoints.has(ep)) {
          conflicts.push(`Traefik UDP entrypoint "${ep}" is already used by container "${otherName}" (${shortId}).`);
        }
      }
      for (const router of mine.routers) {
        if (theirs.routers.has(router)) {
          conflicts.push(`Traefik UDP router name "${router}" is already used by container "${otherName}" (${shortId}).`);
        }
      }
      for (const service of mine.services) {
        if (theirs.services.has(service)) {
          conflicts.push(`Traefik UDP service name "${service}" is already used by container "${otherName}" (${shortId}).`);
        }
      }
    }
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
