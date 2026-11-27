import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createManagedFactorioContainer,
  discoverInventory,
  DockerControlError,
  inspectContainerRconTargets,
  inspectImage,
  inspectSaveFolderConfiguration,
  inspectUpstreamRestoreProfile,
  readContainerLogs,
  readDockerHostInfo,
  removeStoppedFactorioContainer,
} from './docker.js';
import {
  RconError,
  runRconCommand,
  runRconStatus,
  sanitizeRconAnnouncement,
} from './rcon.js';
import { BackupError, BackupStore, backupLimits } from './backups.js';
import { ConfigTemplateError, ConfigTemplateStore } from './config-templates.js';
import { defaultRetentionPolicy, RetentionError, RetentionPolicyStore } from './retention.js';
import { RegistrationError, RegistrationStore } from './registrations.js';
import { LifecycleController, OperationError, lifecycleFor } from './operations.js';
import { buildServerNetworking, missingServerNetworking } from './networking.js';
import { dataDirectoryFor, driftFor, hostDataRootFor, ownershipFor, reviewToken } from './safety.js';
import { readSaveInventory, SaveInventoryError, verifySaveInventoryUnchanged } from './saves.js';
import {
  buildServerContainerPlan,
  checkServerCreationConflicts,
  cleanupServerDirectories,
  createServerDirectories,
  loadTraefikTemplate,
  renderFactorioCompose,
  ServerCreationError,
  ServerTemplateStore,
  validateCreateServerRequest,
} from './server-creation.js';
import {
  AuditLog,
  AuthManager,
  classifyAuditEvent,
  extractServerIdFromPath,
  isSameOriginRequest,
  resolveAuthConfig,
  securityHeaders,
} from './security.js';
import { deleteUpload, listUploads, stageUpload, uploadMaxBytes, UploadError, validUploadName } from './uploads.js';
import { MOD_MAX_BYTES, ModError, ModLibraryStore, validModName, validModVersion } from './mods.js';
import {
  checkLatestReleases,
  defaultUpdatePolicy,
  resolveTargetForChannel,
  UpdateError,
  UpdatePolicyStore,
} from './updates.js';
import { WorldGenError, worldGenLimits } from './worldgen.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIST_DIR = join(REPO_ROOT, 'web', 'dist');
const PUBLIC_DIR = join(REPO_ROOT, 'public');
const SPA_ROUTE_RE = /^(?:\/|\/(?:create|templates|mods|audit)\/?|\/servers\/[a-f0-9]{64}(?:\/(?:overview|saves|configuration|backups|mods|updates))?\/?)$/;

function isSpaRoute(pathname) {
  return SPA_ROUTE_RE.test(pathname);
}

const ASSET_MIME_TYPES = Object.freeze({
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
});

function resolveStaticRoot(overrideDir = null) {
  if (typeof overrideDir === 'string' && overrideDir.length > 0) {
    return resolve(overrideDir);
  }
  if (existsSync(join(WEB_DIST_DIR, 'index.html'))) {
    return WEB_DIST_DIR;
  }
  return PUBLIC_DIR;
}

async function readStaticAsset(staticRoot, pathname) {
  if (!pathname.startsWith('/assets/')) return null;
  const rawRel = pathname.slice('/assets/'.length);
  if (!rawRel) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(rawRel);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes('\0') || decoded.includes('\\') || decoded.startsWith('/')) {
    return null;
  }
  const segments = decoded.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return null;
  }
  const ext = extname(decoded).toLowerCase();
  const contentType = ASSET_MIME_TYPES[ext];
  if (!contentType) return null;

  const assetsRoot = resolve(staticRoot, 'assets');
  const candidate = resolve(assetsRoot, decoded);
  if (!candidate.startsWith(`${assetsRoot}${sep}`)) return null;

  try {
    const [realAssetsRoot, info, realCandidate] = await Promise.all([
      realpath(assetsRoot),
      lstat(candidate),
      realpath(candidate),
    ]);
    if (!info.isFile()) return null;
    if (!realCandidate.startsWith(`${realAssetsRoot}${sep}`)) return null;
    const body = await readFile(realCandidate);
    return { body, contentType };
  } catch {
    return null;
  }
}

function configuredInteger(name, fallback, minimum, maximum) {
  const text = process.env[name];
  if (text === undefined) return fallback;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < minimum || Number(text) > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return Number(text);
}

function configuredStopTimeout() {
  return configuredInteger('STOP_TIMEOUT_SECONDS', 60, 1, 600);
}

function configuredBytes(name, fallback, minimum) {
  const text = process.env[name];
  if (text === undefined) return fallback;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < minimum) {
    throw new Error(`${name} must be an integer of at least ${minimum} bytes`);
  }
  return Number(text);
}

function parseOptionalBoolean(name, value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  throw new Error(`${name} must be true, false, 1, or 0.`);
}

function decodeSavePathSegment(rawSegment) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  return validUploadName(decoded) ? decoded : null;
}

function json(response, status, value, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  response.end(JSON.stringify(value));
}

function summarizeUpdateStatus(entry) {
  const policy = entry?.policy ?? defaultUpdatePolicy;
  const lastCheck = entry?.lastCheck ?? null;
  return {
    channel: policy.channel,
    autoCheckEnabled: policy.autoCheckEnabled,
    autoUpgradeEnabled: policy.autoUpgradeEnabled,
    requireZeroPlayers: policy.requireZeroPlayers,
    checkIntervalMinutes: policy.checkIntervalMinutes,
    healthTimeoutSeconds: policy.healthTimeoutSeconds,
    lastCheckedAt: entry?.lastCheckedAt ?? null,
    updateAvailable: Boolean(lastCheck?.updateAvailable),
    currentVersion: lastCheck?.currentVersion ?? null,
    targetVersion: lastCheck?.targetVersion ?? null,
    targetImage: lastCheck?.targetImage ?? null,
    modCompatibilityWarningsCount: Array.isArray(lastCheck?.modCompatibilityWarnings)
      ? lastCheck.modCompatibilityWarnings.length
      : 0,
    failedVersions: entry?.failedVersions ?? [],
    error: lastCheck?.error ?? null,
  };
}

async function withRegistration(server, registration, containers, ownershipContext, operations, networkProfiles, updateStates = {}, dockerHost = null) {
  const networking = buildServerNetworking(server, containers, networkProfiles, { dockerHost });
  if (!registration) {
    return { ...server, networking, adopted: false, registrationStatus: 'discovered' };
  }
  const ownership = await ownershipFor(server, containers, ownershipContext);
  server = { ...server, mappingFingerprint: ownership.mappingFingerprint, networking };
  const drift = driftFor(server, registration);
  const lifecycle = lifecycleFor({ server, registration, ownership, drift, networking }, operations.get(server.id), operations.error);
  const hasPortConflict = networking.conflicts.length > 0;
  return {
    ...server,
    adopted: true,
    registrationStatus: 'adopted',
    registeredAt: registration.registeredAt,
    drift,
    ownership,
    reviewToken: drift.length && !ownership.conflicts.length && !hasPortConflict ? reviewToken(server, registration, ownership) : null,
    lifecycle,
    operation: operations.get(server.id),
    updateStatus: summarizeUpdateStatus(updateStates[server.id]),
    managementBlocked: lifecycle.blockedReason !== null || hasPortConflict,
    managementBlockReason: lifecycle.blockedReason
      ?? lifecycle.portConflictReason
      ?? 'Verified under the supported trusted-host model; external changes remain possible.',
  };
}

async function mergeInventory(servers, registrations, containers, ownershipContext, operations, networkProfiles, updateStates = {}, dockerHost = null) {
  const byId = new Map(registrations.map((registration) => [registration.id, registration]));
  const inventory = await Promise.all(servers.map((server) => {
    const registration = byId.get(server.id);
    byId.delete(server.id);
    return withRegistration(server, registration, containers, ownershipContext, operations, networkProfiles, updateStates, dockerHost);
  }));

  for (const registration of byId.values()) {
    inventory.push({
      id: registration.id,
      name: registration.name,
      image: registration.image,
      imageId: registration.imageId,
      version: registration.version,
      restartPolicy: registration.restartPolicy,
      networkMode: registration.networkMode,
      ports: registration.ports,
      mounts: registration.mounts,
      networking: missingServerNetworking(registration),
      registeredAt: registration.registeredAt,
      state: 'missing',
      health: null,
      exitCode: null,
      startedAt: null,
      finishedAt: null,
      adopted: true,
      registrationStatus: 'missing',
      operation: operations.get(registration.id),
      updateStatus: summarizeUpdateStatus(updateStates[registration.id]),
      managementBlocked: true,
      managementBlockReason: 'The registered container is missing; replacements are not adopted automatically.',
    });
  }
  return inventory;
}

function registrationError(response, error) {
  console.error('Server registration failed:', error.message);
  const status = error instanceof RegistrationError ? error.statusCode : 503;
  const message = error instanceof RegistrationError
    ? error.message
    : 'Docker discovery failed; registration was not changed.';
  json(response, status, { error: message });
}

export function createApp({
  dockerSocketPath = '/var/run/docker.sock',
  stateFilePath = process.env.STATE_FILE || '/data/registrations.json',
  dataView = process.env.DEDICATED_DATA_ENABLED === '1' ? '/managed-data' : null,
  selfId = process.env.HOSTNAME,
  readMountInfo,
  operationsFilePath = join(dirname(stateFilePath), 'operations.json'),
  configTemplatesFilePath = join(dirname(stateFilePath), 'config-templates.json'),
  retentionFilePath = join(dirname(stateFilePath), 'retention-policies.json'),
  updatePoliciesFilePath = join(dirname(stateFilePath), 'update-policies.json'),
  serverTemplatesFilePath = join(dirname(stateFilePath), 'server-templates.json'),
  traefikTemplateFilePath = process.env.TRAEFIK_TEMPLATE_FILE || null,
  auditFilePath = join(dirname(stateFilePath), 'audit.jsonl'),
  auth = null,
  nowFn = () => new Date(),
  stopTimeoutSeconds = configuredStopTimeout(),
  requestMarginMs = 30000,
  settleMs = 2000,
  backupLimitOverrides = {
    maxBytes: configuredBytes('BACKUP_MAX_BYTES', backupLimits.maxBytes, 1),
    reserveBytes: configuredBytes('BACKUP_RESERVE_BYTES', backupLimits.reserveBytes, 0),
  },
  worldGenLimitOverrides = {
    timeoutSeconds: configuredInteger('WORLDGEN_TIMEOUT_SECONDS', worldGenLimits.timeoutSeconds, 10, 600),
    memoryBytes: configuredBytes('WORLDGEN_MEMORY_BYTES', worldGenLimits.memoryBytes, 256 * 1024 * 1024),
    nanoCpus: configuredBytes('WORLDGEN_NANO_CPUS', worldGenLimits.nanoCpus, 100_000_000),
    pidsLimit: configuredInteger('WORLDGEN_PIDS_LIMIT', worldGenLimits.pidsLimit, 32, 4096),
    maxModBytes: configuredBytes('WORLDGEN_MAX_MOD_BYTES', worldGenLimits.maxModBytes, 1024 * 1024),
    reserveBytes: configuredBytes('BACKUP_RESERVE_BYTES', worldGenLimits.reserveBytes, 0),
  },
  backupHooks = null,
  worldGenHooks = null,
  statfsFn,
  utimesFn,
  staticDir = null,
  rconEnabled = parseOptionalBoolean('RCON_ENABLED', process.env.RCON_ENABLED, false),
  rconTimeoutMs = 5000,
  fetchReleasesFn = null,
  enableUpdateScheduler = true,
  updateSchedulerIntervalMs = 60_000,
  upgradePollMs = 1500,
  upgradeNoHealthcheckWaitMs = 4000,
  upgradeHealthTimeoutMsOverride = null,
} = {}) {
  const rconIsEnabled = Boolean(rconEnabled);
  const resolvedStaticDir = resolveStaticRoot(staticDir);
  const authConfig = resolveAuthConfig(process.env, auth);
  const authManager = new AuthManager(authConfig, { nowFn });
  const auditLog = new AuditLog(auditFilePath, { nowFn });
  const registrations = new RegistrationStore(stateFilePath);
  const configTemplates = new ConfigTemplateStore(configTemplatesFilePath);
  const retentionPolicies = new RetentionPolicyStore(retentionFilePath);
  const updatePolicies = new UpdatePolicyStore(updatePoliciesFilePath, { nowFn });
  const serverTemplates = new ServerTemplateStore(serverTemplatesFilePath);
  let activeLogs = 0;
  let activeSaves = 0;
  let activeDownloads = 0;
  let activeBackupLists = 0;
  let activeRecoveryPreviews = 0;
  let activeUploads = 0;
  let activeUploadLists = 0;
  let activeRconRequests = 0;
  let activeModUploads = 0;
  let activeModLists = 0;
  let activeUpdateChecks = 0;
  let creatingServer = false;
  const backups = new BackupStore({
    limits: backupLimitOverrides,
    hooks: backupHooks,
    ...(statfsFn ? { statfsFn } : {}),
    ...(utimesFn ? { utimesFn } : {}),
  });
  const modLibrary = new ModLibraryStore({
    ...(statfsFn ? { statfsFn } : {}),
    nowFn,
    maxBytes: MOD_MAX_BYTES,
    reserveBytes: backupLimitOverrides.reserveBytes,
  });
  async function inventory() {
    const result = await discoverInventory(dockerSocketPath, { selfId: dataView ? selfId : null });
    result.ownershipContext = dataView
      ? { ...result.ownershipContext, selfId, view: dataView, socketPath: dockerSocketPath, readMountInfo }
      : null;
    return result;
  }
  async function evaluate(id) {
    const [{ servers, containers, ownershipContext, networkProfiles, dockerHost }, stored] = await Promise.all([inventory(), registrations.list()]);
    const registration = stored.find((item) => item.id === id) ?? null;
    const found = servers.find((item) => item.id === id);
    if (!registration || !found) return { registration, server: null };
    const ownership = await ownershipFor(found, containers, ownershipContext);
    const networking = buildServerNetworking(found, containers, networkProfiles, { dockerHost });
    const server = { ...found, mappingFingerprint: ownership.mappingFingerprint, networking };
    return { registration, server, ownership, ownershipContext, networking, drift: driftFor(server, registration) };
  }
  async function inspectUnregisteredServer(targetId) {
    const { servers, containers, ownershipContext, networkProfiles, dockerHost } = await inventory();
    const found = servers.find((item) => item.id === targetId);
    if (!found) return null;
    const ownership = await ownershipFor(found, containers, ownershipContext);
    const networking = buildServerNetworking(found, containers, networkProfiles, { dockerHost });
    return { ...found, mappingFingerprint: ownership.mappingFingerprint, networking };
  }
  async function checkRconPlayersForServer(id, evaluation) {
    if (!rconIsEnabled) {
      return { available: false, reason: 'Local RCON is disabled (set RCON_ENABLED=1 to enable).' };
    }
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!location) {
      return { available: false, reason: 'Dedicated data mapping is unavailable to read rconpw.' };
    }
    const [password, targetInfo] = await Promise.all([
      backups.readRconPassword({ view: location.view, child: location.child }),
      inspectContainerRconTargets(dockerSocketPath, id),
    ]);
    if (!targetInfo.running || targetInfo.targets.length === 0) {
      return { available: false, reason: 'No private loopback or Docker bridge RCON endpoint is available.' };
    }
    const statusResult = await runRconStatus({
      targets: targetInfo.targets,
      password,
      timeoutMs: rconTimeoutMs,
    });
    return { available: true, ...statusResult };
  }
  async function announceRconForServer(id, evaluation, message) {
    if (!rconIsEnabled) return;
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!location) return;
    const [password, targetInfo] = await Promise.all([
      backups.readRconPassword({ view: location.view, child: location.child }),
      inspectContainerRconTargets(dockerSocketPath, id),
    ]);
    if (!targetInfo.running || targetInfo.targets.length === 0) return;
    const sanitized = sanitizeRconAnnouncement(message);
    await runRconCommand({
      targets: targetInfo.targets,
      password,
      command: sanitized.wireMessage,
      timeoutMs: rconTimeoutMs,
    });
  }
  const lifecycle = new LifecycleController({
    socketPath: dockerSocketPath, journalPath: operationsFilePath, evaluate, stopTimeoutSeconds, requestMarginMs, settleMs,
    backups, configTemplates, retentionPolicies, modLibrary, registrations, updatePolicies, nowFn,
    configuration: (server) => inspectSaveFolderConfiguration(dockerSocketPath, server, { requireDefaultConfigFiles: true }).catch(() => null),
    restoreProfile: (server) => inspectUpstreamRestoreProfile(dockerSocketPath, server, { requireDefaultConfigFiles: true }).catch(() => null),
    inspectUnregisteredServer,
    fetchReleasesFn,
    checkRconPlayersFn: checkRconPlayersForServer,
    announceRconFn: announceRconForServer,
    worldGenLimits: worldGenLimitOverrides, worldGenHooks, statfsFn,
    upgradePollMs, upgradeNoHealthcheckWaitMs, upgradeHealthTimeoutMsOverride,
  });

  async function checkServerUpdate(id, { channelOverride = null } = {}) {
    const evalResult = await evaluate(id);
    if (!evalResult.registration) {
      throw new UpdateError('Only explicitly adopted servers support update checks.', 404);
    }
    if (!evalResult.server) {
      throw new UpdateError('The registered container is missing.', 409);
    }
    const state = await updatePolicies.getServerState(id);
    const channel = channelOverride ?? state.policy.channel;
    const releases = await checkLatestReleases({ fetchReleasesFn, nowFn });

    let localImage = null;
    const candidateTag = channel === 'latest'
      ? 'factoriotools/factorio:latest'
      : (channel === 'stable' ? 'factoriotools/factorio:stable' : evalResult.server.image);
    for (const ref of [...new Set([candidateTag, evalResult.server.image].filter(Boolean))]) {
      try {
        const inspected = await inspectImage(dockerSocketPath, ref);
        localImage = { ...inspected, imageRef: ref };
        break;
      } catch {
        // Image reference not pulled locally.
      }
    }

    const resolved = resolveTargetForChannel({
      server: evalResult.server,
      channel,
      releases,
      localImage,
    });

    if (resolved.targetImage && (!localImage || localImage.imageRef !== resolved.targetImage)) {
      try {
        const targetInspected = await inspectImage(dockerSocketPath, resolved.targetImage);
        resolved.targetImageId = targetInspected.id;
      } catch {
        // Target image has not been pulled yet.
      }
    }

    let modCompatibilityWarnings = [];
    const location = dataDirectoryFor(evalResult.server, evalResult.ownershipContext);
    if (location && evalResult.ownership?.status === 'verified' && !evalResult.ownership.conflicts.length && !evalResult.drift.length) {
      try {
        const modsInfo = await backups.inspectServerMods({
          view: location.view,
          child: location.child,
          serverVersion: resolved.targetVersion ?? evalResult.server.version,
          modLibrary,
        });
        modCompatibilityWarnings = [
          ...(modsInfo.compatibilityWarnings ?? []),
          ...(modsInfo.dependencyWarnings ?? []),
        ];
      } catch {
        // Best-effort mod compatibility preview during check; previewUpgrade enforces strictly.
      }
    }

    const checkedAt = nowFn().toISOString();
    const checkResult = {
      serverId: id,
      checkedAt,
      channel,
      currentVersion: evalResult.server.version ?? null,
      currentImage: evalResult.server.image,
      currentImageId: evalResult.server.imageId,
      targetVersion: resolved.targetVersion,
      targetImage: resolved.targetImage,
      targetImageId: resolved.targetImageId,
      updateAvailable: resolved.updateAvailable,
      source: resolved.source,
      reason: resolved.reason,
      releases: {
        stable: releases.stable,
        experimental: releases.experimental,
        error: releases.error,
      },
      modCompatibilityWarnings,
      error: releases.error,
    };
    return updatePolicies.recordCheckResult(id, checkResult);
  }

  let runningUpdateTick = false;
  async function runScheduledUpdateChecks() {
    if (runningUpdateTick) return;
    runningUpdateTick = true;
    try {
      const [adopted, allStates, opRecords] = await Promise.all([
        registrations.list().catch(() => []),
        updatePolicies.listAll().catch(() => ({})),
        lifecycle.records().catch(() => ({ get: () => null })),
      ]);
      const nowMs = nowFn().getTime();
      for (const reg of adopted) {
        let entry = allStates[reg.id] ?? {
          policy: { ...defaultUpdatePolicy },
          failedVersions: [],
          lastCheckedAt: null,
          lastCheck: null,
        };
        if (!entry.policy.autoCheckEnabled) continue;

        const lastMs = entry.lastCheckedAt ? Date.parse(entry.lastCheckedAt) : Number.NaN;
        const intervalMs = entry.policy.checkIntervalMinutes * 60_000;
        const isDue = !Number.isFinite(lastMs) || (nowMs - lastMs) >= intervalMs;
        if (isDue) {
          try {
            entry = await checkServerUpdate(reg.id);
          } catch {
            continue;
          }
        }

        if (!entry.policy.autoUpgradeEnabled || entry.policy.channel === 'pinned') continue;
        if (!entry.lastCheck?.updateAvailable || !entry.lastCheck.targetImage) continue;

        const targetVer = entry.lastCheck.targetVersion;
        const targetImg = entry.lastCheck.targetImage;
        const targetImgId = entry.lastCheck.targetImageId;
        if ((targetVer && entry.failedVersions.includes(targetVer))
          || (targetImg && entry.failedVersions.includes(targetImg))
          || (targetImgId && entry.failedVersions.includes(targetImgId))) {
          continue;
        }
        if (entry.lastCheck.modCompatibilityWarnings?.some((w) => w.status === 'incompatible')) {
          continue;
        }
        if (lifecycle.isDataMutationActive()) continue;

        let evaluation;
        try {
          evaluation = await evaluate(reg.id);
        } catch {
          continue;
        }
        if (!evaluation.registration || !evaluation.server) continue;
        const lc = lifecycleFor(evaluation, opRecords.get(reg.id), opRecords.error);
        if (!lc.upgrade.available) continue;

        if (evaluation.server.state === 'running' && entry.policy.requireZeroPlayers) {
          const rcon = await checkRconPlayersForServer(reg.id, evaluation).catch(() => ({ available: false }));
          if (!rcon?.available || rcon.onlineCount !== 0) continue;
        }

        try {
          const preview = await lifecycle.previewUpgrade(reg.id, {
            targetImage: targetImg,
            targetVersion: targetVer,
          });
          if (preview.failedVersionBlocked) continue;
          if (preview.modCompatibilityWarnings?.some((w) => w.status === 'incompatible')) continue;
          await lifecycle.request(reg.id, 'upgrade', {
            token: preview.token,
            previewToken: preview.fingerprint,
            targetImage: preview.targetImage,
            targetVersion: preview.targetVersion,
            confirm: true,
            autoUpgrade: true,
          });
          auditLog.record({
            event: 'server.auto_upgrade',
            actor: 'scheduler',
            method: 'INTERNAL',
            path: `/api/servers/${reg.id}/operations/upgrade`,
            status: 202,
            serverId: reg.id,
            detail: `Auto-upgrade started to ${preview.targetVersion ?? preview.targetImage}`,
          });
        } catch {
          // Safe fail-closed skip until next interval.
        }
      }
    } finally {
      runningUpdateTick = false;
    }
  }
  const server = createServer(async (request, response) => {
    const rawUrl = request.url ?? '';
    const queryIndex = rawUrl.indexOf('?');
    const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    const isApi = pathname.startsWith('/api/');
    const isHtml = isSpaRoute(pathname) && request.method === 'GET';
    const baseHeaders = securityHeaders({ isApi, isHtml });
    const originalWriteHead = response.writeHead.bind(response);
    response.writeHead = (statusCode, statusMessage, headersArg) => {
      let message = statusMessage;
      let headers = headersArg;
      if (statusMessage && typeof statusMessage === 'object') {
        headers = statusMessage;
        message = undefined;
      }
      const merged = { ...baseHeaders, ...(headers ?? {}) };
      return message === undefined
        ? originalWriteHead(statusCode, merged)
        : originalWriteHead(statusCode, message, merged);
    };

    if (pathname === '/api/auth/status') {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      const session = authManager.getSession(request);
      json(response, 200, {
        enabled: authManager.enabled,
        authenticated: authManager.enabled ? Boolean(session) : false,
        csrfToken: session ? session.csrfToken : null,
        warning: authManager.enabled
          ? null
          : 'Operator authentication is disabled (unauthenticated local mode). Restrict access to loopback or a trusted private network.',
      });
      return;
    }

    if (pathname === '/api/auth/login') {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (!authManager.enabled) {
        request.resume();
        json(response, 400, { error: 'Operator authentication is not enabled.' });
        return;
      }
      if (!isSameOriginRequest(request)) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        auditLog.record({
          event: 'auth.csrf_rejected',
          actor: 'anonymous',
          method: 'POST',
          path: '/api/auth/login',
          status: 403,
        });
        json(response, 403, { error: 'Cross-origin login requests are not accepted.' }, headers);
        return;
      }
      if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        json(response, 400, { error: 'Login requests must be JSON.' }, headers);
        return;
      }
      const remoteIp = request.socket?.remoteAddress || 'unknown';
      const rate = authManager.checkLoginRateLimit(remoteIp);
      if (!rate.allowed) {
        const headers = {
          'Retry-After': String(rate.retryAfterSeconds),
          ...(request.complete ? {} : { Connection: 'close' }),
        };
        request.resume();
        auditLog.record({
          event: 'auth.login.rate_limited',
          actor: 'anonymous',
          method: 'POST',
          path: '/api/auth/login',
          status: 429,
          detail: `Rate limited (${rate.scope}).`,
        });
        json(response, 429, { error: 'Too many failed login attempts; retry later.' }, headers);
        return;
      }
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 2048) {
            const headers = request.complete ? {} : { Connection: 'close' };
            request.resume();
            json(response, 413, { error: 'Login request body is too large.' }, headers);
            return;
          }
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.password !== 'string') {
          json(response, 400, { error: 'Login requires a JSON object with a "password" string.' });
          return;
        }
        if (!authManager.verifyCredentials(body.password)) {
          authManager.recordLoginFailure(remoteIp);
          auditLog.record({
            event: 'auth.login.failed',
            actor: 'anonymous',
            method: 'POST',
            path: '/api/auth/login',
            status: 401,
          });
          json(response, 401, { error: 'Invalid credentials.' });
          return;
        }
        authManager.clearIpFailures(remoteIp);
        const { rawToken, session } = authManager.createSession();
        auditLog.record({
          event: 'auth.login.succeeded',
          actor: `session:${session.fingerprint}`,
          method: 'POST',
          path: '/api/auth/login',
          status: 200,
        });
        json(response, 200, {
          authenticated: true,
          csrfToken: session.csrfToken,
        }, { 'Set-Cookie': authManager.sessionCookieHeader(rawToken, request) });
      } catch (error) {
        console.error('Login failed:', error.message);
        if (!response.destroyed) json(response, 500, { error: 'Login failed.' });
      }
      return;
    }

    if (pathname === '/api/auth/logout') {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (!isSameOriginRequest(request)) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        auditLog.record({
          event: 'auth.csrf_rejected',
          actor: 'anonymous',
          method: 'POST',
          path: '/api/auth/logout',
          status: 403,
        });
        json(response, 403, { error: 'Cross-origin logout requests are not accepted.' }, headers);
        return;
      }
      request.resume();
      if (!authManager.enabled) {
        json(response, 200, { authenticated: false });
        return;
      }
      const session = authManager.getSession(request);
      if (session) {
        if (!authManager.verifyCsrfToken(request, session)) {
          auditLog.record({
            event: 'auth.csrf_rejected',
            actor: `session:${session.fingerprint}`,
            method: 'POST',
            path: '/api/auth/logout',
            status: 403,
          });
          json(response, 403, { error: 'Missing or invalid CSRF token.' });
          return;
        }
        authManager.destroySession(session);
        auditLog.record({
          event: 'auth.logout',
          actor: `session:${session.fingerprint}`,
          method: 'POST',
          path: '/api/auth/logout',
          status: 200,
        });
      }
      json(response, 200, { authenticated: false }, { 'Set-Cookie': authManager.clearCookieHeader(request) });
      return;
    }

    let activeSession = null;
    if (isApi) {
      if (authManager.enabled) {
        activeSession = authManager.getSession(request);
        if (!activeSession) {
          const headers = request.complete ? {} : { Connection: 'close' };
          request.resume();
          json(response, 401, { error: 'Authentication required.' }, headers);
          return;
        }
      }
      const isMutating = ['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method);
      if (isMutating) {
        const actor = activeSession ? `session:${activeSession.fingerprint}` : 'unauthenticated-local';
        if (!isSameOriginRequest(request)) {
          const headers = request.complete ? {} : { Connection: 'close' };
          request.resume();
          auditLog.record({
            event: 'auth.csrf_rejected',
            actor,
            method: request.method,
            path: pathname,
            status: 403,
            serverId: extractServerIdFromPath(pathname),
          });
          json(response, 403, { error: 'Cross-origin requests are not accepted.' }, headers);
          return;
        }
        if (authManager.enabled && !authManager.verifyCsrfToken(request, activeSession)) {
          const headers = request.complete ? {} : { Connection: 'close' };
          request.resume();
          auditLog.record({
            event: 'auth.csrf_rejected',
            actor,
            method: request.method,
            path: pathname,
            status: 403,
            serverId: extractServerIdFromPath(pathname),
          });
          json(response, 403, { error: 'Missing or invalid CSRF token.' }, headers);
          return;
        }
        response.once('finish', () => {
          auditLog.record({
            event: classifyAuditEvent(request.method, pathname),
            actor,
            method: request.method,
            path: pathname,
            status: response.statusCode,
            serverId: extractServerIdFromPath(pathname),
          });
        });
      }
    }

    if (pathname === '/api/audit') {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      let limit = 50;
      if (queryIndex !== -1) {
        const params = new URLSearchParams(rawUrl.slice(queryIndex + 1));
        const limitParam = params.get('limit');
        if (limitParam !== null) {
          if (!/^\d+$/.test(limitParam)) {
            json(response, 400, { error: 'Audit limit must be a positive integer.' });
            return;
          }
          limit = Number(limitParam);
        }
      }
      try {
        json(response, 200, await auditLog.readRecent(limit));
      } catch (error) {
        console.error('Audit log read failed:', error.message);
        json(response, 503, { error: 'Audit log could not be read.' });
      }
      return;
    }

    if (pathname === '/api/server-templates' || pathname === '/api/server-templates/defaults') {
      if (!['GET', 'PUT'].includes(request.method)) {
        response.writeHead(405, { Allow: 'GET, PUT', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (request.method === 'GET') {
        try {
          const [loaded, defaults, dockerHost] = await Promise.all([
            loadTraefikTemplate(traefikTemplateFilePath),
            serverTemplates.getDefaults(),
            readDockerHostInfo(dockerSocketPath),
          ]);
          json(response, 200, {
            templateSource: loaded.source,
            traefikTemplate: loaded.template,
            defaults,
            dockerHost,
            dedicatedDataEnabled: Boolean(dataView),
          });
        } catch (error) {
          const known = error instanceof ServerCreationError;
          if (!known) console.error('Server template load failed:', error.message);
          json(response, known ? error.statusCode : 503, {
            error: known ? error.message : 'Server templates could not be loaded.',
          });
        }
        return;
      }
      try {
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new ServerCreationError('Server template update requests must be JSON.', 400);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 32 * 1024) throw new ServerCreationError('Server template request body is too large.', 413);
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ServerCreationError('Server template update requires a JSON object body.', 400);
        }
        const defaults = await serverTemplates.saveDefaults(body, nowFn());
        json(response, 200, { defaults });
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof ServerCreationError;
        if (!known) console.error('Server template save failed:', error.message);
        if (!response.destroyed) json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Server template defaults could not be saved.',
        }, headers);
      }
      return;
    }

    if (pathname === '/api/servers/create-preview' || pathname === '/api/servers/create') {
      const isCreate = pathname === '/api/servers/create';
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (isCreate && creatingServer) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        json(response, 503, { error: 'Another server creation is already in progress; retry shortly.' }, headers);
        return;
      }
      if (isCreate) creatingServer = true;
      let createdDir = null;
      try {
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new ServerCreationError('Server creation requests must be JSON.', 400);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 32 * 1024) throw new ServerCreationError('Server creation request body is too large.', 413);
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ServerCreationError('Server creation requires a JSON object body.', 400);
        }

        const [loaded, savedDefaults] = await Promise.all([
          loadTraefikTemplate(traefikTemplateFilePath),
          serverTemplates.getDefaults(),
        ]);
        const spec = validateCreateServerRequest(body, savedDefaults);

        let inv = null;
        let storedRegistrations = [];
        const warnings = [];
        try {
          [inv, storedRegistrations] = await Promise.all([inventory(), registrations.list()]);
        } catch (error) {
          if (isCreate) {
            throw new ServerCreationError(`Docker inventory or registration state is unavailable: ${error.message}`, 503);
          }
          warnings.push(`Live Docker conflict checks were skipped (${error.message}).`);
        }

        const hostRoot = inv?.ownershipContext ? hostDataRootFor(inv.ownershipContext) : null;
        const uid = typeof process.geteuid === 'function' ? process.geteuid() : null;
        const gid = typeof process.getegid === 'function' ? process.getegid() : null;
        const plan = buildServerContainerPlan(spec, {
          template: loaded.template,
          hostRoot,
          uid: uid && uid > 0 ? uid : null,
          gid: gid !== null ? gid : null,
        });

        const conflicts = await checkServerCreationConflicts(plan, {
          view: dataView,
          hostRoot,
          selfId: inv?.ownershipContext?.self?.Id ?? null,
          containers: inv?.containers ?? [],
          networkProfiles: inv?.networkProfiles ?? new Map(),
          registrations: storedRegistrations,
        });
        const composeYaml = renderFactorioCompose(plan);

        if (!isCreate) {
          if (!dataView) {
            warnings.push('Dedicated data mode (DEDICATED_DATA_ENABLED=1) is not active; you can use the generated Compose snippet directly, or enable dedicated data mode to create servers from the UI.');
          } else if (!hostRoot) {
            warnings.push('Host data root could not be verified from manager self-inspection; UI container creation will be blocked until verified.');
          }
          json(response, 200, {
            valid: conflicts.length === 0,
            canCreateDirectly: Boolean(dataView && hostRoot && uid && uid > 0 && conflicts.length === 0),
            plan,
            conflicts,
            warnings,
            composeYaml,
          });
          return;
        }

        if (!dataView) {
          throw new ServerCreationError('Server creation requires dedicated data mode (DEDICATED_DATA_ENABLED=1).', 409);
        }
        if (!hostRoot) {
          throw new ServerCreationError('Server creation requires a verified host data root from manager self-inspection.', 409);
        }
        if (!uid || uid === 0) {
          throw new ServerCreationError('Server creation requires a non-root manager UID.', 409);
        }
        if (conflicts.length > 0) {
          throw new ServerCreationError(`Cannot create server due to conflict(s): ${conflicts.join(' ')}`, 409);
        }

        createdDir = await createServerDirectories(dataView, plan.name);
        let created;
        try {
          created = await createManagedFactorioContainer(dockerSocketPath, {
            containerName: plan.containerName,
            image: plan.image,
            hostFactorioDir: `${hostRoot}/${plan.name}`,
            user: `${uid}:${gid}`,
            env: plan.env,
            exposedPorts: plan.exposedPorts,
            portBindings: plan.portBindings,
            labels: plan.labels,
            networkMode: plan.networkMode,
          });
        } catch (error) {
          await cleanupServerDirectories(createdDir);
          createdDir = null;
          throw error;
        }
        createdDir = null;

        if (spec.saveAsDefault) {
          await serverTemplates.saveDefaults({
            image: spec.image,
            saveMode: spec.saveMode,
            saveName: spec.saveName ?? savedDefaults.saveName ?? 'world',
            generateNewSave: spec.generateNewSave,
            rconEnabled: spec.rconEnabled,
            networkMode: spec.networkMode,
            traefikEnabled: spec.traefikEnabled,
            autoAdopt: spec.autoAdopt,
            traefik: {
              domain: spec.traefik.domain,
              network: spec.traefik.network,
              udpEntrypointPrefix: spec.traefik.udpEntrypointPrefix,
              routerNameTemplate: spec.traefik.routerNameTemplate,
              serviceNameTemplate: spec.traefik.serviceNameTemplate,
              extraLabels: spec.traefik.extraLabels,
            },
          }, nowFn());
        }

        let adopted = false;
        let registration = null;
        if (spec.autoAdopt) {
          try {
            const afterInv = await inventory();
            const createdServer = afterInv.servers.find((item) => item.id === created.id);
            if (createdServer) {
              const ownership = await ownershipFor(createdServer, afterInv.containers, afterInv.ownershipContext);
              const networking = buildServerNetworking(createdServer, afterInv.containers, afterInv.networkProfiles, { dockerHost: afterInv.dockerHost });
              if (!ownership.conflicts.length && !networking.conflicts.length) {
                registration = await registrations.adopt({
                  ...createdServer,
                  mappingFingerprint: ownership.mappingFingerprint,
                });
                adopted = true;
              } else {
                warnings.push('Container created stopped, but automatic adoption was skipped due to ownership or port conflicts.');
              }
            } else {
              warnings.push('Container created stopped, but was not immediately returned by Docker discovery for auto-adoption.');
            }
          } catch (adoptError) {
            warnings.push(`Container created stopped, but automatic adoption failed: ${adoptError.message}`);
          }
        }

        json(response, 201, {
          containerId: created.id,
          name: plan.name,
          containerName: plan.containerName,
          state: 'created',
          imagePulled: Boolean(created.imagePulled),
          adopted,
          registration,
          plan,
          composeYaml,
          warnings,
          message: 'Factorio server container created in stopped state. Review configuration or start it when ready.',
        });
      } catch (error) {
        if (createdDir) await cleanupServerDirectories(createdDir);
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof ServerCreationError || error instanceof DockerControlError || error instanceof RegistrationError;
        if (!known) console.error('Server creation failed:', error.message);
        const statusCode = error instanceof ServerCreationError || error instanceof RegistrationError
          ? error.statusCode
          : (error instanceof DockerControlError && error.status >= 400 && error.status < 500 ? error.status : 503);
        if (!response.destroyed) json(response, known ? statusCode : 503, {
          error: known ? error.message : 'Server creation failed.',
        }, headers);
      } finally {
        if (isCreate) creatingServer = false;
      }
      return;
    }

    const uploadDeleteRoute = /^\/api\/servers\/([a-f0-9]{64})\/uploads\/((?:incomplete-)?[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.exec(pathname);
    if (uploadDeleteRoute) {
      if (request.method !== 'DELETE') {
        response.writeHead(405, { Allow: 'DELETE', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      request.resume();
      try {
        const origin = request.headers.origin;
        if (origin && (() => { try { return new URL(origin).host; } catch { return null; } })() !== request.headers.host) {
          throw new UploadError('Cross-origin upload delete requests are not accepted.', 403);
        }
        const [, serverId, uploadId] = uploadDeleteRoute;
        const before = await evaluate(serverId);
        if (!before.registration || !before.server) {
          throw new UploadError('The adopted container is missing.', 404);
        }
        if (before.ownership.status !== 'verified' || before.ownership.conflicts.length || before.drift.length) {
          throw new UploadError('The data mapping or ownership is not verified.');
        }
        const location = dataDirectoryFor(before.server, before.ownershipContext);
        if (!location) {
          throw new UploadError('The verified data mapping is unavailable.');
        }
        const currentOp = await lifecycle.current(serverId);
        if (currentOp?.status === 'running') {
          throw new UploadError('Cannot delete staged uploads while an operation is running for this server.');
        }
        if (currentOp?.selection && !currentOp.selection.hasStarted && currentOp.selection.uploadId === uploadId) {
          throw new UploadError('Cannot delete the pending selected upload before the server starts with it.');
        }
        json(response, 200, await deleteUpload(location.view, serverId, uploadId));
      } catch (error) {
        const known = error instanceof UploadError || error instanceof OperationError;
        if (!known) console.error('Upload deletion failed:', error.message);
        json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Staged upload could not be deleted.',
        });
      }
      return;
    }

    const selectionPreview = /^\/api\/servers\/([a-f0-9]{64})\/uploads\/([a-f0-9-]{36})\/selection-preview$/.exec(request.url ?? '');
    const selectionReview = /^\/api\/servers\/([a-f0-9]{64})\/selection-review$/.exec(request.url ?? '');
    if (selectionPreview || selectionReview) {
      if (selectionPreview ? request.method !== 'GET' : !['GET', 'POST'].includes(request.method)) {
        response.writeHead(405, { Allow: selectionPreview ? 'GET' : 'GET, POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeRecoveryPreviews >= 1) {
        json(response, 503, { error: 'Another recovery or selection preview is running; retry shortly.' });
        return;
      }
      activeRecoveryPreviews++;
      try {
        if (selectionPreview) {
          json(response, 200, await lifecycle.previewSelection(selectionPreview[1], selectionPreview[2]));
        } else if (request.method === 'GET') {
          json(response, 200, await lifecycle.previewSelectionReview(selectionReview[1]));
        } else {
          const origin = request.headers.origin;
          if (origin && (() => { try { return new URL(origin).host; } catch { return null; } })() !== request.headers.host) {
            throw new OperationError('Cross-origin selection reviews are not accepted.', 403);
          }
          if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
            throw new OperationError('Selection reviews must be JSON.', 400);
          }
          const chunks = [];
          let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > 2048) throw new OperationError('Selection review body is too large.', 413);
            chunks.push(chunk);
          }
          let body;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new OperationError('Selection review needs a JSON object.', 400);
          json(response, 200, { operation: await lifecycle.confirmSelectionReview(selectionReview[1], body) });
        }
      } catch (error) {
        const headers = request.method === 'POST' && !request.complete ? { Connection: 'close' } : {};
        if (request.method === 'POST') request.resume();
        const known = error instanceof OperationError || error instanceof BackupError;
        if (!known) console.error('Selection preview or review failed:', error.message);
        if (!response.destroyed) json(response, known ? error.statusCode : 503, { error: known ? error.message : 'Selection review is unavailable; no data was changed.' }, headers);
      } finally { activeRecoveryPreviews--; }
      return;
    }

    const upload = /^\/api\/servers\/([a-f0-9]{64})\/uploads$/.exec(request.url ?? '');
    if (upload) {
      if (request.method === 'GET') {
        if (activeUploadLists >= 2) {
          json(response, 503, { error: 'Too many upload list requests; retry shortly.' });
          return;
        }
        activeUploadLists++;
        try {
          const before = await evaluate(upload[1]);
          if (!before.registration || !before.server) throw new UploadError('The adopted container is missing.', 404);
          if (before.ownership.status !== 'verified' || before.ownership.conflicts.length || before.drift.length) {
            throw new UploadError('The data mapping or ownership is not verified.');
          }
          const location = dataDirectoryFor(before.server, before.ownershipContext);
          if (!location) throw new UploadError('The verified data mapping is unavailable.');
          const result = await listUploads(location.view, upload[1]);
          const after = await evaluate(upload[1]);
          const afterLocation = after.server && dataDirectoryFor(after.server, after.ownershipContext);
          if (!after.registration || !after.server || after.ownership.status !== 'verified'
            || after.ownership.conflicts.length || after.drift.length || !afterLocation
            || afterLocation.view !== location.view || afterLocation.child !== location.child
            || JSON.stringify(after.registration) !== JSON.stringify(before.registration)) {
            throw new UploadError('The data mapping or ownership changed during upload listing.');
          }
          json(response, 200, result);
        } catch (error) {
          const known = error instanceof UploadError;
          if (!known) console.error('Upload listing failed:', error.message);
          json(response, known ? error.statusCode : 503, { error: known ? error.message : 'Uploads could not be listed.' });
        } finally { activeUploadLists--; }
        return;
      }
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'GET, POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeUploads) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        json(response, 503, { error: 'Another upload is in progress; retry shortly.' }, headers);
        return;
      }
      activeUploads++;
      try {
        const origin = request.headers.origin;
        if (origin && (() => { try { return new URL(origin).host; } catch { return null; } })() !== request.headers.host) {
          throw new UploadError('Cross-origin upload requests are not accepted.', 403);
        }
        if (request.headers['content-type'] !== 'application/octet-stream') {
          throw new UploadError('Uploads must use application/octet-stream.', 400);
        }
        const name = request.headers['x-save-name'];
        if (!validUploadName(name)) throw new UploadError('Upload name must be a simple ZIP filename.', 400);
        const length = request.headers['content-length'];
        if (length !== undefined && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))
          || Number(length) > uploadMaxBytes)) throw new UploadError('Upload exceeds the size limit.', 413);
        const before = await evaluate(upload[1]);
        if (!before.registration || !before.server) throw new UploadError('The adopted container is missing.', 404);
        const records = await lifecycle.records();
        const available = lifecycleFor(before, records.get(upload[1]), records.error).backup;
        if (!available.available) throw new UploadError(available.reason);
        const location = dataDirectoryFor(before.server, before.ownershipContext);
        const configuration = await inspectSaveFolderConfiguration(dockerSocketPath, before.server, { requireDefaultConfigFiles: true });
        if (!location || !configuration) throw new UploadError('The data mapping or upstream configuration is unsupported.');
        const recheck = async () => {
          const after = await evaluate(upload[1]);
          const latest = await lifecycle.records();
          const afterLocation = after.server && dataDirectoryFor(after.server, after.ownershipContext);
          if (!after.registration || !after.server || !lifecycleFor(after, latest.get(upload[1]), latest.error).backup.available
            || JSON.stringify(after.server) !== JSON.stringify(before.server)
            || JSON.stringify(after.registration) !== JSON.stringify(before.registration)
            || !afterLocation || afterLocation.view !== location.view || afterLocation.child !== location.child
            || await inspectSaveFolderConfiguration(dockerSocketPath, after.server, { requireDefaultConfigFiles: true }) !== configuration) {
            throw new UploadError('The stopped server, ownership or configuration changed during upload.');
          }
        };
        const result = await stageUpload({ view: location.view, serverId: upload[1], name, stream: request, recheck });
        json(response, 201, { upload: result, message: 'Archive staged only; no live save or next-start selection was changed.' });
      } catch (error) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        const known = error instanceof UploadError;
        if (!known) console.error('Upload failed:', error.message);
        if (!response.destroyed) json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Upload failed; no live save was changed.',
        }, headers);
      } finally {
        activeUploads--;
      }
      return;
    }

    const restorePreview = /^\/api\/servers\/([a-f0-9]{64})\/backups\/([0-9]{8}T[0-9]{6}Z-[a-f0-9]{16})\/restore-preview$/.exec(request.url ?? '');
    if (restorePreview) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeRecoveryPreviews >= 1) {
        json(response, 503, { error: 'A restore or rollback preview is already running; retry shortly.' });
        return;
      }
      activeRecoveryPreviews++;
      try {
        json(response, 200, await lifecycle.previewRestore(restorePreview[1], restorePreview[2]));
      } catch (error) {
        const known = error instanceof OperationError || error instanceof BackupError;
        if (!known) console.error('Restore preview failed:', error.message);
        json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Restore preview is unavailable; no data was changed.',
        });
      } finally {
        activeRecoveryPreviews--;
      }
      return;
    }

    const rollbackPreview = /^\/api\/servers\/([a-f0-9]{64})\/operations\/([a-f0-9-]{36})\/rollback-preview$/.exec(request.url ?? '');
    if (rollbackPreview) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeRecoveryPreviews >= 1) {
        json(response, 503, { error: 'A restore or rollback preview is already running; retry shortly.' });
        return;
      }
      activeRecoveryPreviews++;
      try {
        json(response, 200, await lifecycle.previewRollback(rollbackPreview[1], rollbackPreview[2]));
      } catch (error) {
        const known = error instanceof OperationError || error instanceof BackupError;
        if (!known) console.error('Rollback preview failed:', error.message);
        json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Rollback preview is unavailable; no data was changed.',
        });
      } finally {
        activeRecoveryPreviews--;
      }
      return;
    }

    if (request.url === '/api/config/templates') {
      if (request.method === 'GET') {
        try {
          json(response, 200, { templates: await configTemplates.listTemplates() });
        } catch (error) {
          const known = error instanceof ConfigTemplateError;
          if (!known) console.error('Template listing failed:', error.message);
          json(response, known ? error.statusCode : 503, { error: known ? error.message : 'Templates could not be listed.' });
        }
        return;
      }
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'GET, POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      try {
        const origin = request.headers.origin;
        if (origin && (() => { try { return new URL(origin).host; } catch { return null; } })() !== request.headers.host) {
          throw new ConfigTemplateError('Cross-origin template requests are not accepted.', 403);
        }
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new ConfigTemplateError('Template import requests must be JSON.', 400);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 320 * 1024) throw new ConfigTemplateError('Template import request body is too large.', 413);
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ConfigTemplateError('Template import requires a JSON object body.', 400);
        }
        const template = await configTemplates.importTemplate(body);
        json(response, 201, { template });
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof ConfigTemplateError;
        if (!known) console.error('Template import failed:', error.message);
        if (!response.destroyed) json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Template could not be imported.',
        }, headers);
      }
      return;
    }

    const templateDelete = /^\/api\/config\/templates\/([a-f0-9-]{36})$/.exec(request.url ?? '');
    if (templateDelete) {
      if (request.method !== 'DELETE') {
        response.writeHead(405, { Allow: 'DELETE', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      try {
        const origin = request.headers.origin;
        if (origin && (() => { try { return new URL(origin).host; } catch { return null; } })() !== request.headers.host) {
          throw new ConfigTemplateError('Cross-origin template deletion requests are not accepted.', 403);
        }
        json(response, 200, await configTemplates.deleteTemplate(templateDelete[1]));
      } catch (error) {
        const known = error instanceof ConfigTemplateError;
        if (!known) console.error('Template deletion failed:', error.message);
        json(response, known ? error.statusCode : 503, { error: known ? error.message : 'Template could not be deleted.' });
      }
      return;
    }

    const serverOverrides = /^\/api\/servers\/([a-f0-9]{64})\/config\/overrides$/.exec(pathname);
    if (serverOverrides) {
      if (!['GET', 'PUT', 'DELETE'].includes(request.method)) {
        response.writeHead(405, { Allow: 'GET, PUT, DELETE', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      try {
        const stored = await registrations.list();
        if (!stored.some((item) => item.id === serverOverrides[1])) {
          throw new ConfigTemplateError('Only explicitly adopted servers have configuration overrides.', 404);
        }
        if (request.method === 'GET') {
          json(response, 200, { overrides: await configTemplates.getServerOverrides(serverOverrides[1]) });
          return;
        }
        const origin = request.headers.origin;
        if (origin && (() => { try { return new URL(origin).host; } catch { return null; } })() !== request.headers.host) {
          throw new ConfigTemplateError('Cross-origin override requests are not accepted.', 403);
        }
        if (request.method === 'DELETE') {
          request.resume();
          const targetFile = new URL(rawUrl, 'http://localhost').searchParams.get('targetFile') || '';
          json(response, 200, await configTemplates.deleteServerOverrides(serverOverrides[1], targetFile));
          return;
        }
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new ConfigTemplateError('Override requests must be JSON.', 400);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 80 * 1024) throw new ConfigTemplateError('Override request body is too large.', 413);
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ConfigTemplateError('Override request requires a JSON object body.', 400);
        }
        const override = await configTemplates.setServerOverrides(serverOverrides[1], body);
        json(response, 200, { override });
      } catch (error) {
        const headers = request.method === 'PUT' && !request.complete ? { Connection: 'close' } : {};
        if (request.method === 'PUT') request.resume();
        const known = error instanceof ConfigTemplateError || error instanceof RegistrationError;
        if (!known) console.error('Server overrides failed:', error.message);
        if (!response.destroyed) json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Server overrides could not be accessed.',
        }, headers);
      }
      return;
    }

    const configDefaults = /^\/api\/servers\/([a-f0-9]{64})\/config\/defaults$/.exec(pathname);
    if (configDefaults) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      try {
        const targetFile = new URL(rawUrl, 'http://localhost').searchParams.get('targetFile') || 'server-settings.json';
        json(response, 200, await lifecycle.readConfigDefaults(configDefaults[1], targetFile));
      } catch (error) {
        const known = error instanceof OperationError || error instanceof BackupError || error instanceof ConfigTemplateError;
        if (!known) console.error('Default config read failed:', error.message);
        json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Default configuration could not be read.',
        });
      }
      return;
    }

    const serverHistory = /^\/api\/servers\/([a-f0-9]{64})\/history$/.exec(pathname);
    if (serverHistory) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      try {
        const audit = await auditLog.readRecent(200).catch(() => ({ entries: [] }));
        json(response, 200, await lifecycle.readServerHistory(serverHistory[1], { auditEntries: audit.entries || [] }));
      } catch (error) {
        const known = error instanceof OperationError || error instanceof BackupError;
        if (!known) console.error('Server history read failed:', error.message);
        json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Server history could not be read.',
        });
      }
      return;
    }

    const configCurrent = /^\/api\/servers\/([a-f0-9]{64})\/config\/current$/.exec(pathname);
    if (configCurrent) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      try {
        const targetFile = new URL(rawUrl, 'http://localhost').searchParams.get('targetFile') || 'server-settings.json';
        json(response, 200, await lifecycle.readCurrentConfig(configCurrent[1], targetFile));
      } catch (error) {
        const known = error instanceof OperationError || error instanceof BackupError || error instanceof ConfigTemplateError;
        if (!known) console.error('Live config read failed:', error.message);
        json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Live configuration could not be read.',
        });
      }
      return;
    }

    const configPlayerLists = /^\/api\/servers\/([a-f0-9]{64})\/config\/player-lists$/.exec(pathname);
    if (configPlayerLists) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      try {
        json(response, 200, await lifecycle.readPlayerLists(configPlayerLists[1]));
      } catch (error) {
        const known = error instanceof OperationError || error instanceof BackupError || error instanceof ConfigTemplateError;
        if (!known) console.error('Player lists read failed:', error.message);
        json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Player lists could not be read.',
        });
      }
      return;
    }

    const configImportTemplate = /^\/api\/servers\/([a-f0-9]{64})\/config\/import-template$/.exec(pathname);
    if (configImportTemplate) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      try {
        const origin = request.headers.origin;
        if (origin && (() => { try { return new URL(origin).host; } catch { return null; } })() !== request.headers.host) {
          throw new ConfigTemplateError('Cross-origin template import requests are not accepted.', 403);
        }
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new ConfigTemplateError('Template import requests must be JSON.', 400);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 16 * 1024) throw new ConfigTemplateError('Template import request body is too large.', 413);
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ConfigTemplateError('Template import requires a JSON object body.', 400);
        }
        json(response, 201, await lifecycle.importTemplateFromServer(configImportTemplate[1], body));
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof OperationError || error instanceof BackupError || error instanceof ConfigTemplateError;
        if (!known) console.error('Live template import failed:', error.message);
        if (!response.destroyed) json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Template could not be imported from live configuration.',
        }, headers);
      }
      return;
    }

    const configPreview = /^\/api\/servers\/([a-f0-9]{64})\/config\/preview$/.exec(request.url ?? '');
    if (configPreview) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeRecoveryPreviews >= 1) {
        request.resume();
        json(response, 503, { error: 'Another recovery or configuration preview is running; retry shortly.' });
        return;
      }
      activeRecoveryPreviews++;
      try {
        const origin = request.headers.origin;
        if (origin && (() => { try { return new URL(origin).host; } catch { return null; } })() !== request.headers.host) {
          throw new ConfigTemplateError('Cross-origin configuration previews are not accepted.', 403);
        }
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new ConfigTemplateError('Configuration previews must be JSON.', 400);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 80 * 1024) throw new ConfigTemplateError('Configuration preview body is too large.', 413);
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ConfigTemplateError('Configuration preview requires a JSON object body.', 400);
        }
        json(response, 200, await lifecycle.previewConfigApply(configPreview[1], body));
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof OperationError || error instanceof BackupError || error instanceof ConfigTemplateError;
        if (!known) console.error('Configuration preview failed:', error.message);
        if (!response.destroyed) json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Configuration preview is unavailable; no data was changed.',
        }, headers);
      } finally {
        activeRecoveryPreviews--;
      }
      return;
    }

    const retentionPolicyRoute = /^\/api\/servers\/([a-f0-9]{64})\/retention$/.exec(request.url ?? '');
    if (retentionPolicyRoute) {
      if (!['GET', 'PUT'].includes(request.method)) {
        response.writeHead(405, { Allow: 'GET, PUT', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      try {
        const stored = await registrations.list();
        if (!stored.some((item) => item.id === retentionPolicyRoute[1])) {
          throw new RetentionError('Only explicitly adopted servers have backup retention policies.', 404);
        }
        if (request.method === 'GET') {
          const config = await retentionPolicies.getServerConfig(retentionPolicyRoute[1]);
          const disk = dataView ? await backups.diskStatus(dataView, config.policy.lowDiskBytes).catch(() => null) : null;
          json(response, 200, { ...config, defaults: defaultRetentionPolicy, disk });
          return;
        }
        const origin = request.headers.origin;
        if (origin && (() => { try { return new URL(origin).host; } catch { return null; } })() !== request.headers.host) {
          throw new RetentionError('Cross-origin retention policy requests are not accepted.', 403);
        }
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new RetentionError('Retention policy requests must be JSON.', 400);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 8192) throw new RetentionError('Retention policy request body is too large.', 413);
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new RetentionError('Retention policy request requires a JSON object body.', 400);
        }
        const config = await retentionPolicies.setServerPolicy(retentionPolicyRoute[1], body);
        json(response, 200, { ...config, defaults: defaultRetentionPolicy });
      } catch (error) {
        const headers = request.method === 'PUT' && !request.complete ? { Connection: 'close' } : {};
        if (request.method === 'PUT') request.resume();
        const known = error instanceof RetentionError || error instanceof RegistrationError;
        if (!known) console.error('Retention policy request failed:', error.message);
        if (!response.destroyed) json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Retention policy could not be accessed.',
        }, headers);
      }
      return;
    }

    const backupProtectionRoute = /^\/api\/servers\/([a-f0-9]{64})\/backups\/([0-9]{8}T[0-9]{6}Z-[a-f0-9]{16})\/protection$/.exec(request.url ?? '');
    if (backupProtectionRoute) {
      if (request.method !== 'PUT') {
        response.writeHead(405, { Allow: 'PUT', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      try {
        const origin = request.headers.origin;
        if (origin && (() => { try { return new URL(origin).host; } catch { return null; } })() !== request.headers.host) {
          throw new RetentionError('Cross-origin backup protection requests are not accepted.', 403);
        }
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new RetentionError('Backup protection requests must be JSON.', 400);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 2048) throw new RetentionError('Backup protection request body is too large.', 413);
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.protected !== 'boolean') {
          throw new RetentionError('Backup protection requires a JSON object with a boolean "protected" field.', 400);
        }
        const stored = await registrations.list();
        if (!stored.some((item) => item.id === backupProtectionRoute[1])) {
          throw new RetentionError('Only explicitly adopted servers have backups.', 404);
        }
        let manifestProtected = false;
        if (dataView) {
          const info = await backups.inspectBackupProtection(dataView, backupProtectionRoute[1], backupProtectionRoute[2]);
          if (!info.exists) throw new RetentionError('Backup not found.', 404);
          if (info.status !== 'complete') {
            throw new RetentionError('Only complete backups can have their protection flag updated.', 409);
          }
          manifestProtected = info.manifestProtected;
          if (!body.protected && manifestProtected) {
            throw new RetentionError('This backup is protected in its immutable manifest (pre-change or created-protected) and cannot be unprotected.', 409);
          }
        }
        const updated = await retentionPolicies.setBackupProtection(
          backupProtectionRoute[1],
          backupProtectionRoute[2],
          body.protected,
        );
        json(response, 200, { ...updated, manifestProtected });
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof RetentionError || error instanceof BackupError || error instanceof RegistrationError;
        if (!known) console.error('Backup protection update failed:', error.message);
        if (!response.destroyed) json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Backup protection could not be updated.',
        }, headers);
      }
      return;
    }

    const retentionPreviewRoute = /^\/api\/servers\/([a-f0-9]{64})\/backups\/retention-preview$/.exec(request.url ?? '');
    if (retentionPreviewRoute) {
      if (!['GET', 'POST'].includes(request.method)) {
        response.writeHead(405, { Allow: 'GET, POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeRecoveryPreviews >= 1) {
        if (request.method === 'POST') request.resume();
        json(response, 503, { error: 'Another preview is already running; retry shortly.' });
        return;
      }
      activeRecoveryPreviews++;
      try {
        let body = {};
        if (request.method === 'POST') {
          const origin = request.headers.origin;
          if (origin && (() => { try { return new URL(origin).host; } catch { return null; } })() !== request.headers.host) {
            throw new RetentionError('Cross-origin retention preview requests are not accepted.', 403);
          }
          if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
            throw new RetentionError('Retention preview requests must be JSON.', 400);
          }
          const chunks = [];
          let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > 8192) throw new RetentionError('Retention preview request body is too large.', 413);
            chunks.push(chunk);
          }
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          if (raw.length > 0) {
            try { body = JSON.parse(raw); } catch { body = null; }
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
              throw new RetentionError('Retention preview requires a JSON object body.', 400);
            }
          }
        }
        json(response, 200, await lifecycle.previewRetention(retentionPreviewRoute[1], body));
      } catch (error) {
        const headers = request.method === 'POST' && !request.complete ? { Connection: 'close' } : {};
        if (request.method === 'POST') request.resume();
        const known = error instanceof OperationError || error instanceof BackupError || error instanceof RetentionError;
        if (!known) console.error('Retention preview failed:', error.message);
        if (!response.destroyed) json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Retention preview is unavailable; no backups were changed.',
        }, headers);
      } finally {
        activeRecoveryPreviews--;
      }
      return;
    }

    if (pathname === '/api/mods') {
      if (request.method === 'GET') {
        try {
          if (!dataView) throw new ModError('The dedicated data directory is not configured.', 409);
          json(response, 200, { mods: await modLibrary.list(dataView) });
        } catch (error) {
          const known = error instanceof ModError;
          if (!known) console.error('Mod library list failed:', error.message);
          json(response, known ? error.statusCode : 503, { error: known ? error.message : 'Mod library could not be listed.' });
        }
        return;
      }
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'GET, POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeModUploads) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        json(response, 503, { error: 'Another mod upload is in progress; retry shortly.' }, headers);
        return;
      }
      activeModUploads++;
      try {
        if (!dataView) throw new ModError('The dedicated data directory is not configured.', 409);
        const contentType = request.headers['content-type'] ?? '';
        if (!/^(?:application\/octet-stream|application\/zip)(?:;|$)/i.test(contentType)) {
          throw new ModError('Mod uploads must use application/octet-stream or application/zip.', 400);
        }
        const length = request.headers['content-length'];
        if (length !== undefined && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))
          || Number(length) > MOD_MAX_BYTES)) {
          throw new ModError('Mod archive exceeds the upload size limit.', 413);
        }
        const result = await modLibrary.upload({ view: dataView, stream: request });
        json(response, result.deduplicated ? 200 : 201, result);
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof ModError || error instanceof UploadError;
        if (!known) console.error('Mod upload failed:', error.message);
        if (!response.destroyed) {
          json(response, known ? error.statusCode : 503, {
            error: known ? error.message : 'Mod upload failed; the mod library was not modified.',
          }, headers);
        }
      } finally {
        activeModUploads--;
      }
      return;
    }

    const modDeleteRoute = /^\/api\/mods\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (modDeleteRoute) {
      if (request.method !== 'DELETE') {
        response.writeHead(405, { Allow: 'DELETE', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      request.resume();
      try {
        if (!dataView) throw new ModError('The dedicated data directory is not configured.', 409);
        let modName;
        let modVersion;
        try {
          modName = decodeURIComponent(modDeleteRoute[1]);
          modVersion = decodeURIComponent(modDeleteRoute[2]);
        } catch {
          throw new ModError('Invalid mod identifier encoding.', 400);
        }
        if (!validModName(modName) || !validModVersion(modVersion)) {
          throw new ModError('Invalid mod name or version.', 400);
        }
        json(response, 200, await modLibrary.delete({ view: dataView, name: modName, version: modVersion }));
      } catch (error) {
        const known = error instanceof ModError;
        if (!known) console.error('Mod deletion failed:', error.message);
        json(response, known ? error.statusCode : 503, { error: known ? error.message : 'Mod could not be deleted.' });
      }
      return;
    }

    const serverModsRoute = /^\/api\/servers\/([a-f0-9]{64})\/mods$/.exec(pathname);
    if (serverModsRoute) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeModLists >= 2) {
        json(response, 503, { error: 'Too many server mod inspection requests; retry shortly.' });
        return;
      }
      activeModLists++;
      try {
        json(response, 200, await lifecycle.readServerMods(serverModsRoute[1]));
      } catch (error) {
        const known = error instanceof OperationError || error instanceof BackupError || error instanceof ModError;
        if (!known) console.error('Server mods inspection failed:', error.message);
        json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Server mods could not be inspected.',
        });
      } finally {
        activeModLists--;
      }
      return;
    }

    const serverModsPreviewRoute = /^\/api\/servers\/([a-f0-9]{64})\/mods\/preview$/.exec(pathname);
    if (serverModsPreviewRoute) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeRecoveryPreviews >= 1) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        json(response, 503, { error: 'Another preview is already running; retry shortly.' }, headers);
        return;
      }
      activeRecoveryPreviews++;
      try {
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new ModError('Mod preview requests must be JSON.', 400);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 64 * 1024) throw new ModError('Mod preview request body is too large.', 413);
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ModError('Mod preview requires a JSON object body.', 400);
        }
        json(response, 200, await lifecycle.previewModsApply(serverModsPreviewRoute[1], body));
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof OperationError || error instanceof BackupError || error instanceof ModError;
        if (!known) console.error('Mod preview failed:', error.message);
        if (!response.destroyed) {
          json(response, known ? error.statusCode : 503, {
            error: known ? error.message : 'Mod preview is unavailable; no live mods were changed.',
          }, headers);
        }
      } finally {
        activeRecoveryPreviews--;
      }
      return;
    }

    const updatesRoute = /^\/api\/servers\/([a-f0-9]{64})\/updates$/.exec(pathname);
    if (updatesRoute) {
      if (!['GET', 'PUT'].includes(request.method)) {
        response.writeHead(405, { Allow: 'GET, PUT', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      try {
        const stored = await registrations.list();
        if (!stored.some((item) => item.id === updatesRoute[1])) {
          throw new UpdateError('Only explicitly adopted servers have update settings.', 404);
        }
        if (request.method === 'GET') {
          const state = await updatePolicies.getServerState(updatesRoute[1]);
          json(response, 200, {
            serverId: updatesRoute[1],
            ...state,
            defaults: defaultUpdatePolicy,
            rconEnabled: rconIsEnabled,
          });
          return;
        }
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new UpdateError('Update policy requests must be JSON.', 400);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 8192) throw new UpdateError('Update policy request body is too large.', 413);
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new UpdateError('Update policy request requires a JSON object body.', 400);
        }
        const state = await updatePolicies.setServerPolicy(updatesRoute[1], body);
        json(response, 200, {
          serverId: updatesRoute[1],
          ...state,
          defaults: defaultUpdatePolicy,
          rconEnabled: rconIsEnabled,
        });
      } catch (error) {
        const headers = request.method === 'PUT' && !request.complete ? { Connection: 'close' } : {};
        if (request.method === 'PUT') request.resume();
        const known = error instanceof UpdateError || error instanceof RegistrationError;
        if (!known) console.error('Update policy request failed:', error.message);
        if (!response.destroyed) {
          json(response, known ? error.statusCode : 503, {
            error: known ? error.message : 'Update settings could not be accessed.',
          }, headers);
        }
      }
      return;
    }

    const updatesCheckRoute = /^\/api\/servers\/([a-f0-9]{64})\/updates\/check$/.exec(pathname);
    if (updatesCheckRoute) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeUpdateChecks >= 4) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        json(response, 503, { error: 'Too many update checks in progress; retry shortly.' }, headers);
        return;
      }
      activeUpdateChecks++;
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 4096) throw new UpdateError('Update check request body is too large.', 413);
          chunks.push(chunk);
        }
        const rawText = Buffer.concat(chunks).toString('utf8').trim();
        let body = {};
        if (rawText.length > 0) {
          if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
            throw new UpdateError('Update check requests must be JSON.', 400);
          }
          try { body = JSON.parse(rawText); } catch { body = null; }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new UpdateError('Update check body must be a JSON object.', 400);
          }
        }
        const channelOverride = body.channel !== undefined ? body.channel : null;
        if (channelOverride !== null && !['stable', 'latest', 'pinned'].includes(channelOverride)) {
          throw new UpdateError('Update channel must be stable, latest, or pinned.', 400);
        }
        const state = await checkServerUpdate(updatesCheckRoute[1], { channelOverride });
        json(response, 200, {
          serverId: updatesCheckRoute[1],
          ...state,
          defaults: defaultUpdatePolicy,
          rconEnabled: rconIsEnabled,
        });
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof UpdateError || error instanceof RegistrationError;
        if (!known) console.error('Update check failed:', error.message);
        if (!response.destroyed) {
          json(response, known ? error.statusCode : 503, {
            error: known ? error.message : 'Update check failed.',
          }, headers);
        }
      } finally {
        activeUpdateChecks--;
      }
      return;
    }

    const updatesClearFailedRoute = /^\/api\/servers\/([a-f0-9]{64})\/updates\/clear-failed$/.exec(pathname);
    if (updatesClearFailedRoute) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      try {
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new UpdateError('Clear failed version requests must be JSON.', 400);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 2048) throw new UpdateError('Clear failed version request body is too large.', 413);
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.version !== 'string') {
          throw new UpdateError('A JSON object with a "version" string is required.', 400);
        }
        const stored = await registrations.list();
        if (!stored.some((item) => item.id === updatesClearFailedRoute[1])) {
          throw new UpdateError('Only explicitly adopted servers have update settings.', 404);
        }
        const state = await updatePolicies.clearFailedVersion(updatesClearFailedRoute[1], body.version);
        json(response, 200, {
          serverId: updatesClearFailedRoute[1],
          ...state,
          defaults: defaultUpdatePolicy,
          rconEnabled: rconIsEnabled,
        });
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof UpdateError || error instanceof RegistrationError;
        if (!known) console.error('Clear failed version request failed:', error.message);
        if (!response.destroyed) {
          json(response, known ? error.statusCode : 503, {
            error: known ? error.message : 'Could not clear failed version.',
          }, headers);
        }
      }
      return;
    }

    const upgradePreviewRoute = /^\/api\/servers\/([a-f0-9]{64})\/upgrade\/preview$/.exec(pathname);
    if (upgradePreviewRoute) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeRecoveryPreviews >= 1) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        json(response, 503, { error: 'Another preview is already running; retry shortly.' }, headers);
        return;
      }
      activeRecoveryPreviews++;
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 8192) throw new UpdateError('Upgrade preview request body is too large.', 413);
          chunks.push(chunk);
        }
        const rawText = Buffer.concat(chunks).toString('utf8').trim();
        let body = {};
        if (rawText.length > 0) {
          if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
            throw new UpdateError('Upgrade preview requests must be JSON.', 400);
          }
          try { body = JSON.parse(rawText); } catch { body = null; }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new UpdateError('Upgrade preview body must be a JSON object.', 400);
          }
        }
        json(response, 200, await lifecycle.previewUpgrade(upgradePreviewRoute[1], body));
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof OperationError || error instanceof BackupError
          || error instanceof ModError || error instanceof UpdateError;
        if (!known) console.error('Upgrade preview failed:', error.message);
        if (!response.destroyed) {
          json(response, known ? error.statusCode : 503, {
            error: known ? error.message : 'Upgrade preview is unavailable.',
          }, headers);
        }
      } finally {
        activeRecoveryPreviews--;
      }
      return;
    }

    const operation = /^\/api\/servers\/([a-f0-9]{64})\/operations\/(start|stop|restart|backup|restore|rollback|select|generate|apply-config|update-player-lists|update-credentials|prune-backups|apply-mods|upgrade|acknowledge)$/.exec(request.url ?? '');
    if (operation) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Method not allowed\n');
        return;
      }
      try {
        const origin = request.headers.origin;
        if (origin && (() => { try { return new URL(origin).host; } catch { return null; } })() !== request.headers.host) {
          throw new OperationError('Cross-origin lifecycle requests are not accepted.', 403);
        }
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new OperationError('Lifecycle requests must be JSON.', 400);
        }
        const bodyLimit = operation[2] === 'generate'
          ? 544 * 1024
          : operation[2] === 'update-player-lists'
            ? 256 * 1024
            : operation[2] === 'apply-config'
              ? 80 * 1024
              : operation[2] === 'apply-mods'
                ? 64 * 1024
                : ['prune-backups', 'update-credentials'].includes(operation[2])
                  ? 8192
                  : 2048;
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > bodyLimit) throw new OperationError('Lifecycle request body is too large.', 413);
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new OperationError('Lifecycle requests need a JSON object body.', 400);
        }
        if (operation[2] === 'acknowledge') {
          json(response, 200, { operation: await lifecycle.acknowledge(operation[1], body.operationId) });
        } else {
          json(response, 202, { operation: await lifecycle.request(operation[1], operation[2], body) });
        }
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof OperationError || error instanceof RegistrationError
          || error instanceof BackupError || error instanceof WorldGenError
          || error instanceof ConfigTemplateError || error instanceof RetentionError
          || error instanceof ModError || error instanceof UpdateError;
        if (!known) console.error('Lifecycle request failed:', error.message);
        if (!response.destroyed) json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Docker inspection failed; no operation was started.',
        }, headers);
      }
      return;
    }

    const status = /^\/api\/servers\/([a-f0-9]{64})\/operation$/.exec(request.url ?? '');
    if (status && request.method === 'GET') {
      const records = await lifecycle.records();
      json(response, 200, { operation: records.get(status[1]), journalError: records.error });
      return;
    }

    const backupList = /^\/api\/servers\/([a-f0-9]{64})\/backups$/.exec(request.url ?? '');
    if (backupList) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeBackupLists >= 2) {
        json(response, 503, { error: 'Too many backup list requests; retry shortly.' });
        return;
      }
      activeBackupLists++;
      try {
        if (!dataView) throw new BackupError('The dedicated data directory is not configured.', 'failed', 409);
        const stored = await registrations.list();
        if (!stored.some((item) => item.id === backupList[1])) {
          throw new BackupError('Only explicitly adopted servers have backups.', 'failed', 404);
        }
        const [listing, retentionConfig] = await Promise.all([
          backups.list(dataView, backupList[1]),
          retentionPolicies.getServerConfig(backupList[1]).catch(() => ({
            policy: defaultRetentionPolicy,
            protectedBackupIds: [],
          })),
        ]);
        const manualProtectedSet = new Set(retentionConfig.protectedBackupIds);
        json(response, 200, {
          ...listing,
          backups: listing.backups.map((item) => item.status === 'complete'
            ? {
              ...item,
              manifestProtected: item.protected === true,
              manualProtected: manualProtectedSet.has(item.id),
              protected: item.protected === true || manualProtectedSet.has(item.id),
            }
            : item),
        });
      } catch (error) {
        const known = error instanceof BackupError;
        if (!known) console.error('Backup listing failed:', error.message);
        json(response, known ? error.statusCode : 503, { error: known ? error.message : 'Backups could not be listed.' });
      } finally {
        activeBackupLists--;
      }
      return;
    }

    const logs = /^\/api\/servers\/([a-f0-9]{64})\/logs$/.exec(request.url ?? '');
    if (logs) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeLogs >= 4) {
        json(response, 503, { error: 'Too many log requests; retry shortly.' });
        return;
      }
      activeLogs++;
      const controller = new AbortController();
      response.on('close', () => controller.abort());
      try {
        const result = await readContainerLogs(dockerSocketPath, logs[1], controller.signal);
        if (!response.destroyed) json(response, 200, result);
      } catch (error) {
        if (!response.destroyed) {
          const known = /^(Docker (?:logs|container inspection) unavailable \(HTTP \d+\)\.|Docker logs exceeded the 4 MiB response limit\.|Docker logs connection interrupted\.|Docker logs request timed out\.|Invalid or interrupted Docker log stream\.|Container is missing, is not a Factorio candidate, or has invalid Docker details\.)$/.test(error.message);
          json(response, 503, { error: `Logs unavailable: ${known ? error.message : 'Docker request failed.'} Retry; check the container and logging driver.` });
        }
      } finally {
        activeLogs--;
      }
      return;
    }

    const saves = /^\/api\/servers\/([a-f0-9]{64})\/saves$/.exec(request.url ?? '');
    if (saves) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeSaves >= 2) {
        json(response, 503, { error: 'Too many save inventory requests; retry shortly.' });
        return;
      }
      activeSaves++;
      try {
        const before = await evaluate(saves[1]);
        if (!before.registration) throw new SaveInventoryError('Only explicitly adopted servers have save inventory.', 404);
        if (!before.server) throw new SaveInventoryError('The adopted container is missing.', 404);
        if (before.ownership.status !== 'verified' || before.ownership.conflicts.length || before.drift.length) {
          throw new SaveInventoryError('Save inventory is blocked because ownership, mount mapping or registration is not verified.', 409);
        }
        const location = dataDirectoryFor(before.server, before.ownershipContext);
        if (!location) throw new SaveInventoryError('The verified server data mapping is unavailable.', 409);
        const configuration = await inspectSaveFolderConfiguration(dockerSocketPath, before.server);
        if (!configuration) {
          throw new SaveInventoryError('Save folder listing is blocked: the inspected save configuration is missing, ambiguous or unsupported.', 409);
        }
        const result = await readSaveInventory(location.view, location.child);
        const after = await evaluate(saves[1]);
        const afterLocation = after.server && dataDirectoryFor(after.server, after.ownershipContext);
        if (!after.registration || !after.server || after.ownership.status !== 'verified'
          || after.ownership.conflicts.length || after.drift.length
          || JSON.stringify(after.registration) !== JSON.stringify(before.registration)
          || JSON.stringify(after.server.mounts) !== JSON.stringify(before.server.mounts)
          || !afterLocation || afterLocation.view !== location.view || afterLocation.child !== location.child) {
          throw new SaveInventoryError('The container, registration or data mount changed during inventory; refresh and retry.', 409);
        }
        const afterConfiguration = await inspectSaveFolderConfiguration(dockerSocketPath, after.server);
        if (!afterConfiguration || afterConfiguration !== configuration) {
          throw new SaveInventoryError('The save configuration changed or became unavailable during inventory; refresh and retry.', 409);
        }
        await verifySaveInventoryUnchanged(location.view, location.child, result);
        json(response, 200, result);
      } catch (error) {
        const known = error instanceof SaveInventoryError;
        if (!known) console.error('Save inventory failed:', error.message);
        json(response, known ? error.statusCode : 503, {
          error: known ? error.message : 'Save inventory is unavailable; Docker or the data directory could not be verified.',
        });
      } finally {
        activeSaves--;
      }
      return;
    }

    const liveSaveDownload = /^\/api\/servers\/([a-f0-9]{64})\/saves\/([^/]+)\/download$/.exec(pathname);
    if (liveSaveDownload) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeDownloads >= 4) {
        json(response, 503, { error: 'Too many save downloads in progress; retry shortly.' });
        return;
      }
      const saveName = decodeSavePathSegment(liveSaveDownload[2]);
      if (!saveName) {
        json(response, 400, { error: 'Save filename must be a simple .zip filename.' });
        return;
      }
      activeDownloads++;
      let file = null;
      try {
        const before = await evaluate(liveSaveDownload[1]);
        if (!before.registration) throw new BackupError('Only explicitly adopted servers support save downloads.', 'failed', 404);
        if (!before.server) throw new BackupError('The adopted container is missing.', 'failed', 404);
        if (before.ownership.status !== 'verified' || before.ownership.conflicts.length || before.drift.length) {
          throw new BackupError('Save download is blocked because ownership, mount mapping or registration is not verified.', 'failed', 409);
        }
        const location = dataDirectoryFor(before.server, before.ownershipContext);
        if (!location) throw new BackupError('The verified server data mapping is unavailable.', 'failed', 409);
        file = await backups.openLiveSaveForDownload({ view: location.view, child: location.child, name: saveName });
        response.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${file.name}"`,
          'Content-Length': String(file.size),
          'Cache-Control': 'no-store',
        });
        await new Promise((resolveStream) => {
          const done = () => {
            file.close().finally(resolveStream);
          };
          response.once('close', done);
          response.once('finish', done);
          file.stream.once('error', () => {
            if (!response.destroyed) response.destroy();
            done();
          });
          file.stream.pipe(response);
        });
      } catch (error) {
        await file?.close().catch(() => {});
        const known = error instanceof BackupError || error instanceof SaveInventoryError;
        if (!known) console.error('Live save download failed:', error.message);
        if (!response.headersSent && !response.destroyed) {
          json(response, known ? error.statusCode : 503, {
            error: known ? error.message : 'Save download failed; the data directory could not be verified.',
          });
        }
      } finally {
        activeDownloads--;
      }
      return;
    }

    const backupSaveDownload = /^\/api\/servers\/([a-f0-9]{64})\/backups\/([0-9]{8}T[0-9]{6}Z-[a-f0-9]{16})\/saves\/([^/]+)\/download$/.exec(pathname);
    if (backupSaveDownload) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeDownloads >= 4) {
        json(response, 503, { error: 'Too many save downloads in progress; retry shortly.' });
        return;
      }
      const saveName = decodeSavePathSegment(backupSaveDownload[3]);
      if (!saveName) {
        json(response, 400, { error: 'Save filename must be a simple .zip filename.' });
        return;
      }
      activeDownloads++;
      let file = null;
      try {
        if (!dataView) throw new BackupError('The dedicated data directory is not configured.', 'failed', 409);
        const stored = await registrations.list();
        if (!stored.some((item) => item.id === backupSaveDownload[1])) {
          throw new BackupError('Only explicitly adopted servers have backups.', 'failed', 404);
        }
        file = await backups.openBackupSaveForDownload({
          view: dataView,
          serverId: backupSaveDownload[1],
          backupId: backupSaveDownload[2],
          name: saveName,
        });
        response.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${file.name}"`,
          'Content-Length': String(file.size),
          'Cache-Control': 'no-store',
        });
        await new Promise((resolveStream) => {
          const done = () => {
            file.close().finally(resolveStream);
          };
          response.once('close', done);
          response.once('finish', done);
          file.stream.once('error', () => {
            if (!response.destroyed) response.destroy();
            done();
          });
          file.stream.pipe(response);
        });
      } catch (error) {
        await file?.close().catch(() => {});
        const known = error instanceof BackupError || error instanceof RegistrationError;
        if (!known) console.error('Backup save download failed:', error.message);
        if (!response.headersSent && !response.destroyed) {
          json(response, known ? error.statusCode : 503, {
            error: known ? error.message : 'Backup save download failed.',
          });
        }
      } finally {
        activeDownloads--;
      }
      return;
    }

    const stageExistingSave = /^\/api\/servers\/([a-f0-9]{64})\/saves\/([^/]+)\/stage$/.exec(pathname);
    if (stageExistingSave) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeUploads) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        json(response, 503, { error: 'Another upload or save staging operation is in progress; retry shortly.' }, headers);
        return;
      }
      const saveName = decodeSavePathSegment(stageExistingSave[2]);
      if (!saveName) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        json(response, 400, { error: 'Save filename must be a simple .zip filename.' }, headers);
        return;
      }
      activeUploads++;
      let file = null;
      try {
        const chunks = [];
        let bodySize = 0;
        for await (const chunk of request) {
          bodySize += chunk.length;
          if (bodySize > 2048) throw new UploadError('Stage request body is too large.', 413);
          chunks.push(chunk);
        }
        const rawBody = Buffer.concat(chunks).toString('utf8').trim();
        if (rawBody.length > 0) {
          let parsed;
          try { parsed = JSON.parse(rawBody); } catch { parsed = null; }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new UploadError('Stage request body must be empty or a JSON object.', 400);
          }
        }
        const before = await evaluate(stageExistingSave[1]);
        if (!before.registration || !before.server) throw new UploadError('The adopted container is missing.', 404);
        const records = await lifecycle.records();
        const available = lifecycleFor(before, records.get(stageExistingSave[1]), records.error).backup;
        if (!available.available) throw new UploadError(available.reason, 409);
        const location = dataDirectoryFor(before.server, before.ownershipContext);
        const configuration = await inspectSaveFolderConfiguration(dockerSocketPath, before.server, { requireDefaultConfigFiles: true });
        if (!location || !configuration) throw new UploadError('The data mapping or upstream configuration is unsupported.', 409);
        file = await backups.openLiveSaveForDownload({ view: location.view, child: location.child, name: saveName });
        if (file.size > uploadMaxBytes) {
          throw new UploadError(`Save archive exceeds the ${uploadMaxBytes}-byte staging limit.`, 413);
        }
        const recheck = async () => {
          await file.verifyUnchanged();
          const after = await evaluate(stageExistingSave[1]);
          const latest = await lifecycle.records();
          const afterLocation = after.server && dataDirectoryFor(after.server, after.ownershipContext);
          if (!after.registration || !after.server || !lifecycleFor(after, latest.get(stageExistingSave[1]), latest.error).backup.available
            || JSON.stringify(after.server) !== JSON.stringify(before.server)
            || JSON.stringify(after.registration) !== JSON.stringify(before.registration)
            || !afterLocation || afterLocation.view !== location.view || afterLocation.child !== location.child
            || await inspectSaveFolderConfiguration(dockerSocketPath, after.server, { requireDefaultConfigFiles: true }) !== configuration) {
            throw new UploadError('The stopped server, ownership or configuration changed during save staging.');
          }
        };
        const result = await stageUpload({
          view: location.view,
          serverId: stageExistingSave[1],
          name: saveName,
          stream: file.stream,
          recheck,
        });
        json(response, 201, {
          upload: result,
          message: `Staged existing save "${saveName}" for preview and activation; no live save was changed.`,
        });
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof UploadError || error instanceof BackupError;
        if (!known) console.error('Existing save staging failed:', error.message);
        if (!response.destroyed) {
          json(response, known ? error.statusCode : 503, {
            error: known ? error.message : 'Save staging failed; no live save was changed.',
          }, headers);
        }
      } finally {
        await file?.close().catch(() => {});
        activeUploads--;
      }
      return;
    }

    const rconStatusRoute = /^\/api\/servers\/([a-f0-9]{64})\/rcon\/status$/.exec(pathname);
    if (rconStatusRoute) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (!rconIsEnabled) {
        json(response, 200, {
          available: false,
          reason: 'Local RCON awareness is disabled (set RCON_ENABLED=1 to enable).',
        });
        return;
      }
      if (activeRconRequests >= 4) {
        json(response, 503, { error: 'Too many RCON requests in progress; retry shortly.' });
        return;
      }
      activeRconRequests++;
      try {
        const before = await evaluate(rconStatusRoute[1]);
        if (!before.registration) {
          json(response, 404, { error: 'Only explicitly adopted servers support RCON status.' });
          return;
        }
        if (!before.server) {
          json(response, 200, { available: false, reason: 'The registered container is missing.' });
          return;
        }
        if (before.ownership.status !== 'verified' || before.ownership.conflicts.length || before.drift.length) {
          json(response, 200, { available: false, reason: 'Container ownership is unverified or has unreviewed drift.' });
          return;
        }
        if (before.server.state !== 'running') {
          json(response, 200, { available: false, reason: `Container is ${before.server.state}.` });
          return;
        }
        const location = dataDirectoryFor(before.server, before.ownershipContext);
        if (!location) {
          json(response, 200, { available: false, reason: 'Dedicated data mapping is unavailable to read rconpw.' });
          return;
        }
        const [password, targetInfo] = await Promise.all([
          backups.readRconPassword({ view: location.view, child: location.child }),
          inspectContainerRconTargets(dockerSocketPath, rconStatusRoute[1]),
        ]);
        if (!targetInfo.running) {
          json(response, 200, { available: false, reason: `Container is ${targetInfo.state}.` });
          return;
        }
        if (targetInfo.targets.length === 0) {
          json(response, 200, { available: false, reason: 'No private loopback or Docker bridge RCON endpoint is available.' });
          return;
        }
        const statusResult = await runRconStatus({
          targets: targetInfo.targets,
          password,
          timeoutMs: rconTimeoutMs,
        });
        json(response, 200, {
          available: true,
          ...statusResult,
          checkedAt: nowFn().toISOString(),
        });
      } catch (error) {
        const known = error instanceof RconError || error instanceof BackupError;
        json(response, 200, {
          available: false,
          reason: known ? error.message : 'Local RCON endpoint is unavailable.',
        });
      } finally {
        activeRconRequests--;
      }
      return;
    }

    const rconActionRoute = /^\/api\/servers\/([a-f0-9]{64})\/rcon\/(save|announce)$/.exec(pathname);
    if (rconActionRoute) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeRconRequests >= 4) {
        const headers = request.complete ? {} : { Connection: 'close' };
        request.resume();
        json(response, 503, { error: 'Too many RCON requests in progress; retry shortly.' }, headers);
        return;
      }
      activeRconRequests++;
      const actionType = rconActionRoute[2];
      try {
        if (!rconIsEnabled) {
          throw new RconError('Local RCON is disabled (set RCON_ENABLED=1 to enable).', 409);
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 4096) throw new RconError('RCON request body is too large.', 413);
          chunks.push(chunk);
        }
        const rawText = Buffer.concat(chunks).toString('utf8').trim();
        let body = {};
        if (rawText.length > 0) {
          if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
            throw new RconError('RCON requests must be JSON.', 400);
          }
          try { body = JSON.parse(rawText); } catch { body = null; }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new RconError('RCON request body must be a JSON object.', 400);
          }
        }
        let command;
        let announced = null;
        if (actionType === 'save') {
          command = '/server-save';
        } else {
          const sanitized = sanitizeRconAnnouncement(body.message);
          announced = sanitized.displayMessage;
          command = sanitized.wireMessage;
        }
        const before = await evaluate(rconActionRoute[1]);
        if (!before.registration) throw new RconError('Only explicitly adopted servers support RCON actions.', 404);
        if (!before.server) throw new RconError('The registered container is missing.', 404);
        if (before.ownership.status !== 'verified' || before.ownership.conflicts.length || before.drift.length) {
          throw new RconError('RCON commands require verified ownership and an undrifted container.', 409);
        }
        if (before.server.state !== 'running') {
          throw new RconError(`RCON commands require a running container (currently ${before.server.state}).`, 409);
        }
        const location = dataDirectoryFor(before.server, before.ownershipContext);
        if (!location) {
          throw new RconError('Dedicated data mapping is unavailable to read rconpw.', 409);
        }
        const [password, targetInfo] = await Promise.all([
          backups.readRconPassword({ view: location.view, child: location.child }),
          inspectContainerRconTargets(dockerSocketPath, rconActionRoute[1]),
        ]);
        if (!targetInfo.running) {
          throw new RconError(`RCON commands require a running container (currently ${targetInfo.state}).`, 409);
        }
        if (targetInfo.targets.length === 0) {
          throw new RconError('No private loopback or Docker bridge RCON endpoint is available.', 409);
        }
        const rconResponse = await runRconCommand({
          targets: targetInfo.targets,
          password,
          command,
          timeoutMs: rconTimeoutMs,
        });
        if (actionType === 'save') {
          json(response, 200, { ok: true, response: rconResponse });
        } else {
          json(response, 200, { ok: true, announced, response: rconResponse });
        }
      } catch (error) {
        const headers = !request.complete ? { Connection: 'close' } : {};
        request.resume();
        const known = error instanceof RconError || error instanceof BackupError;
        if (!known) console.error('RCON command failed:', error.message);
        if (!response.destroyed) {
          json(response, known ? error.statusCode : 503, {
            error: known ? error.message : 'RCON command failed.',
          }, headers);
        }
      } finally {
        activeRconRequests--;
      }
      return;
    }

    const adoption = /^\/api\/servers\/([a-f0-9]{64})\/adopt$/.exec(request.url ?? '');
    if (adoption) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Method not allowed\n');
        return;
      }
      if ((request.headers['content-length'] && request.headers['content-length'] !== '0')
        || request.headers['transfer-encoding']) {
        request.resume();
        json(response, 400, { error: 'Adoption requests must not include a body.' });
        return;
      }
      try {
        const { servers, containers, ownershipContext, networkProfiles, dockerHost } = await inventory();
        const server = servers.find((candidate) => candidate.id === adoption[1]);
        if (!server) {
          throw new RegistrationError('The container is not a discovered Factorio candidate.', 404);
        }
        const ownership = await ownershipFor(server, containers, ownershipContext);
        if (ownership.conflicts.length) {
          throw new RegistrationError(`Mount conflict: ${ownership.conflicts.join(' ')}`, 409);
        }
        const networking = buildServerNetworking(server, containers, networkProfiles, { dockerHost });
        if (networking.conflicts.length) {
          throw new RegistrationError(`Port conflict: ${networking.conflicts.map((conflict) => conflict.message).join(' ')}`, 409);
        }
        const registration = await registrations.adopt({ ...server, mappingFingerprint: ownership.mappingFingerprint });
        json(response, 201, { registration });
      } catch (error) {
        registrationError(response, error);
      }
      return;
    }

    const review = /^\/api\/servers\/([a-f0-9]{64})\/review\/([a-f0-9]{64})$/.exec(request.url ?? '');
    if (review) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Method not allowed\n');
        return;
      }
      if ((request.headers['content-length'] && request.headers['content-length'] !== '0')
        || request.headers['transfer-encoding']) {
        request.resume();
        json(response, 400, { error: 'Review requests must not include a body.' });
        return;
      }
      try {
        const [{ servers, containers, ownershipContext, networkProfiles, dockerHost }, stored] = await Promise.all([
          inventory(), registrations.list(),
        ]);
        const server = servers.find((item) => item.id === review[1]);
        const registration = stored.find((item) => item.id === review[1]);
        if (!server || !registration) throw new RegistrationError('Registered container is missing.', 404);
        const ownership = await ownershipFor(server, containers, ownershipContext);
        const networking = buildServerNetworking(server, containers, networkProfiles, { dockerHost });
        const current = { ...server, mappingFingerprint: ownership.mappingFingerprint, networking };
        if (ownership.conflicts.length || networking.conflicts.length || !driftFor(current, registration).length
          || reviewToken(current, registration, ownership) !== review[2]) {
          throw new RegistrationError('Review is stale or a mount/port conflict exists; refresh and review again.', 409);
        }
        json(response, 200, { registration: await registrations.review(current, registration) });
      } catch (error) {
        registrationError(response, error);
      }
      return;
    }

    const unregister = /^\/api\/servers\/([a-f0-9]{64})\/registration$/.exec(pathname);
    if (unregister) {
      if (request.method !== 'DELETE') {
        response.writeHead(405, { Allow: 'DELETE', 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Method not allowed\n');
        return;
      }
      if ((request.headers['content-length'] && request.headers['content-length'] !== '0')
        || request.headers['transfer-encoding']) {
        request.resume();
        json(response, 400, { error: 'Unregister requests must not include a body.' });
        return;
      }
      try {
        const { servers } = await inventory();
        const live = servers.find((item) => item.id === unregister[1]);
        if (live && live.state === 'running') {
          throw new RegistrationError('Stop or remove the running container before unregistering it.', 409);
        }
        const removed = await registrations.remove(unregister[1]);
        json(response, 200, { removed });
      } catch (error) {
        registrationError(response, error);
      }
      return;
    }

    const removeContainer = /^\/api\/servers\/([a-f0-9]{64})\/container$/.exec(pathname);
    if (removeContainer) {
      if (request.method !== 'DELETE') {
        response.writeHead(405, { Allow: 'DELETE', 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Method not allowed\n');
        return;
      }
      if ((request.headers['content-length'] && request.headers['content-length'] !== '0')
        || request.headers['transfer-encoding']) {
        request.resume();
        json(response, 400, { error: 'Container removal requests must not include a body.' });
        return;
      }
      try {
        const { servers } = await inventory();
        const live = servers.find((item) => item.id === removeContainer[1]);
        if (!live) {
          throw new RegistrationError('Container is not a discovered Factorio container.', 404);
        }
        if (live.state !== 'exited' && live.state !== 'created') {
          throw new RegistrationError(`Only stopped containers can be removed; this container is ${live.state}.`, 409);
        }
        const op = await lifecycle.current(live.id);
        if (op?.status === 'running') {
          throw new RegistrationError('Cannot remove container while an operation is running.', 409);
        }
        await removeStoppedFactorioContainer(dockerSocketPath, live.id);
        let unregistered = false;
        try {
          await registrations.remove(live.id);
          unregistered = true;
        } catch (error) {
          if (!(error instanceof RegistrationError && error.statusCode === 404)) throw error;
        }
        json(response, 200, { removedContainerId: live.id, name: live.name, unregistered });
      } catch (error) {
        if (error instanceof DockerControlError) {
          json(response, error.status >= 400 && error.status < 500 ? error.status : 503, { error: error.message });
        } else {
          registrationError(response, error);
        }
      }
      return;
    }

    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET', 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Method not allowed\n');
      return;
    }

    if (isSpaRoute(pathname)) {
      try {
        const html = await readFile(join(resolvedStaticDir, 'index.html'));
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        response.end(html);
      } catch {
        response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Dashboard index is unavailable\n');
      }
      return;
    }

    if (pathname.startsWith('/assets/')) {
      const asset = await readStaticAsset(resolvedStaticDir, pathname);
      if (asset) {
        response.writeHead(200, {
          'Content-Type': asset.contentType,
          'Cache-Control': 'public, max-age=31536000, immutable',
        });
        response.end(asset.body);
        return;
      }
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found\n');
      return;
    }

    if (pathname === '/healthz') {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (pathname === '/api/servers') {
      try {
        const [{ servers, containers, ownershipContext, networkProfiles, dockerHost }, adopted, operations, updateStates] = await Promise.all([
          inventory(),
          registrations.list(),
          lifecycle.records(),
          updatePolicies.listAll().catch(() => ({})),
        ]);
        json(response, 200, {
          servers: await mergeInventory(servers, adopted, containers, ownershipContext, operations, networkProfiles, updateStates, dockerHost),
        });
      } catch (error) {
        console.error('Server inventory failed:', error.message);
        if (error instanceof RegistrationError) {
          json(response, error.statusCode, { error: error.message });
        } else {
          json(response, 503, { error: `Docker discovery failed: ${error.message}` });
        }
      }
      return;
    }

    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found\n');
  });

  let updateTimer = null;
  if (enableUpdateScheduler && dockerSocketPath) {
    updateTimer = setInterval(() => {
      runScheduledUpdateChecks().catch((error) => {
        console.error('Scheduled update check failed:', error.message);
      });
    }, updateSchedulerIntervalMs);
    updateTimer.unref?.();
    server.on('close', () => {
      if (updateTimer) {
        clearInterval(updateTimer);
        updateTimer = null;
      }
    });
  }

  server.auditLog = auditLog;
  server.runScheduledUpdateChecks = runScheduledUpdateChecks;
  return server;
}
