import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  controlContainer,
  DockerControlError,
  inspectContainerFull,
  inspectImage,
  pullFactorioImage,
  readContainerLogs,
  recreateManagedContainer,
} from './docker.js';
import { BackupError, newBackupId, rollbackSnapshotSymbol } from './backups.js';
import {
  assertVersionCompatible,
  ConfigTemplateError,
  supportedConfigFiles,
  validateCredentialsInput,
  validateOverrides,
  validatePlayerListsInput,
} from './config-templates.js';
import { isContainerBundledMod, readServerConfigDefaults } from './config-defaults.js';
import { evaluateRetention, RetentionError, validateRetentionPolicy } from './retention.js';
import { ModError } from './mods.js';
import { controlToken, dataDirectoryFor, hostDataRootFor } from './safety.js';
import {
  checkLatestReleases,
  resolveTargetForChannel,
  scanLogsForFatalErrors,
  UpdateError,
  validateTargetImageReference,
  validateTargetVersionString,
} from './updates.js';
import { generateIsolatedWorld, validateWorldGenRequest, WorldGenError, worldGenLimits } from './worldgen.js';

const actions = ['start', 'stop', 'restart'];
const journalActions = [
  ...actions,
  'backup',
  'restore',
  'rollback',
  'select',
  'generate',
  'apply-config',
  'update-player-lists',
  'update-credentials',
  'prune-backups',
  'apply-mods',
  'upgrade',
];
const disruptive = new Set([
  'stop',
  'restart',
  'restore',
  'rollback',
  'select',
  'apply-config',
  'update-player-lists',
  'update-credentials',
  'prune-backups',
  'apply-mods',
  'upgrade',
]);
const rollbackableActions = new Set(['restore', 'select', 'apply-config', 'update-player-lists', 'update-credentials', 'apply-mods']);
const MAX_ACTION_HISTORY = 25;

function describeActionLabel(entry) {
  const action = entry?.action;
  if (action === 'apply-config') {
    return entry?.targetFile ? `Update ${entry.targetFile}` : 'Update configuration';
  }
  if (action === 'update-credentials') return 'Update server credentials';
  if (action === 'update-player-lists') return 'Update player lists';
  if (action === 'apply-mods') return 'Deploy mod changes';
  if (action === 'select') return 'Activate save file';
  if (action === 'restore') {
    return entry?.targetBackupId ? `Restore backup ${entry.targetBackupId}` : 'Restore backup';
  }
  if (action === 'rollback') return 'Roll back previous change';
  if (action === 'backup') return 'Create offline backup';
  if (action === 'generate') return entry?.worldName ? `Generate world (${entry.worldName})` : 'Generate new world';
  if (action === 'upgrade') {
    return entry?.targetVersion ? `Upgrade Factorio to ${entry.targetVersion}` : 'Upgrade Factorio image';
  }
  if (action === 'prune-backups') return 'Prune old backups';
  if (action === 'start') return 'Start server';
  if (action === 'stop') return 'Stop server';
  if (action === 'restart') return 'Restart server';
  return action || 'Operation';
}

function summarizeHistoryItem(record) {
  return {
    id: record.id,
    action: record.action,
    label: describeActionLabel(record),
    status: record.status,
    startedAt: record.startedAt ?? null,
    finishedAt: record.finishedAt ?? record.startedAt ?? null,
    message: record.message ?? '',
    targetFile: record.targetFile ?? null,
    backupId: record.preChangeBackupId ?? record.targetBackupId ?? record.backupId ?? null,
    rollbackOf: record.rollbackOf ?? null,
    directories: record.recovery?.directories ?? record.directories ?? null,
  };
}

function auditEventLabel(entry) {
  const event = entry?.event ?? '';
  if (event === 'server.adopt') return 'Adopted server';
  if (event === 'server.create') return 'Created server container';
  if (event === 'server.review') return 'Reviewed container drift';
  if (event === 'config.overrides.save') return 'Saved configuration draft';
  if (event === 'config.overrides.delete') return 'Deleted configuration draft';
  if (event === 'retention.policy.save') return 'Updated backup retention policy';
  if (event === 'updates.policy.save') return 'Updated auto-update policy';
  if (event === 'rcon.save') return 'Triggered remote RCON save';
  if (event === 'rcon.announce') return 'Sent RCON announcement';
  return null;
}
const statuses = ['running', 'succeeded', 'failed', 'uncertain', 'interrupted'];
const configFields = ['id', 'name', 'image', 'imageId', 'version', 'restartPolicy', 'restartRetries', 'networkMode',
  'mounts', 'portBindings', 'mappingFingerprint'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const startableStates = ['exited', 'created'];
const stoppedStates = new Set(startableStates);
const restoreToken = (server, registration, ownership, action, target, fingerprint) =>
  createHash('sha256').update(JSON.stringify({
    base: controlToken(server, registration, ownership, action), action, target, fingerprint,
  })).digest('hex');
const rollbackRecord = (id, operations, restoreOperationId) => {
  const record = operations[id];
  if (record?.id === restoreOperationId && rollbackableActions.has(record.action)) return { ...record, action: 'restore' };
  if (record?.action === 'rollback' && record.rollbackOf === restoreOperationId && record.recovery) {
    return { ...record, id: restoreOperationId, action: 'restore' };
  }
  const historical = record?.recoveryHistory?.[restoreOperationId];
  if (rollbackableActions.has(historical?.action) && historical.recovery) return { ...historical, action: 'restore' };
  return null;
};

export class OperationError extends Error {
  constructor(message, statusCode = 500) {
    super(message);
    this.name = 'OperationError';
    this.statusCode = statusCode;
  }
}

function validJournal(value) {
  return value && value.version === 1 && value.operations && typeof value.operations === 'object'
    && !Array.isArray(value.operations)
    && Object.entries(value.operations).every(([id, record]) => /^[a-f0-9]{64}$/.test(id) && record
      && record.serverId === id && typeof record.id === 'string' && journalActions.includes(record.action)
      && statuses.includes(record.status) && typeof record.startedAt === 'string'
      && typeof record.acknowledged === 'boolean');
}

class Journal {
  #path;
  #queue = Promise.resolve();
  constructor(path) { this.#path = path; }

  // Serializes read-modify-write cycles so concurrent operations on different servers cannot lose updates.
  update(mutate) {
    const run = this.#queue.then(async () => {
      const { operations } = await this.read();
      await this.write(mutate({ ...operations }));
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  async read() {
    let text;
    try {
      text = await readFile(this.#path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, operations: {} };
      throw new OperationError('The operation journal could not be read.', 503);
    }
    let state;
    try { state = JSON.parse(text); } catch { state = null; }
    if (!validJournal(state)) throw new OperationError('The operation journal is invalid or unsupported.', 503);
    return state;
  }

  async write(operations) {
    const temporaryPath = `${this.#path}.${randomUUID()}.tmp`;
    let handle;
    try {
      await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
      handle = await open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify({ version: 1, operations }, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporaryPath, this.#path);
      const directory = await open(dirname(this.#path), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } catch (error) {
      try { await handle?.close(); } catch { /* The write already failed. */ }
      try { await unlink(temporaryPath); } catch { /* The temporary file may not exist. */ }
      throw new OperationError('The operation journal could not be saved.', 503);
    }
  }
}

// Results that may hide data-loss risk or an unrecorded outcome must be acknowledged before any further action.
function blocking(record) {
  if (record && (rollbackableActions.has(record.action) || record.action === 'rollback') && record.recovery && record.status !== 'succeeded') {
    return true;
  }
  return Boolean(record && !record.acknowledged
    && (['interrupted', 'uncertain'].includes(record.status) || record.requiresAcknowledgement || record.journalUnresolved));
}

function previousBlock(record) {
  if (record?.status === 'running') return 'Another operation is already running for this server.';
  if (blocking(record)) {
    return `The previous ${record.action} ${record.journalUnresolved ? `(${record.status}, result not saved durably)` : `is ${record.status}`}: ${record.message} Check the container, logs and saves, then acknowledge the result.`;
  }
  return null;
}

function summarizeReasons(items, noun) {
  if (items.length <= 2) return items.join(' ');
  return `${items.slice(0, 2).join(' ')} (+${items.length - 2} more ${noun}; see Ownership diagnostics.)`;
}

export function lifecycleFor(evaluation, record, journalError = null) {
  const { server, ownership, drift } = evaluation;
  const portConflicts = evaluation.networking?.conflicts ?? server.networking?.conflicts ?? [];
  let blockedReason = null;
  if (journalError) blockedReason = `${journalError} Lifecycle controls fail closed.`;
  else if (previousBlock(record)) blockedReason = previousBlock(record);
  else if (ownership.conflicts.length) blockedReason = `Mount conflict: ${summarizeReasons(ownership.conflicts, 'conflicts')}`;
  else if (ownership.status !== 'verified') {
    blockedReason = `Ownership is not verified under the supported model. ${summarizeReasons(ownership.issues, 'issues')}`.trim();
  } else if (drift.length) blockedReason = 'The container changed since registration; review the changes before controlling it.';

  const portConflictReason = portConflicts.length
    ? `Port conflict: ${portConflicts.map((conflict) => conflict.message).join(' ')}`
    : null;

  const states = { start: startableStates, stop: ['running'], restart: ['running'] };
  const result = {};
  for (const action of actions) {
    const actionBlock = action === 'stop' ? blockedReason : (blockedReason ?? portConflictReason);
    const reason = actionBlock
      ?? (states[action].includes(server.state) ? null : `${action} is unavailable while the container is ${server.state}.`);
    result[action] = {
      available: reason === null,
      reason,
      requiresConfirmation: disruptive.has(action),
      token: reason === null ? controlToken(server, evaluation.registration, ownership, action) : null,
    };
  }
  const backupReason = blockedReason
    ?? (stoppedStates.has(server.state) ? null : `A backup needs a confirmed stopped container; it is ${server.state}.`);
  const generateReason = blockedReason
    ?? (stoppedStates.has(server.state) ? null : `Isolated world generation needs a confirmed stopped container; it is ${server.state}.`);
  const playerListsReason = blockedReason
    ?? (stoppedStates.has(server.state) ? null : `Updating player lists needs a confirmed stopped container; it is ${server.state}.`);
  const credentialsReason = blockedReason
    ?? (stoppedStates.has(server.state) ? null : `Updating server credentials needs a confirmed stopped container; it is ${server.state}.`);
  return {
    blockedReason,
    portConflictReason,
    actions: result,
    backup: {
      available: backupReason === null,
      reason: backupReason,
      requiresConfirmation: false,
      token: backupReason === null ? controlToken(server, evaluation.registration, ownership, 'backup') : null,
    },
    generate: {
      available: generateReason === null,
      reason: generateReason,
      requiresConfirmation: false,
      token: generateReason === null ? controlToken(server, evaluation.registration, ownership, 'generate') : null,
    },
    playerLists: {
      available: playerListsReason === null,
      reason: playerListsReason,
      requiresConfirmation: true,
      token: playerListsReason === null ? controlToken(server, evaluation.registration, ownership, 'update-player-lists') : null,
    },
    credentials: {
      available: credentialsReason === null,
      reason: credentialsReason,
      requiresConfirmation: true,
      token: credentialsReason === null ? controlToken(server, evaluation.registration, ownership, 'update-credentials') : null,
    },
    mods: {
      available: (blockedReason ?? (stoppedStates.has(server.state) ? null : `Applying mod changes needs a confirmed stopped container; it is ${server.state}.`)) === null,
      reason: blockedReason ?? (stoppedStates.has(server.state) ? null : `Applying mod changes needs a confirmed stopped container; it is ${server.state}.`),
      requiresConfirmation: true,
      token: (blockedReason ?? (stoppedStates.has(server.state) ? null : `Applying mod changes needs a confirmed stopped container; it is ${server.state}.`)) === null
        ? controlToken(server, evaluation.registration, ownership, 'apply-mods')
        : null,
    },
    upgrade: {
      available: (blockedReason ?? portConflictReason ?? (['running', ...startableStates].includes(server.state) ? null : `Upgrading needs a running or stopped container; it is ${server.state}.`)) === null,
      reason: blockedReason ?? portConflictReason ?? (['running', ...startableStates].includes(server.state) ? null : `Upgrading needs a running or stopped container; it is ${server.state}.`),
      requiresConfirmation: true,
      token: (blockedReason ?? portConflictReason ?? (['running', ...startableStates].includes(server.state) ? null : `Upgrading needs a running or stopped container; it is ${server.state}.`)) === null
        ? controlToken(server, evaluation.registration, ownership, 'upgrade')
        : null,
    },
    restartPolicyWarning: server.restartPolicy === 'no' ? null
      : `Docker restart policy "${server.restartPolicy ?? 'unknown'}" can restart this container without the manager (for example after a Docker daemon or host restart). The manager does not change it.`,
  };
}

export class LifecycleController {
  #socketPath;
  #journal;
  #evaluate;
  #grace;
  #margin;
  #settle;
  #active = new Set();
  #latest = new Map();
  #backups;
  #configTemplates;
  #retentionPolicies;
  #modLibrary;
  #registrations;
  #updatePolicies;
  #now;
  #configuration;
  #restoreProfile;
  #inspectUnregisteredServer;
  #fetchReleasesFn;
  #checkRconPlayersFn;
  #announceRconFn;
  #worldGenLimits;
  #worldGenHooks;
  #statfsFn;
  #upgradePollMs;
  #upgradeNoHealthcheckWaitMs;
  #upgradeHealthTimeoutMsOverride;
  #dataMutationId = null;

  constructor({ socketPath, journalPath, evaluate, stopTimeoutSeconds = 60, requestMarginMs = 30000, settleMs = 2000,
    backups = null, configTemplates = null, retentionPolicies = null, modLibrary = null,
    registrations = null, updatePolicies = null, nowFn = () => new Date(),
    configuration = async () => null, restoreProfile = async () => null,
    inspectUnregisteredServer = async () => null, fetchReleasesFn = null,
    checkRconPlayersFn = null, announceRconFn = null,
    worldGenLimits: wgLimits = worldGenLimits, worldGenHooks = null, statfsFn,
    upgradePollMs = 1500, upgradeNoHealthcheckWaitMs = 4000, upgradeHealthTimeoutMsOverride = null } = {}) {
    this.#backups = backups;
    this.#configTemplates = configTemplates;
    this.#retentionPolicies = retentionPolicies;
    this.#modLibrary = modLibrary;
    this.#registrations = registrations;
    this.#updatePolicies = updatePolicies;
    this.#now = nowFn;
    this.#configuration = configuration;
    this.#restoreProfile = restoreProfile;
    this.#inspectUnregisteredServer = inspectUnregisteredServer;
    this.#fetchReleasesFn = fetchReleasesFn;
    this.#checkRconPlayersFn = checkRconPlayersFn;
    this.#announceRconFn = announceRconFn;
    this.#worldGenLimits = { ...worldGenLimits, ...wgLimits };
    this.#worldGenHooks = worldGenHooks;
    this.#statfsFn = statfsFn;
    this.#upgradePollMs = upgradePollMs;
    this.#upgradeNoHealthcheckWaitMs = upgradeNoHealthcheckWaitMs;
    this.#upgradeHealthTimeoutMsOverride = upgradeHealthTimeoutMsOverride;
    this.#socketPath = socketPath;
    this.#journal = new Journal(journalPath);
    this.#evaluate = evaluate;
    this.#grace = stopTimeoutSeconds;
    this.#margin = requestMarginMs;
    this.#settle = settleMs;
  }

  isDataMutationActive() {
    return this.#dataMutationId !== null;
  }

  #findRecord(id, stored) {
    if (this.#latest.has(id)) return this.#latest.get(id);
    if (stored[id]) return stored[id];
    for (const candidate of this.#latest.values()) {
      if (Array.isArray(candidate?.previousServerIds) && candidate.previousServerIds.includes(id)) {
        return candidate;
      }
    }
    for (const candidate of Object.values(stored)) {
      if (Array.isArray(candidate?.previousServerIds) && candidate.previousServerIds.includes(id)) {
        return candidate;
      }
    }
    return null;
  }

  #effective(id, stored) {
    const record = this.#findRecord(id, stored);
    const activeKey = record?.serverId ?? id;
    if (record?.status === 'running' && !this.#active.has(id) && !this.#active.has(activeKey)) {
      return { ...record, status: 'interrupted', phase: 'interrupted',
        message: record.action === 'backup'
          ? `The manager stopped or restarted during this backup. No recovery point was replaced, but an incomplete staging directory (incomplete-${record.backupId}) may remain and is not a usable backup. The server was not started.`
          : record.action === 'generate'
            ? 'The manager stopped or restarted during isolated world generation. No live server data was modified, but a disposable generation container or staging directory under .manager/worldgen may remain; inspect Docker and staging, then acknowledge.'
            : ['apply-config', 'update-player-lists', 'update-credentials'].includes(record.action)
              ? 'The manager stopped or restarted while updating configuration. The server was not started; inspect the durable recovery phase and use the explicit rollback preview if the original config directory is available.'
              : record.action === 'apply-mods'
                ? 'The manager stopped or restarted while deploying mod changes. The server was not started; inspect the durable recovery phase and use the explicit rollback preview if the original mods directory is available.'
                : record.action === 'upgrade'
                  ? 'The manager stopped or restarted during a Factorio upgrade. Inspect Docker containers, image ID, and the protected pre-upgrade backup before acknowledging or proceeding.'
                : record.action === 'prune-backups'
                ? 'The manager stopped or restarted during backup retention pruning. Some deletion candidates may have been removed while others remain; inspect the backup list, then acknowledge.'
                : ['restore', 'rollback', 'select'].includes(record.action)
                ? 'The manager stopped during staged restore or rollback. The server was not started; inspect the durable recovery phase and use the explicit rollback preview if the original directories are available.'
                : 'The manager stopped or restarted during this operation, so its Docker outcome is unknown.' };
    }
    return record;
  }

  // Clients render acknowledgement from this single server-side flag.
  #view(record) {
    if (!record) return null;
    const { recoveryHistory, actionHistory, previousContainerSpec, ...visible } = record;
    const rollbackRestoreIds = new Set(
      Object.values(recoveryHistory ?? {})
        .filter((historical) => rollbackableActions.has(historical?.action) && historical.recovery
          && typeof historical.id === 'string' && /^[a-f0-9-]{36}$/.test(historical.id))
        .map((historical) => historical.id),
    );
    if (record.status !== 'running' && rollbackableActions.has(record.action) && record.recovery
      && typeof record.id === 'string' && /^[a-f0-9-]{36}$/.test(record.id)) rollbackRestoreIds.add(record.id);
    if (record.status !== 'running' && record.action === 'rollback' && record.recovery
      && typeof record.rollbackOf === 'string' && /^[a-f0-9-]{36}$/.test(record.rollbackOf)) rollbackRestoreIds.add(record.rollbackOf);

    const historyById = new Map(
      (Array.isArray(actionHistory) ? actionHistory : [])
        .filter((item) => item && typeof item.id === 'string')
        .map((item) => [item.id, item]),
    );
    const rollbackTargets = [...rollbackRestoreIds].map((restoreId) => {
      let src = null;
      if (record.id === restoreId) {
        src = record;
      } else if (record.action === 'rollback' && record.rollbackOf === restoreId) {
        src = recoveryHistory?.[restoreId] ?? historyById.get(restoreId) ?? record;
      } else {
        src = recoveryHistory?.[restoreId] ?? historyById.get(restoreId) ?? null;
      }
      return {
        id: restoreId,
        action: src?.action ?? 'restore',
        label: src?.label ?? describeActionLabel(src ?? { action: 'restore' }),
        message: src?.message ?? '',
        directories: src?.recovery?.directories ?? src?.directories ?? null,
        finishedAt: src?.finishedAt ?? src?.startedAt ?? null,
        backupId: src?.preChangeBackupId ?? src?.targetBackupId ?? src?.backupId ?? null,
      };
    }).sort((a, b) => (Date.parse(b.finishedAt || 0) || 0) - (Date.parse(a.finishedAt || 0) || 0));

    return {
      ...visible,
      rollbackRestoreIds: [...rollbackRestoreIds],
      rollbackTargets,
      needsAcknowledgement: blocking(record),
    };
  }

  async records() {
    try {
      const { operations } = await this.#journal.read();
      return { error: null, get: (id) => this.#view(this.#effective(id, operations)) };
    } catch (error) {
      return { error: error.message, get: (id) => this.#view(this.#findRecord(id, {})) };
    }
  }

  async current(id) {
    return (await this.records()).get(id);
  }

  async acknowledge(id, operationId) {
    if (this.#active.has(id)) throw new OperationError('An operation is still running for this server.', 409);
    const { operations } = await this.#journal.read();
    const record = this.#effective(id, operations);
    const targetId = record?.serverId ?? id;
    if (this.#active.has(targetId)) throw new OperationError('An operation is still running for this server.', 409);
    if (!blocking(record) || record.id !== operationId) {
      throw new OperationError('There is no matching unacknowledged operation result.', 409);
    }
    const updated = { ...record, acknowledged: true };
    delete updated.journalUnresolved;
    await this.#journal.update((current) => {
      if (this.#active.has(targetId) || (current[targetId] && current[targetId].id !== operationId)) {
        throw new OperationError('The operation changed while acknowledging; refresh and retry.', 409);
      }
      return { ...current, [targetId]: updated };
    });
    this.#latest.set(targetId, updated);
    return this.#view(updated);
  }

  async request(id, action, requestBody = {}) {
    const { token, confirm } = requestBody;
    if (!journalActions.includes(action)) throw new OperationError('Unsupported operation.', 404);
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
      throw new OperationError('A current control token is required.', 400);
    }
    if (disruptive.has(action) && confirm !== true) {
      throw new OperationError(`Confirm the ${action} explicitly; it interrupts connected players.`, 400);
    }
    if (this.#active.has(id)) throw new OperationError('Another operation is already running for this server.', 409);
    const mutatesData = [
      'backup', 'restore', 'rollback', 'select', 'generate', 'apply-config', 'update-player-lists', 'update-credentials', 'prune-backups', 'apply-mods', 'upgrade',
    ].includes(action);
    if (mutatesData && this.#dataMutationId) {
      throw new OperationError('Another backup is already running; restore, rollback, selection, world generation, configuration apply and backup retention are serialized with backups.', 409);
    }
    const lockOwner = mutatesData ? randomUUID() : null;
    if (lockOwner) this.#dataMutationId = lockOwner;
    this.#active.add(id);
    let background = false;
    try {
      const { operations } = await this.#journal.read();
      const blocked = previousBlock(this.#effective(id, operations));
      const currentOperation = operations[id]?.status === 'running'
        ? { ...operations[id], status: 'interrupted', phase: 'interrupted',
          message: 'The manager stopped or restarted during this operation, so its outcome is unknown.' }
        : this.#effective(id, operations);
      const effectiveOperations = { ...operations, ...(currentOperation ? { [id]: currentOperation } : {}) };
      const rollbackTarget = action === 'rollback' ? rollbackRecord(id, effectiveOperations, requestBody.restoreOperationId) : null;
      const mayRollbackBlockedRestore = action === 'rollback' && rollbackTarget?.recovery
        && (rollbackableActions.has(operations[id]?.action) || operations[id]?.action === 'rollback');
      if (blocked && !mayRollbackBlockedRestore) throw new OperationError(blocked, 409);
      if (action === 'rollback' && (!rollbackTarget || rollbackTarget.serverId !== id
        || rollbackTarget.status === 'running' || !rollbackTarget.recovery)) {
        throw new OperationError('Rollback requires a completed or interrupted restore with a durable recovery record.', 409);
      }

      const record = {
        id: randomUUID(), serverId: id, action, status: 'running', phase: 'checking',
        message: 'Reinspecting the container before changing it.', warnings: [],
        startedAt: this.#now().toISOString(), finishedAt: null, acknowledged: false,
      };
      if (currentOperation?.selection) record.selection = { ...currentOperation.selection };
      if (['restore', 'select'].includes(action)) {
        record.previousSelection = currentOperation?.selection ? { ...currentOperation.selection } : null;
      }
      const recoveryHistory = { ...(currentOperation?.recoveryHistory ?? {}) };
      if (rollbackableActions.has(currentOperation?.action) && currentOperation.recovery) {
        const restored = { ...currentOperation };
        delete restored.recoveryHistory;
        delete restored.actionHistory;
        recoveryHistory[currentOperation.id] = restored;
      }
      if (Object.keys(recoveryHistory).length) record.recoveryHistory = recoveryHistory;
      const actionHistory = Array.isArray(currentOperation?.actionHistory)
        ? currentOperation.actionHistory.map((item) => ({ ...item }))
        : [];
      if (currentOperation && currentOperation.status !== 'running'
        && !actionHistory.some((item) => item?.id === currentOperation.id)) {
        actionHistory.unshift(summarizeHistoryItem(currentOperation));
      }
      if (actionHistory.length) record.actionHistory = actionHistory.slice(0, MAX_ACTION_HISTORY);
      if (action === 'backup') {
        if (requestBody.protected !== undefined && typeof requestBody.protected !== 'boolean') {
          throw new OperationError('Backup protected flag must be a boolean.', 400);
        }
        record.backupId = newBackupId(this.#now());
        if (requestBody.protected === true) record.protected = true;
      }
      if (action === 'prune-backups') {
        if (typeof requestBody.previewToken !== 'string') {
          throw new OperationError('A current retention preview fingerprint is required.', 400);
        }
      }
      if (action === 'apply-config') {
        const hasTemplateId = typeof requestBody.templateId === 'string' && requestBody.templateId.length > 0;
        const hasTargetFile = typeof requestBody.targetFile === 'string' && supportedConfigFiles.includes(requestBody.targetFile);
        if ((!hasTemplateId && !hasTargetFile) || typeof requestBody.previewToken !== 'string') {
          throw new OperationError('A current configuration preview and template ID or targetFile are required.', 400);
        }
        record.backupId = newBackupId(this.#now());
        record.templateId = hasTemplateId ? requestBody.templateId : null;
        if (hasTargetFile) record.targetFile = requestBody.targetFile;
      }
      if (action === 'apply-mods') {
        if (typeof requestBody.previewToken !== 'string') {
          throw new OperationError('A current mod preview fingerprint is required.', 400);
        }
        record.backupId = newBackupId(this.#now());
      }
      if (action === 'upgrade') {
        if (typeof requestBody.previewToken !== 'string' || typeof requestBody.targetImage !== 'string') {
          throw new OperationError('A current upgrade preview fingerprint and targetImage are required.', 400);
        }
        record.backupId = newBackupId(this.#now());
        record.previousServerId = id;
        record.previousServerIds = [id];
      }
      let playerListsParams = null;
      if (action === 'update-player-lists') {
        playerListsParams = validatePlayerListsInput(requestBody);
        record.backupId = newBackupId(this.#now());
      }
      let credentialsParams = null;
      if (action === 'update-credentials') {
        credentialsParams = validateCredentialsInput(requestBody.credentials);
        record.backupId = newBackupId(this.#now());
        record.updatedFields = credentialsParams.updatedFields;
      }
      let worldGenParams = null;
      if (action === 'generate') {
        worldGenParams = validateWorldGenRequest(requestBody);
        record.worldName = worldGenParams.name;
      }
      if (action === 'select') {
        if (typeof requestBody.uploadId !== 'string' || typeof requestBody.previewToken !== 'string') {
          throw new OperationError('A current selection preview and upload ID are required.', 400);
        }
        record.backupId = newBackupId(this.#now());
        record.uploadId = requestBody.uploadId;
      }
      if (action === 'restore') {
        if (typeof requestBody.backupId !== 'string' || typeof requestBody.previewToken !== 'string') {
          throw new OperationError('A current restore preview and backup ID are required.', 400);
        }
        record.backupId = newBackupId(this.#now());
        record.targetBackupId = requestBody.backupId;
      }
      if (action === 'rollback') {
        record.rollbackOf = requestBody.restoreOperationId;
        record.recovery = rollbackTarget.recovery;
        // A retried rollback targets the failed rollback record, so it must carry the selection to restore.
        if (Object.hasOwn(rollbackTarget, 'previousSelection')) {
          record.previousSelection = rollbackTarget.previousSelection ? { ...rollbackTarget.previousSelection } : null;
        }
      }
      try {
        await this.#journal.update((current) => ({ ...current, [id]: record }));
      } catch (error) {
        throw new OperationError(`${error.message} No Docker operation was started.`, error.statusCode ?? 503);
      }
      const previous = this.#latest.get(id);
      this.#latest.set(id, record);
      let evaluation;
      let context = null;
      try {
        evaluation = await this.#evaluate(id);
        if (!evaluation.registration) throw new OperationError('The container is not adopted.', 404);
        if (!evaluation.server) throw new OperationError('The registered container is missing.', 409);
        const lifecycle = lifecycleFor(evaluation, null);
        if (action === 'backup') {
          const entry = lifecycle.backup;
          if (!entry.available) throw new OperationError(entry.reason, 409);
          if (entry.token !== token) throw new OperationError('The container, registration or ownership state changed; refresh and retry.', 409);
          context = await this.#backupContext(evaluation);
          record.message = 'Reinspected the stopped container; preparing the backup.';
        } else if (action === 'generate') {
          const entry = lifecycle.generate;
          if (!entry.available) throw new OperationError(entry.reason, 409);
          if (entry.token !== token) throw new OperationError('The container, registration or ownership state changed; refresh and retry.', 409);
          context = await this.#generateContext(evaluation, worldGenParams);
          record.message = 'Reinspected the stopped container; preparing isolated world generation.';
        } else if (action === 'prune-backups') {
          context = await this.#pruneContext(evaluation, requestBody, currentOperation);
          const expected = restoreToken(evaluation.server, evaluation.registration, evaluation.ownership,
            action, id, context.preview.fingerprint);
          if (requestBody.previewToken !== context.preview.fingerprint || token !== expected) {
            throw new OperationError('The backup retention preview, backup inventory, policy or server state changed; preview again.', 409);
          }
          record.deleteCount = context.preview.delete.length;
          record.message = `Retention preview revalidated; preparing to prune ${context.preview.delete.length} expired backup(s).`;
        } else if (action === 'apply-config') {
          context = await this.#configApplyContext(evaluation, requestBody);
          const expected = restoreToken(evaluation.server, evaluation.registration, evaluation.ownership,
            action, `${context.template.targetFile}:${context.template.id}`, context.preview.fingerprint);
          if (requestBody.previewToken !== context.preview.fingerprint || token !== expected) {
            throw new OperationError('The configuration preview, live config or server state changed; preview again.', 409);
          }
          record.targetFile = context.template.targetFile;
          record.templateName = context.template.name;
          record.message = 'The configuration preview and stopped server were revalidated; creating a protected pre-change backup.';
        } else if (action === 'apply-mods') {
          context = await this.#modApplyContext(evaluation, requestBody);
          const expected = restoreToken(evaluation.server, evaluation.registration, evaluation.ownership,
            action, id, context.preview.fingerprint);
          if (requestBody.previewToken !== context.preview.fingerprint || token !== expected) {
            throw new OperationError('The mod preview, live mods, mod library or server state changed; preview again.', 409);
          }
          record.message = 'The mod deployment preview and stopped server were revalidated; creating a protected pre-change backup.';
        } else if (action === 'upgrade') {
          context = await this.#upgradeContext(evaluation, requestBody);
          const expected = restoreToken(evaluation.server, evaluation.registration, evaluation.ownership,
            action, context.targetImage, context.preview.fingerprint);
          if (requestBody.previewToken !== context.preview.fingerprint || token !== expected) {
            throw new OperationError('The upgrade preview, mods, image or server state changed; preview again.', 409);
          }
          record.targetImage = context.targetImage;
          record.targetVersion = context.targetVersion;
          record.previousImage = evaluation.server.image;
          record.previousImageId = evaluation.server.imageId;
          record.previousVersion = evaluation.server.version;
          record.autoUpgrade = Boolean(requestBody.autoUpgrade);
          record.message = `Revalidated upgrade preview to ${context.targetVersion ?? context.targetImage}; pulling target image.`;
        } else if (action === 'update-player-lists') {
          const entry = lifecycle.playerLists;
          if (!entry.available) throw new OperationError(entry.reason, 409);
          if (entry.token !== token) throw new OperationError('The container, registration or ownership state changed; refresh and retry.', 409);
          context = await this.#playerListsUpdateContext(evaluation, playerListsParams);
          record.message = 'Reinspected the stopped container; creating a protected pre-change backup before updating player lists.';
        } else if (action === 'update-credentials') {
          const entry = lifecycle.credentials;
          if (!entry.available) throw new OperationError(entry.reason, 409);
          if (entry.token !== token) throw new OperationError('The container, registration or ownership state changed; refresh and retry.', 409);
          context = await this.#credentialsUpdateContext(evaluation, credentialsParams);
          record.message = `Reinspected the stopped container; creating a protected pre-change backup before updating credentials (${credentialsParams.updatedFields.join(', ')}).`;
        } else if (action === 'select') {
          context = await this.#selectionContext(evaluation, requestBody.uploadId);
          const expected = restoreToken(evaluation.server, evaluation.registration, evaluation.ownership,
            action, requestBody.uploadId, context.preview.fingerprint);
          if (requestBody.previewToken !== context.preview.fingerprint || token !== expected) {
            throw new OperationError('The selection preview, upload or server state changed; preview again.', 409);
          }
          record.message = 'The uploaded archive and stopped server were revalidated; creating a protected pre-change backup.';
        } else if (action === 'restore') {
          context = await this.#restoreContext(evaluation, requestBody.backupId);
          const expected = restoreToken(evaluation.server, evaluation.registration, evaluation.ownership,
            action, requestBody.backupId, context.preview.fingerprint);
          if (requestBody.previewToken !== context.preview.fingerprint || token !== expected) {
            throw new OperationError('The restore preview, backup or server state changed; preview again.', 409);
          }
          record.message = 'The backup and stopped server were revalidated; creating a protected pre-change backup.';
        } else if (action === 'rollback') {
          context = await this.#rollbackContext(evaluation, rollbackTarget);
          const expected = restoreToken(evaluation.server, evaluation.registration, evaluation.ownership,
            action, rollbackTarget.id, context.preview.fingerprint);
          if (requestBody.previewToken !== context.preview.fingerprint || token !== expected) {
            throw new OperationError('The rollback preview or server state changed; preview again.', 409);
          }
          context.restoreOperation = rollbackTarget;
          record.message = 'The stopped server and rollback directories were revalidated.';
        } else {
          const entry = lifecycle.actions[action];
          if (!entry.available) throw new OperationError(entry.reason, 409);
          if (entry.token !== token) throw new OperationError('The container, registration or ownership state changed; refresh and retry.', 409);
        }
        record.serverName = evaluation.server.name;
        record.previousState = evaluation.server.state;
        if (lifecycle.restartPolicyWarning) record.warnings.push(lifecycle.restartPolicyWarning);
      } catch (error) {
        try {
          await this.#journal.update((current) => {
            if (operations[id]) current[id] = operations[id]; else delete current[id];
            return current;
          });
          if (previous) this.#latest.set(id, previous); else this.#latest.delete(id);
        } catch (writeError) {
          // The durable "running" record could not be replaced; a restored older result must not mask it.
          console.error('Operation journal restore failed:', writeError.message);
          this.#latest.set(id, { ...record, status: 'failed', phase: 'finished', journalUnresolved: true,
            finishedAt: new Date().toISOString(),
            message: `The request was rejected (${error.message}) before any Docker change, but the journal could not be restored.` });
        }
        throw error;
      }
      background = true;
      this.#execute(id, action, record, evaluation, context, lockOwner).catch((error) => {
        console.error('Lifecycle operation failed unexpectedly:', error.message);
        this.#active.delete(id);
        if (lockOwner && this.#dataMutationId === lockOwner) this.#dataMutationId = null;
      });
      return this.#view(record);
    } finally {
      if (!background) {
        this.#active.delete(id);
        if (lockOwner && this.#dataMutationId === lockOwner) this.#dataMutationId = null;
      }
    }
  }

  async previewRestore(id, backupId) {
    const evaluation = await this.#evaluate(id);
    if (!evaluation.registration || !evaluation.server) throw new OperationError('The adopted container is missing.', 404);
    const blocked = previousBlock(await this.current(id));
    if (blocked) throw new OperationError(blocked, 409);
    const context = await this.#restoreContext(evaluation, backupId);
    return {
      ...context.preview,
      token: restoreToken(evaluation.server, evaluation.registration, evaluation.ownership, 'restore', backupId, context.preview.fingerprint),
    };
  }

  async previewSelection(id, uploadId) {
    const evaluation = await this.#evaluate(id);
    if (!evaluation.registration || !evaluation.server) throw new OperationError('The adopted container is missing.', 404);
    const blocked = previousBlock(await this.current(id));
    if (blocked) throw new OperationError(blocked, 409);
    const context = await this.#selectionContext(evaluation, uploadId);
    return {
      ...context.preview,
      loadingMode: context.profile.loadingMode,
      warning: 'The current fixed-name save will be replaced; all other live data is preserved. Fixed-name mode does not automatically resume a newer autosave. The running world remains unknown.',
      token: restoreToken(evaluation.server, evaluation.registration, evaluation.ownership, 'select', uploadId, context.preview.fingerprint),
    };
  }

  async previewSelectionReview(id) {
    const { operations } = await this.#journal.read();
    const record = this.#effective(id, operations);
    if (!record?.selection) throw new OperationError('No persistent fixed-name selection is available to review.', 409);
    const blocked = previousBlock(record);
    if (blocked) throw new OperationError(blocked, 409);
    const evaluation = await this.#evaluate(id);
    if (!evaluation.registration || !evaluation.server) throw new OperationError('The adopted container is missing.', 404);
    const context = await this.#selectionContext(evaluation, record.selection.uploadId);
    if (context.profile.fingerprint !== record.selection.profileFingerprint
      || evaluation.server.imageId !== record.selection.imageId
      || context.preview.target !== record.selection.target
      || context.preview.uploadSha256 !== record.selection.uploadSha256) {
      throw new OperationError('The selected upload or fixed-name configuration changed; review is unavailable.', 409);
    }
    await this.#recheckRestore(id, evaluation, context);
    return {
      ...context.preview,
      previouslyAcceptedSha256: record.selection.acceptedSha256,
      hasStarted: record.selection.hasStarted,
      warning: 'The current fixed-name file is accepted without replacing it. The manager cannot distinguish legitimate Factorio saves from external writes. Newer autosaves are not loaded automatically.',
      token: restoreToken(evaluation.server, evaluation.registration, evaluation.ownership,
        'review-selection', record.selection.uploadId, context.preview.fingerprint),
    };
  }

  async confirmSelectionReview(id, body) {
    if (body?.confirm !== true || typeof body.previewToken !== 'string' || typeof body.token !== 'string') {
      throw new OperationError('A current confirmed selection review is required.', 400);
    }
    if (this.#active.has(id)) throw new OperationError('Another operation is already running for this server.', 409);
    this.#active.add(id);
    try {
      const { operations } = await this.#journal.read();
      const record = this.#effective(id, operations);
      if (!record?.selection) throw new OperationError('No persistent selection is available.', 409);
      const preview = await this.previewSelectionReview(id);
      if (preview.fingerprint !== body.previewToken || preview.token !== body.token) {
        throw new OperationError('The selection review changed; preview again.', 409);
      }
      const updated = { ...record, selection: { ...record.selection, acceptedSha256: preview.currentSha256, invalidated: false } };
      await this.#journal.update((current) => {
        if (!current[id] || current[id].id !== record.id || !same(current[id].selection, record.selection)) {
          throw new OperationError('The selection changed; preview again.', 409);
        }
        return { ...current, [id]: updated };
      });
      this.#latest.set(id, updated);
      return this.#view(updated);
    } finally { this.#active.delete(id); }
  }

  async previewRollback(id, restoreOperationId) {
    const evaluation = await this.#evaluate(id);
    if (!evaluation.registration || !evaluation.server) throw new OperationError('The adopted container is missing.', 404);
    const { operations } = await this.#journal.read();
    const effective = this.#effective(id, operations);
    const restoreOperation = rollbackRecord(id, { ...operations, ...(effective ? { [id]: effective } : {}) }, restoreOperationId);
    if (!restoreOperation || restoreOperation.serverId !== id
      || !restoreOperation.recovery || restoreOperation.status === 'running') {
      throw new OperationError('No completed or interrupted restore with a durable rollback path was found.', 409);
    }
    const context = await this.#rollbackContext(evaluation, restoreOperation);
    return {
      ...context.preview,
      token: restoreToken(evaluation.server, evaluation.registration, evaluation.ownership, 'rollback',
        restoreOperation.id, context.preview.fingerprint),
    };
  }

  async previewRetention(id, body = {}) {
    if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
      throw new RetentionError('Retention preview body must be a JSON object.', 400);
    }
    const evaluation = await this.#evaluate(id);
    if (!evaluation.registration || !evaluation.server) throw new OperationError('The adopted container is missing.', 404);
    const { operations } = await this.#journal.read();
    const record = this.#effective(id, operations);
    const blocked = previousBlock(record);
    if (blocked) throw new OperationError(blocked, 409);
    const context = await this.#pruneContext(evaluation, body ?? {}, record);
    return {
      ...context.preview,
      token: restoreToken(evaluation.server, evaluation.registration, evaluation.ownership,
        'prune-backups', id, context.preview.fingerprint),
    };
  }

  async readCurrentConfig(id, targetFile = 'server-settings.json') {
    if (typeof targetFile !== 'string' || !supportedConfigFiles.includes(targetFile)) {
      throw new ConfigTemplateError(
        `Unsupported target config file "${targetFile}". Supported files: ${supportedConfigFiles.join(', ')}.`,
        400,
      );
    }
    const evaluation = await this.#evaluate(id);
    if (!evaluation.registration || !evaluation.server) {
      throw new OperationError('The adopted container is missing.', 404);
    }
    if (evaluation.ownership.status !== 'verified' || evaluation.ownership.conflicts.length || evaluation.drift.length) {
      throw new OperationError('Reading live configuration requires verified ownership and an undrifted container.', 409);
    }
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!this.#backups || !location) {
      throw new OperationError('The verified server data mapping is unavailable.', 409);
    }
    const live = await this.#backups.readLiveConfig({
      view: location.view,
      child: location.child,
      targetFile,
    });
    return {
      serverId: id,
      serverName: evaluation.server.name,
      factorioVersion: evaluation.server.version,
      imageId: evaluation.server.imageId,
      targetFile,
      ...live,
    };
  }

  async readPlayerLists(id) {
    const evaluation = await this.#evaluate(id);
    if (!evaluation.registration || !evaluation.server) {
      throw new OperationError('The adopted container is missing.', 404);
    }
    if (evaluation.ownership.status !== 'verified' || evaluation.ownership.conflicts.length || evaluation.drift.length) {
      throw new OperationError('Reading player lists requires verified ownership and an undrifted container.', 409);
    }
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!this.#backups || !location) {
      throw new OperationError('The verified server data mapping is unavailable.', 409);
    }
    const lists = await this.#backups.readPlayerLists({
      view: location.view,
      child: location.child,
    });
    return {
      serverId: id,
      ...lists,
    };
  }

  async importTemplateFromServer(id, body = {}) {
    if (!this.#configTemplates) {
      throw new ConfigTemplateError('Configuration template store is unavailable.', 503);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.targetFile !== 'string') {
      throw new ConfigTemplateError('A valid targetFile is required to import a template from the server.', 400);
    }
    const current = await this.readCurrentConfig(id, body.targetFile);
    if (!current.exists) {
      throw new ConfigTemplateError(`The server does not currently have ${body.targetFile} in /factorio/config.`, 404);
    }
    if (!current.factorioVersion) {
      throw new ConfigTemplateError('The server Factorio version is unknown; cannot create a version-checked template.', 409);
    }
    const stamp = `${this.#now().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    const suffix = ` (${stamp})`;
    const defaultBase = `${current.serverName} ${body.targetFile}`;
    const defaultName = defaultBase.length + suffix.length <= 80
      ? `${defaultBase}${suffix}`
      : `${defaultBase.slice(0, 80 - suffix.length)}${suffix}`;
    const templateName = typeof body.name === 'string' && body.name.trim()
      ? body.name.trim().slice(0, 80)
      : defaultName;
    const template = await this.#configTemplates.importTemplate({
      name: templateName,
      targetFile: body.targetFile,
      factorioVersion: current.factorioVersion,
      imageId: body.pinImageId ? current.imageId : null,
      content: current.content,
    });
    return {
      template,
      strippedSecretFields: current.redactedSecretFields,
    };
  }

  async readConfigDefaults(id, targetFile = 'server-settings.json') {
    if (typeof targetFile !== 'string' || !supportedConfigFiles.includes(targetFile)) {
      throw new ConfigTemplateError(
        `Unsupported target config file "${targetFile}". Supported files: ${supportedConfigFiles.join(', ')}.`,
        400,
      );
    }
    const evaluation = await this.#evaluate(id);
    if (!evaluation.registration || !evaluation.server) {
      throw new OperationError('The adopted container is missing.', 404);
    }
    if (evaluation.ownership.status !== 'verified' || evaluation.ownership.conflicts.length || evaluation.drift.length) {
      throw new OperationError('Reading default configuration requires verified ownership and an undrifted container.', 409);
    }
    const loaded = await readServerConfigDefaults({
      socketPath: this.#socketPath,
      server: evaluation.server,
      targetFile,
    });
    return {
      serverId: id,
      serverName: evaluation.server.name,
      ...loaded,
    };
  }

  async readServerHistory(id, { auditEntries = [] } = {}) {
    const evaluation = await this.#evaluate(id);
    if (!evaluation.registration) {
      throw new OperationError('The container is not adopted.', 404);
    }
    const { operations } = await this.#journal.read();
    const record = this.#effective(id, operations);
    const view = this.#view(record);
    const rollbackById = new Map((view?.rollbackTargets ?? []).map((target) => [target.id, target]));
    const trackedIds = new Set([id, ...(Array.isArray(record?.previousServerIds) ? record.previousServerIds : [])]);

    const seenOpIds = new Set();
    const entries = [];
    const addOperationEntry = (item) => {
      if (!item || typeof item.id !== 'string' || seenOpIds.has(item.id)) return;
      seenOpIds.add(item.id);
      const rollbackTarget = rollbackById.get(item.id) ?? null;
      entries.push({
        id: item.id,
        source: 'operation',
        action: item.action,
        label: item.label ?? describeActionLabel(item),
        status: item.status ?? 'unknown',
        timestamp: item.finishedAt ?? item.startedAt ?? null,
        startedAt: item.startedAt ?? null,
        finishedAt: item.finishedAt ?? null,
        message: item.message ?? '',
        targetFile: item.targetFile ?? null,
        backupId: item.backupId ?? item.preChangeBackupId ?? item.targetBackupId ?? null,
        rollbackOf: item.rollbackOf ?? null,
        directories: item.directories ?? item.recovery?.directories ?? null,
        rollbackAvailable: Boolean(rollbackTarget),
        rollbackId: rollbackTarget?.id ?? null,
        rollbackDirectories: rollbackTarget?.directories ?? null,
      });
    };

    if (record) addOperationEntry(summarizeHistoryItem(record));
    for (const item of Array.isArray(record?.actionHistory) ? record.actionHistory : []) {
      addOperationEntry(item);
    }
    for (const item of Object.values(record?.recoveryHistory ?? {})) {
      if (item && typeof item === 'object') addOperationEntry(summarizeHistoryItem(item));
    }

    for (const audit of Array.isArray(auditEntries) ? auditEntries : []) {
      if (!audit || !trackedIds.has(audit.serverId)) continue;
      const friendlyLabel = auditEventLabel(audit);
      if (!friendlyLabel) continue;
      entries.push({
        id: `audit-${audit.timestamp}-${audit.event}`,
        source: 'audit',
        action: audit.event,
        label: friendlyLabel,
        status: Number.isInteger(audit.status) && audit.status >= 400 ? 'failed' : 'succeeded',
        timestamp: audit.timestamp ?? null,
        startedAt: audit.timestamp ?? null,
        finishedAt: audit.timestamp ?? null,
        message: audit.detail ?? `${audit.method ?? 'ACTION'} ${audit.path ?? ''}`.trim(),
        targetFile: null,
        backupId: null,
        rollbackOf: null,
        directories: null,
        rollbackAvailable: false,
        rollbackId: null,
        rollbackDirectories: null,
      });
    }

    entries.sort((a, b) => (Date.parse(b.timestamp || 0) || 0) - (Date.parse(a.timestamp || 0) || 0));
    return {
      serverId: id,
      entries: entries.slice(0, 40),
      rollbackTargets: view?.rollbackTargets ?? [],
    };
  }

  async previewConfigApply(id, body = {}) {
    const hasTemplateId = body && typeof body === 'object' && !Array.isArray(body)
      && typeof body.templateId === 'string' && body.templateId.length > 0;
    const hasTargetFile = body && typeof body === 'object' && !Array.isArray(body)
      && typeof body.targetFile === 'string' && body.targetFile.length > 0;
    if (!hasTemplateId && !hasTargetFile) {
      throw new ConfigTemplateError('A valid templateId or targetFile is required for configuration preview.', 400);
    }
    const evaluation = await this.#evaluate(id);
    if (!evaluation.registration || !evaluation.server) throw new OperationError('The adopted container is missing.', 404);
    const blocked = previousBlock(await this.current(id));
    if (blocked) throw new OperationError(blocked, 409);
    const context = await this.#configApplyContext(evaluation, body);
    return {
      ...context.preview,
      token: restoreToken(evaluation.server, evaluation.registration, evaluation.ownership, 'apply-config',
        `${context.template.targetFile}:${context.template.id}`, context.preview.fingerprint),
    };
  }

  async readServerMods(id) {
    const before = await this.#evaluate(id);
    if (!before.registration || !before.server) {
      throw new OperationError('The adopted container is missing.', 404);
    }
    if (before.ownership.status !== 'verified' || before.ownership.conflicts.length || before.drift.length) {
      throw new OperationError('Inspecting server mods requires verified ownership and an undrifted container.', 409);
    }
    const location = dataDirectoryFor(before.server, before.ownershipContext);
    if (!this.#backups || !location) {
      throw new OperationError('The verified server data mapping is unavailable.', 409);
    }
    const result = await this.#backups.inspectServerMods({
      view: location.view,
      child: location.child,
      serverVersion: before.server.version,
      modLibrary: this.#modLibrary,
    });
    const after = await this.#evaluate(id);
    const afterLocation = after.server && dataDirectoryFor(after.server, after.ownershipContext);
    if (!after.registration || !after.server || after.ownership.status !== 'verified'
      || after.ownership.conflicts.length || after.drift.length || !afterLocation
      || afterLocation.view !== location.view || afterLocation.child !== location.child
      || !same(after.registration, before.registration)) {
      throw new OperationError('The server ownership or data mapping changed during mod inspection.', 409);
    }
    return {
      serverId: id,
      serverName: before.server.name,
      ...result,
    };
  }

  async previewModsApply(id, body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ModError('Mod preview request body must be a JSON object.', 400);
    }
    const evaluation = await this.#evaluate(id);
    if (!evaluation.registration || !evaluation.server) throw new OperationError('The adopted container is missing.', 404);
    const blocked = previousBlock(await this.current(id));
    if (blocked) throw new OperationError(blocked, 409);
    const context = await this.#modApplyContext(evaluation, body);
    return {
      ...context.preview,
      token: restoreToken(evaluation.server, evaluation.registration, evaluation.ownership,
        'apply-mods', id, context.preview.fingerprint),
    };
  }

  async previewUpgrade(id, body = {}) {
    if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
      throw new UpdateError('Upgrade preview request body must be a JSON object.', 400);
    }
    const evaluation = await this.#evaluate(id);
    if (!evaluation.registration || !evaluation.server) throw new OperationError('The adopted container is missing.', 404);
    const blocked = previousBlock(await this.current(id));
    if (blocked) throw new OperationError(blocked, 409);
    const context = await this.#upgradeContext(evaluation, body ?? {});
    return {
      ...context.preview,
      token: restoreToken(evaluation.server, evaluation.registration, evaluation.ownership,
        'upgrade', context.targetImage, context.preview.fingerprint),
    };
  }

  async #upgradeContext(evaluation, body = {}) {
    const lifecycle = lifecycleFor(evaluation, null);
    if (!lifecycle.upgrade.available) {
      throw new OperationError(lifecycle.upgrade.reason, 409);
    }
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!this.#backups || !this.#registrations || !location) {
      throw new OperationError('The verified server data mapping or registration store is unavailable; upgrade is blocked.', 409);
    }
    const profile = await this.#restoreProfile(evaluation.server);
    if (!profile || !profile.loadingMode || profile.fingerprint !== await this.#configuration(evaluation.server)) {
      throw new OperationError('The upstream container configuration is unavailable or unsupported; upgrade is blocked.', 409);
    }

    const updateState = this.#updatePolicies
      ? await this.#updatePolicies.getServerState(evaluation.server.id)
      : { policy: { channel: 'stable', requireZeroPlayers: true, healthTimeoutSeconds: 150 }, failedVersions: [], lastCheck: null };

    let targetImage = body.targetImage !== undefined && body.targetImage !== null && body.targetImage !== ''
      ? validateTargetImageReference(body.targetImage)
      : null;
    let targetVersion = body.targetVersion !== undefined
      ? validateTargetVersionString(body.targetVersion)
      : null;

    if (!targetImage && targetVersion) {
      targetImage = `factoriotools/factorio:${targetVersion}`;
    }

    if (!targetImage) {
      const channel = body.channel ?? updateState.policy.channel;
      if (channel === 'pinned') {
        throw new OperationError('Update channel is pinned; specify targetVersion or targetImage explicitly or change the update channel.', 409);
      }
      const cached = updateState.lastCheck;
      if (cached && cached.channel === channel && cached.currentImageId === evaluation.server.imageId
        && cached.updateAvailable && cached.targetImage) {
        targetImage = validateTargetImageReference(cached.targetImage);
        targetVersion = targetVersion ?? cached.targetVersion ?? null;
      } else {
        const releases = await checkLatestReleases({ fetchReleasesFn: this.#fetchReleasesFn, nowFn: this.#now });
        let localImage = null;
        try {
          const inspected = await inspectImage(this.#socketPath, evaluation.server.image);
          localImage = { ...inspected, imageRef: evaluation.server.image };
        } catch {
          localImage = null;
        }
        const resolved = resolveTargetForChannel({
          server: evaluation.server,
          channel,
          releases,
          localImage,
        });
        if (!resolved.updateAvailable || !resolved.targetImage) {
          throw new OperationError(resolved.reason || 'No newer Factorio update is available for this channel.', 409);
        }
        targetImage = validateTargetImageReference(resolved.targetImage);
        targetVersion = targetVersion ?? resolved.targetVersion ?? null;
      }
    }

    let modCompatibilityWarnings = [];
    let compatibilityWarnings = [];
    let dependencyWarnings = [];
    try {
      const modsInfo = await this.#backups.inspectServerMods({
        view: location.view,
        child: location.child,
        serverVersion: targetVersion ?? evaluation.server.version,
        modLibrary: this.#modLibrary,
      });
      compatibilityWarnings = modsInfo.compatibilityWarnings ?? [];
      dependencyWarnings = modsInfo.dependencyWarnings ?? [];
      modCompatibilityWarnings = [...compatibilityWarnings, ...dependencyWarnings];
    } catch (error) {
      throw new OperationError(`Unable to verify live mods before upgrade: ${error.message}`, 409);
    }

    const disk = await this.#backups.diskStatus(location.view);
    if (disk.availableBytes !== null && disk.availableBytes < disk.reserveBytes) {
      throw new OperationError(disk.warningMessage || 'Insufficient free disk space for pre-upgrade backup.', 507);
    }

    const failedVersionBlocked = Boolean(
      (targetVersion && updateState.failedVersions.includes(targetVersion))
      || (targetImage && updateState.failedVersions.includes(targetImage)),
    );
    const warnings = [];
    if (failedVersionBlocked) {
      warnings.push(`Version ${targetVersion ?? targetImage} previously failed post-upgrade verification and was auto-rolled back.`);
    }
    if (disk.lowDiskWarning && disk.warningMessage) {
      warnings.push(disk.warningMessage);
    }
    if (profile.loadingMode.generateNewSave) {
      warnings.push('GENERATE_NEW_SAVE=true is configured; automatic save rollback on failure requires GENERATE_NEW_SAVE=false.');
    }
    for (const mw of modCompatibilityWarnings) {
      warnings.push(mw.message);
    }

    const fingerprint = createHash('sha256').update(JSON.stringify({
      serverId: evaluation.server.id,
      registration: evaluation.registration,
      mappingFingerprint: evaluation.ownership.mappingFingerprint,
      profileFingerprint: profile.fingerprint,
      currentImage: evaluation.server.image,
      currentImageId: evaluation.server.imageId,
      currentState: evaluation.server.state,
      targetImage,
      targetVersion,
    })).digest('hex');

    return {
      location,
      profile,
      configuration: profile.fingerprint,
      targetImage,
      targetVersion,
      policy: updateState.policy,
      autoUpgrade: Boolean(body.autoUpgrade),
      preview: {
        serverId: evaluation.server.id,
        currentVersion: evaluation.server.version ?? null,
        currentImage: evaluation.server.image,
        currentImageId: evaluation.server.imageId,
        targetVersion,
        targetImage,
        modCompatibilityWarnings,
        compatibilityWarnings,
        dependencyWarnings,
        failedVersionBlocked,
        warnings,
        backupRequired: true,
        requiresStop: evaluation.server.state === 'running',
        disk,
        fingerprint,
      },
    };
  }

  async #migrateServerIdentity(oldId, newId, record, { view, newServerSnapshot }) {
    if (oldId === newId) return;
    this.#active.add(newId);
    await this.#registrations.replaceRegistration(oldId, newServerSnapshot);
    await this.#backups.migrateServerDataDirectories(view, oldId, newId);
    await this.#retentionPolicies?.migrateServerId(oldId, newId);
    await this.#configTemplates?.migrateServerId(oldId, newId);
    await this.#updatePolicies?.migrateServerId(oldId, newId);

    const prevIds = Array.isArray(record.previousServerIds) ? [...record.previousServerIds] : [];
    if (!prevIds.includes(oldId)) prevIds.push(oldId);
    record.previousServerIds = prevIds;
    record.serverId = newId;
    record.newServerId = newId;
    if (record.recovery) {
      record.recovery = { ...record.recovery, serverId: newId };
    }
    if (record.recoveryHistory && typeof record.recoveryHistory === 'object') {
      for (const historical of Object.values(record.recoveryHistory)) {
        if (historical && typeof historical === 'object') {
          historical.serverId = newId;
          if (historical.recovery) historical.recovery.serverId = newId;
        }
      }
    }
    await this.#journal.update((current) => {
      const next = { ...current };
      delete next[oldId];
      next[newId] = { ...record };
      return next;
    });
    this.#latest.delete(oldId);
    this.#latest.set(newId, { ...record });
  }

  async #upgrade(id, record, before, context) {
    const trackedIds = new Set([id]);
    const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    // 1. Pull target image and verify metadata BEFORE stopping or mutating the running server.
    record.phase = 'pulling-image';
    record.message = `Pulling target Factorio image ${context.targetImage} before modifying the server.`;
    await this.#journal.update((current) => ({ ...current, [id]: { ...current[id], ...record } }));
    let pulledImage;
    try {
      await pullFactorioImage(this.#socketPath, context.targetImage);
      pulledImage = await inspectImage(this.#socketPath, context.targetImage);
    } catch (error) {
      return {
        status: 'failed',
        finalServerId: id,
        trackedIds: [...trackedIds],
        message: `Upgrade aborted before stopping the server: unable to pull or inspect ${context.targetImage} (${error.message}).`,
      };
    }

    const pulledVersion = typeof pulledImage.labels?.['factorio.version'] === 'string' && pulledImage.labels['factorio.version']
      ? pulledImage.labels['factorio.version'].trim()
      : null;
    if (context.targetVersion && pulledVersion && pulledVersion !== context.targetVersion) {
      return {
        status: 'failed',
        finalServerId: id,
        trackedIds: [...trackedIds],
        message: `Upgrade aborted before stopping the server: pulled image ${context.targetImage} reports factorio.version "${pulledVersion}", expected "${context.targetVersion}".`,
      };
    }
    const targetVersion = pulledVersion ?? context.targetVersion ?? null;
    if (pulledImage.id === before.server.imageId && context.targetImage === before.server.image) {
      return {
        status: 'failed',
        finalServerId: id,
        trackedIds: [...trackedIds],
        message: `Target image ${context.targetImage} has the same digest (${pulledImage.id.slice(0, 19)}) as the current container; no upgrade was performed.`,
      };
    }

    // 2. If running, verify RCON zero-players for unattended auto-upgrades, notify, and stop gracefully.
    let activeEvaluation = before;
    if (before.server.state === 'running') {
      if (context.autoUpgrade && context.policy.requireZeroPlayers) {
        if (!this.#checkRconPlayersFn) {
          return {
            status: 'failed',
            finalServerId: id,
            trackedIds: [...trackedIds],
            message: 'Unattended auto-upgrade skipped: local RCON zero-player verification is unavailable.',
          };
        }
        let rconStatus;
        try {
          rconStatus = await this.#checkRconPlayersFn(id, before);
        } catch (error) {
          rconStatus = { available: false, reason: error.message };
        }
        if (!rconStatus?.available || rconStatus.onlineCount !== 0) {
          return {
            status: 'failed',
            finalServerId: id,
            trackedIds: [...trackedIds],
            message: rconStatus?.available
              ? `Unattended auto-upgrade skipped because ${rconStatus.onlineCount} player(s) are currently online.`
              : `Unattended auto-upgrade skipped because RCON player check failed (${rconStatus?.reason ?? 'unavailable'}).`,
          };
        }
      }

      if (this.#announceRconFn) {
        await this.#announceRconFn(
          id,
          before,
          `Server upgrading to Factorio ${targetVersion ?? context.targetImage}; stopping shortly.`,
        ).catch(() => {});
      }

      const stopped = await this.#step(id, 'stop', record, before.server);
      if (stopped.status !== 'succeeded' || stopped.after?.state !== 'exited' || stopped.after?.exitCode !== 0) {
        return {
          status: stopped.status === 'uncertain' ? 'uncertain' : 'failed',
          forced: stopped.forced,
          finalServerId: id,
          trackedIds: [...trackedIds],
          message: `Upgrade aborted during graceful stop: ${stopped.message}`,
        };
      }
      activeEvaluation = await this.#evaluate(id);
      if (!activeEvaluation.registration || !activeEvaluation.server
        || !stoppedStates.has(activeEvaluation.server.state)
        || activeEvaluation.ownership.status !== 'verified'
        || activeEvaluation.ownership.conflicts.length
        || activeEvaluation.drift.length
        || !same(activeEvaluation.registration, before.registration)) {
        return {
          status: 'uncertain',
          finalServerId: id,
          trackedIds: [...trackedIds],
          message: 'Container state, ownership or registration changed while stopping for upgrade; container remains stopped.',
        };
      }
    }

    // 3. Create verified protected pre-upgrade backup.
    record.phase = 'backing-up';
    record.message = 'Creating protected pre-upgrade backup before recreating the container.';
    await this.#journal.update((current) => ({ ...current, [id]: { ...current[id], ...record } }));
    const backupOutcome = await this.#backup(
      id,
      record,
      activeEvaluation,
      { location: context.location, configuration: context.configuration },
      true,
      { allowEmptySaves: true },
    );
    if (backupOutcome.status !== 'succeeded') {
      return {
        status: backupOutcome.status,
        finalServerId: id,
        trackedIds: [...trackedIds],
        message: `Upgrade aborted because the protected pre-upgrade backup failed: ${backupOutcome.message}`,
      };
    }

    record.preChangeBackupId = record.backupId;
    record.targetImageId = pulledImage.id;
    record.targetVersion = targetVersion;

    // 4. Inspect full container spec and persist durably BEFORE removing the old container.
    let oldSpec;
    try {
      oldSpec = await inspectContainerFull(this.#socketPath, id);
      if (oldSpec.State?.Running) {
        return {
          status: 'failed',
          finalServerId: id,
          trackedIds: [...trackedIds],
          message: 'The container started unexpectedly before recreation; upgrade aborted.',
        };
      }
    } catch (error) {
      return {
        status: 'uncertain',
        finalServerId: id,
        trackedIds: [...trackedIds],
        message: `Could not capture container specification before recreation (${error.message}); protected backup ${record.preChangeBackupId} was preserved.`,
      };
    }

    record.previousContainerSpec = oldSpec;
    record.phase = 'recreating';
    record.message = `Protected backup ${record.preChangeBackupId} verified; recreating container on ${context.targetImage}.`;
    await this.#journal.update((current) => ({ ...current, [id]: { ...current[id], ...record } }));

    let currentId = id;
    const performRollback = async (errorExcerpt) => {
      record.phase = 'rolling-back';
      record.message = `Upgrade verification failed (${errorExcerpt}); automatically downgrading to ${record.previousVersion ?? record.previousImageId} and restoring backup ${record.preChangeBackupId}.`;
      await this.#journal.update((current) => ({ ...current, [currentId]: { ...current[currentId], ...record } }));

      if (currentId !== id) {
        try {
          await controlContainer(this.#socketPath, currentId, 'stop', {
            graceSeconds: this.#grace,
            timeoutMs: (this.#grace * 1000) + this.#margin,
          });
        } catch {
          // Container may already be exited or failed to start; verify via inspect below.
        }
      }

      let restoredId;
      try {
        const specForRollback = currentId === id
          ? oldSpec
          : await inspectContainerFull(this.#socketPath, currentId).catch(() => oldSpec);
        const recreatedOld = await recreateManagedContainer(this.#socketPath, specForRollback, {
          name: before.server.name,
          newImage: record.previousImageId,
          managedImageLabel: record.previousImage,
        });
        restoredId = recreatedOld.id;
        trackedIds.add(restoredId);
      } catch (rollbackCreateErr) {
        return {
          status: 'uncertain',
          finalServerId: currentId,
          trackedIds: [...trackedIds],
          upgradeResult: {
            rolledBack: false,
            failedVersion: targetVersion,
            failedImage: context.targetImage,
            failedImageId: pulledImage.id,
            restoredVersion: record.previousVersion,
            restoredImageId: record.previousImageId,
            errorExcerpt,
          },
          message: `Upgrade failed (${errorExcerpt}) and automatic downgrade container recreation failed (${rollbackCreateErr.message}). Protected backup ${record.preChangeBackupId} and previous imageId ${record.previousImageId} are recorded in the journal.`,
        };
      }

      try {
        const restoredSnapshot = await this.#inspectUnregisteredServer(restoredId);
        if (!restoredSnapshot) {
          throw new OperationError('Downgraded container was not visible in Docker inventory.', 503);
        }
        await this.#migrateServerIdentity(currentId, restoredId, record, {
          view: context.location.view,
          newServerSnapshot: restoredSnapshot,
        });
        currentId = restoredId;

        if (backupOutcome.hasSaves) {
          const restoredEval = await this.#evaluate(restoredId);
          const restoredProfile = await this.#restoreProfile(restoredEval.server);
          if (!restoredEval.server || !restoredProfile) {
            throw new OperationError('Downgraded container profile could not be verified before backup restore.', 409);
          }
          const restoreBundledCheck = (name) => isContainerBundledMod({
            socketPath: this.#socketPath,
            server: restoredEval.server,
            modName: name,
          });
          const restorePreview = await this.#backups.previewRestore({
            view: context.location.view,
            child: context.location.child,
            serverId: restoredId,
            backupId: record.preChangeBackupId,
            loadingMode: restoredProfile.loadingMode,
            imageId: record.previousImageId,
            isBundledMod: restoreBundledCheck,
          });
          await this.#backups.restore({
            view: context.location.view,
            child: context.location.child,
            serverId: restoredId,
            backupId: record.preChangeBackupId,
            operationId: record.id,
            loadingMode: restoredProfile.loadingMode,
            imageId: record.previousImageId,
            expectedFingerprint: restorePreview.fingerprint,
            preChangeBackupId: record.preChangeBackupId,
            isBundledMod: restoreBundledCheck,
            recheck: async () => {},
            onState: async (state) => {
              if (state.recovery) record.recovery = state.recovery;
              record.rollbackRecoveryState = state;
              await this.#journal.update((current) => ({ ...current, [restoredId]: { ...current[restoredId], ...record } }));
            },
          });
        }

        await controlContainer(this.#socketPath, restoredId, 'start', {
          graceSeconds: this.#grace,
          timeoutMs: this.#margin,
        });
        if (this.#settle) await sleepMs(this.#settle);
        const verifyRestored = await inspectContainerFull(this.#socketPath, restoredId);
        if (!verifyRestored.State?.Running) {
          throw new OperationError(`Downgraded container exited with code ${verifyRestored.State?.ExitCode}.`, 409);
        }

        await this.#updatePolicies?.addFailedVersion(
          restoredId,
          [targetVersion, pulledImage.id].filter(Boolean),
        );
      } catch (restoreErr) {
        await this.#updatePolicies?.addFailedVersion(
          currentId,
          [targetVersion, pulledImage.id].filter(Boolean),
        ).catch(() => {});
        return {
          status: 'uncertain',
          finalServerId: currentId,
          trackedIds: [...trackedIds],
          upgradeResult: {
            rolledBack: false,
            failedVersion: targetVersion,
            failedImage: context.targetImage,
            failedImageId: pulledImage.id,
            restoredVersion: record.previousVersion,
            restoredImageId: record.previousImageId,
            restoredBackupId: record.preChangeBackupId,
            errorExcerpt,
          },
          message: `Upgrade failed (${errorExcerpt}); container was recreated on ${record.previousImageId}, but pre-upgrade backup restore or restart failed (${restoreErr.message}).`,
        };
      }

      return {
        status: 'failed',
        finalServerId: restoredId,
        trackedIds: [...trackedIds],
        upgradeResult: {
          rolledBack: true,
          failedVersion: targetVersion,
          failedImage: context.targetImage,
          failedImageId: pulledImage.id,
          restoredVersion: record.previousVersion,
          restoredImage: record.previousImage,
          restoredImageId: record.previousImageId,
          restoredBackupId: record.preChangeBackupId,
          errorExcerpt,
        },
        message: `Upgrade to ${targetVersion ?? context.targetImage} failed (${errorExcerpt}). Automatically downgraded container to ${record.previousVersion ?? record.previousImageId}, restored pre-upgrade backup ${record.preChangeBackupId}, and restarted the previous version.`,
      };
    };

    let newId;
    try {
      const recreated = await recreateManagedContainer(this.#socketPath, oldSpec, {
        name: before.server.name,
        newImage: context.targetImage,
      });
      newId = recreated.id;
      trackedIds.add(newId);
      const newSnapshot = await this.#inspectUnregisteredServer(newId);
      if (!newSnapshot) {
        throw new OperationError('Recreated container was not found in Docker discovery.', 503);
      }
      await this.#migrateServerIdentity(id, newId, record, {
        view: context.location.view,
        newServerSnapshot: newSnapshot,
      });
      currentId = newId;
    } catch (error) {
      return performRollback(`container recreation failed: ${error.message}`);
    }

    // 5. Start the upgraded container.
    record.phase = 'starting';
    record.message = `Starting upgraded container ${newId.slice(0, 12)} on ${context.targetImage}.`;
    await this.#journal.update((current) => ({ ...current, [newId]: { ...current[newId], ...record } }));
    try {
      await controlContainer(this.#socketPath, newId, 'start', {
        graceSeconds: this.#grace,
        timeoutMs: this.#margin,
      });
    } catch (error) {
      return performRollback(`failed to start upgraded container: ${error.message}`);
    }

    // 6. Post-upgrade health & startup log verification.
    record.phase = 'verifying-health';
    record.message = `Verifying container health and startup logs for ${targetVersion ?? context.targetImage}.`;
    await this.#journal.update((current) => ({ ...current, [newId]: { ...current[newId], ...record } }));

    const healthTimeoutMs = this.#upgradeHealthTimeoutMsOverride ?? (context.policy.healthTimeoutSeconds * 1000);
    const startMs = Date.now();
    const deadline = startMs + healthTimeoutMs;
    let verificationPassed = false;
    let verificationError = null;

    while (Date.now() < deadline) {
      let details;
      try {
        details = await inspectContainerFull(this.#socketPath, newId);
      } catch (error) {
        verificationError = `Unable to inspect upgraded container: ${error.message}`;
        break;
      }

      const logs = await readContainerLogs(this.#socketPath, newId, AbortSignal.timeout(5000)).catch(() => ({ text: '' }));
      const fatalLog = scanLogsForFatalErrors(logs.text);
      if (fatalLog) {
        verificationError = fatalLog;
        break;
      }

      if (!details.State?.Running) {
        verificationError = `Container exited unexpectedly with code ${details.State?.ExitCode ?? 'unknown'}`;
        break;
      }

      const healthStatus = details.State?.Health?.Status ?? null;
      if (healthStatus === 'unhealthy') {
        verificationError = 'Docker healthcheck reported unhealthy';
        break;
      }
      if (healthStatus === 'healthy') {
        verificationPassed = true;
        break;
      }
      if (healthStatus === null && (Date.now() - startMs) >= Math.min(healthTimeoutMs, this.#upgradeNoHealthcheckWaitMs)) {
        verificationPassed = true;
        break;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepMs(Math.min(this.#upgradePollMs, remaining));
    }

    if (!verificationPassed) {
      return performRollback(verificationError || `Container did not pass health verification within ${Math.round(healthTimeoutMs / 1000)} s`);
    }

    if (this.#updatePolicies) {
      const existingUpdate = await this.#updatePolicies.getServerState(newId).catch(() => null);
      if (existingUpdate?.lastCheck) {
        await this.#updatePolicies.recordCheckResult(newId, {
          ...existingUpdate.lastCheck,
          serverId: newId,
          currentVersion: targetVersion,
          currentImage: context.targetImage,
          currentImageId: pulledImage.id,
          updateAvailable: false,
          reason: `Upgraded to ${targetVersion ?? context.targetImage}.`,
        }).catch(() => {});
      }
    }

    return {
      status: 'succeeded',
      finalServerId: newId,
      trackedIds: [...trackedIds],
      upgradeResult: {
        rolledBack: false,
        previousVersion: record.previousVersion,
        previousImage: record.previousImage,
        previousImageId: record.previousImageId,
        newVersion: targetVersion,
        newImage: context.targetImage,
        newImageId: pulledImage.id,
        preUpgradeBackupId: record.preChangeBackupId,
      },
      message: `Upgraded server to ${targetVersion ?? context.targetImage} (${pulledImage.id.slice(0, 19)}), verified container health/logs, and retained protected pre-upgrade backup ${record.preChangeBackupId}.`,
    };
  }

  async #execute(id, action, record, before, context, lockOwner) {
    let outcome;
    try {
      if (action === 'backup') outcome = await this.#backup(id, record, before, context, record.protected === true);
      else if (action === 'prune-backups') outcome = await this.#pruneBackups(id, record, before, context);
      else if (action === 'generate') outcome = await this.#generate(id, record, before, context);
      else if (action === 'apply-config') outcome = await this.#applyConfig(id, record, before, context);
      else if (action === 'apply-mods') outcome = await this.#applyMods(id, record, before, context);
      else if (action === 'upgrade') outcome = await this.#upgrade(id, record, before, context);
      else if (action === 'update-player-lists') outcome = await this.#updatePlayerLists(id, record, before, context);
      else if (action === 'update-credentials') outcome = await this.#updateCredentials(id, record, before, context);
      else if (action === 'select') outcome = await this.#select(id, record, before, context);
      else if (action === 'restore') outcome = await this.#restore(id, record, before, context);
      else if (action === 'rollback') outcome = await this.#rollback(id, record, before, context);
      else if (action === 'restart') outcome = await this.#restart(id, record, before);
      else outcome = await this.#step(id, action, record, before.server);
    } catch (error) {
      console.error('Lifecycle operation failed unexpectedly:', error.message);
      outcome = { status: 'uncertain', message: 'The operation could not be verified.' };
    }
    const finalId = outcome.finalServerId ?? record.serverId ?? id;
    const final = { ...record, serverId: finalId, status: outcome.status, phase: 'finished', message: outcome.message,
      finishedAt: this.#now().toISOString() };
    if (outcome.status === 'succeeded' && ['start', 'restart'].includes(action) && final.selection) {
      delete final.selection;
    }
    if (outcome.upload) final.generatedUpload = outcome.upload;
    if (outcome.pruneResult) final.pruneResult = outcome.pruneResult;
    if (outcome.upgradeResult) final.upgradeResult = outcome.upgradeResult;
    if (outcome.status === 'succeeded' && action === 'upgrade' && final.selection) {
      final.selection = { ...final.selection, invalidated: true };
    }
    if (outcome.status === 'succeeded' && action === 'restore' && final.selection) {
      final.selection = { ...final.selection, invalidated: true };
      final.message += ' The previous selection needs explicit review before another start.';
    }
    if (outcome.status === 'succeeded' && action === 'rollback') {
      if (Object.hasOwn(context.restoreOperation, 'previousSelection')) {
        if (context.restoreOperation.previousSelection) final.selection = { ...context.restoreOperation.previousSelection };
        else delete final.selection;
        final.message += ' The selection state was returned to its pre-operation state.';
      }
      if (final.selection && (final.selection.hasStarted || final.selection.startAttempted)) {
        delete final.selection;
      }
    }
    if (outcome.forced || (['backup', 'restore', 'rollback', 'select', 'generate', 'apply-config', 'update-player-lists', 'update-credentials', 'prune-backups', 'apply-mods', 'upgrade'].includes(action) && outcome.status !== 'succeeded')) final.requiresAcknowledgement = true;
    try {
      await this.#journal.update((current) => {
        const next = { ...current };
        if (finalId !== id) delete next[id];
        for (const oldId of final.previousServerIds ?? []) {
          if (oldId !== finalId) delete next[oldId];
        }
        next[finalId] = final;
        return next;
      });
    } catch (error) {
      // The durable record still says "running"; stay blocked until acknowledgement saves a result.
      final.journalUnresolved = true;
      if (action === 'select' && final.status === 'succeeded') {
        final.status = 'uncertain';
        final.requiresAcknowledgement = true;
        final.message = 'The uploaded save was installed, but selection state was not saved durably. The server remains blocked; use the retained rollback path.';
      }
      final.warnings = [...final.warnings, action === 'select' && final.recovery
        ? 'The final result could not be saved durably. Controls stay blocked until explicit rollback.'
        : 'The final result could not be saved durably. Controls stay blocked until it is acknowledged and saved.'];
      console.error('Operation journal update failed:', error.message);
    }
    if (finalId !== id) this.#latest.delete(id);
    for (const oldId of final.previousServerIds ?? []) {
      if (oldId !== finalId) this.#latest.delete(oldId);
    }
    this.#latest.set(finalId, final);
    for (const tracked of outcome.trackedIds ?? [id, finalId]) {
      this.#active.delete(tracked);
    }
    this.#active.delete(id);
    this.#active.delete(finalId);
    if (lockOwner && this.#dataMutationId === lockOwner) this.#dataMutationId = null;
  }

  #referencedBackupIds(record) {
    const ids = new Set();
    const add = (value) => { if (typeof value === 'string' && value.length > 0) ids.add(value); };
    const collect = (entry) => {
      if (!entry || typeof entry !== 'object') return;
      if (entry.status !== 'succeeded' || blocking(entry)) add(entry.backupId);
      add(entry.targetBackupId);
      add(entry.preChangeBackupId);
      if (entry.recovery && typeof entry.recovery === 'object') {
        add(entry.recovery.backupId);
        add(entry.recovery.targetBackupId);
      }
    };
    collect(record);
    if (record?.recoveryHistory && typeof record.recoveryHistory === 'object') {
      for (const historical of Object.values(record.recoveryHistory)) {
        collect(historical);
      }
    }
    return [...ids].sort();
  }

  async #pruneContext(evaluation, body = {}, record = null) {
    const lifecycle = lifecycleFor(evaluation, null);
    if (lifecycle.blockedReason) throw new OperationError(lifecycle.blockedReason, 409);
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!this.#backups || !this.#retentionPolicies || !location) {
      throw new OperationError('The verified server data mapping or retention policy store is unavailable.', 409);
    }
    const config = await this.#retentionPolicies.getServerConfig(evaluation.server.id);
    const policy = body.policy !== undefined ? validateRetentionPolicy(body.policy) : config.policy;
    const [listing, disk] = await Promise.all([
      this.#backups.list(location.view, evaluation.server.id),
      this.#backups.diskStatus(location.view, policy.lowDiskBytes),
    ]);
    const referencedBackupIds = this.#referencedBackupIds(record);
    const plan = evaluateRetention({
      backups: listing.backups,
      incomplete: listing.incomplete,
      unrecognized: listing.unrecognized,
      policy,
      now: this.#now(),
      protectedBackupIds: config.protectedBackupIds,
      referencedBackupIds,
    });
    const warnings = [];
    if (disk.lowDiskWarning && disk.warningMessage) warnings.push(disk.warningMessage);
    if (plan.skipped.length > 0) {
      warnings.push(`${plan.skipped.length} incomplete or invalid backup entr${plan.skipped.length === 1 ? 'y was' : 'ies were'} skipped and will not be deleted automatically.`);
    }
    if (plan.unrecognizedCount > 0) {
      warnings.push(`${plan.unrecognizedCount} unrecognized entr${plan.unrecognizedCount === 1 ? 'y' : 'ies'} in the backup directory will not be deleted.`);
    }
    const fingerprint = createHash('sha256').update(JSON.stringify({
      serverId: evaluation.server.id,
      policy: plan.policy,
      protectedBackupIds: config.protectedBackupIds,
      referencedBackupIds,
      inventory: listing.backups.map((b) => ({
        id: b.id,
        status: b.status,
        createdAt: b.createdAt ?? null,
        totalBytes: b.totalBytes ?? null,
        protected: b.protected === true,
      })),
      incompleteIds: listing.incomplete.map((i) => i.id),
      unrecognized: listing.unrecognized,
      deleteIds: plan.delete.map((d) => d.id),
    })).digest('hex');
    return {
      location,
      policy: plan.policy,
      config,
      referencedBackupIds,
      preview: { ...plan, disk, warnings, fingerprint },
    };
  }

  async #pruneBackups(id, record, before, context) {
    const recheck = async () => {
      let evaluation;
      try {
        evaluation = await this.#evaluate(id);
      } catch {
        throw new BackupError('The container could not be reinspected during backup retention; pruning stopped.', 'uncertain');
      }
      const location = evaluation.server && dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
      if (!evaluation.registration || !evaluation.server || !location
        || location.view !== context.location.view || location.child !== context.location.child
        || evaluation.ownership.status !== 'verified' || evaluation.ownership.conflicts.length
        || evaluation.ownership.mappingFingerprint !== before.ownership.mappingFingerprint
        || evaluation.drift.length || !same(evaluation.registration, before.registration)) {
        throw new BackupError('The server registration, ownership or data mapping changed during backup retention; pruning stopped.');
      }
    };
    const deleteIds = context.preview.delete.map((item) => item.id);
    if (deleteIds.length === 0) {
      const disk = await this.#backups.diskStatus(context.location.view, context.policy.lowDiskBytes).catch(() => context.preview.disk);
      if (disk?.lowDiskWarning && disk.warningMessage) record.warnings.push(disk.warningMessage);
      return {
        status: 'succeeded',
        pruneResult: { deleted: [], failed: [], reclaimedBytes: 0, disk },
        message: `No backups matched the retention policy for deletion; all ${context.preview.keep.length} complete backup(s) were preserved.`,
      };
    }
    record.phase = 'pruning';
    record.message = `Deleting ${deleteIds.length} expired backup(s) under verified retention policy.`;
    try {
      const result = await this.#backups.deleteBackups({
        view: context.location.view,
        serverId: id,
        backupIds: deleteIds,
        recheck,
      });
      const disk = await this.#backups.diskStatus(context.location.view, context.policy.lowDiskBytes).catch(() => context.preview.disk);
      if (disk?.lowDiskWarning && disk.warningMessage) record.warnings.push(disk.warningMessage);
      if (result.failed.length > 0) {
        const failedSummary = result.failed.map((item) => `${item.id}: ${item.error}`).join('; ');
        return {
          status: 'failed',
          pruneResult: { ...result, disk },
          message: `Backup retention prune completed with errors: deleted ${result.deleted.length} backup(s) (${result.reclaimedBytes} bytes reclaimed), failed to delete ${result.failed.length} backup(s) (${failedSummary}).`,
        };
      }
      return {
        status: 'succeeded',
        pruneResult: { ...result, disk },
        message: `Deleted ${result.deleted.length} expired backup(s) (${result.reclaimedBytes} bytes reclaimed). ${context.preview.keep.length} backup(s) preserved.`,
      };
    } catch (error) {
      if (!(error instanceof BackupError)) {
        console.error('Backup retention prune failed unexpectedly:', error.message);
        return { status: 'uncertain', message: 'Backup retention prune could not be verified; inspect the backup list.' };
      }
      return { status: error.outcome, message: error.message };
    }
  }

  async #backupContext(evaluation) {
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!this.#backups || !location) throw new OperationError('The verified server data mapping is unavailable; no backup was started.', 409);
    const configuration = await this.#configuration(evaluation.server);
    if (!configuration) {
      throw new OperationError('The inspected save configuration is missing, ambiguous or unsupported; no backup was started.', 409);
    }
    return { location, configuration };
  }

  async #generateContext(evaluation, params) {
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    const hostRoot = hostDataRootFor(evaluation.ownershipContext);
    if (!location || !hostRoot) {
      throw new OperationError('The verified server data mapping or host root is unavailable; no world generation was started.', 409);
    }
    if (typeof evaluation.server.imageId !== 'string' || !evaluation.server.imageId) {
      throw new OperationError('The Factorio image identity is unavailable; world generation was blocked.', 409);
    }
    const configuration = await this.#configuration(evaluation.server);
    if (!configuration) {
      throw new OperationError('The inspected save configuration is missing, ambiguous or unsupported; no world generation was started.', 409);
    }
    return { location, hostRoot, configuration, params };
  }

  async #generate(id, record, before, context) {
    const unchanged = (value, other, fields) => fields.every((field) => same(value[field], other[field]));
    const recheck = async () => {
      let evaluation;
      let configuration;
      try {
        evaluation = await this.#evaluate(id);
        if (evaluation.server) configuration = await this.#configuration(evaluation.server);
      } catch {
        throw new WorldGenError('The container could not be reinspected during world generation; no live data was modified.', 'uncertain');
      }
      if (!evaluation.registration || !evaluation.server) {
        throw new WorldGenError('The container is no longer present; generated world was discarded and no live data was modified.');
      }
      const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
      const hostRoot = hostDataRootFor(evaluation.ownershipContext);
      const entry = lifecycleFor(evaluation, null).generate;
      if (!entry.available || !location || location.view !== context.location.view || location.child !== context.location.child
        || hostRoot !== context.hostRoot || configuration !== context.configuration
        || !same(evaluation.registration, before.registration)
        || evaluation.ownership.mappingFingerprint !== before.ownership.mappingFingerprint
        || !unchanged(evaluation.server, before.server, [...configFields, 'state', 'startedAt', 'finishedAt', 'exitCode'])) {
        throw new WorldGenError('The container, registration, ownership or configuration changed during world generation; no live data was modified.');
      }
    };
    try {
      const { upload, modSummary } = await generateIsolatedWorld({
        socketPath: this.#socketPath,
        view: context.location.view,
        hostRoot: context.hostRoot,
        child: context.location.child,
        serverId: id,
        operationId: record.id,
        imageId: before.server.imageId,
        params: context.params,
        limits: this.#worldGenLimits,
        recheck,
        ...(this.#statfsFn ? { statfsFn: this.#statfsFn } : {}),
        hooks: this.#worldGenHooks,
        onPhase: (phase, message) => {
          if (phase === 'cleanup-warning') record.warnings.push(message);
          else { record.phase = phase; record.message = message; }
        },
      });
      return {
        status: 'succeeded',
        upload,
        message: `Generated ${upload.name} (${upload.size} bytes, SHA-256 ${upload.sha256.slice(0, 12)}…) in isolated staging using ${modSummary.count} copied mod file(s) and staged it as upload ${upload.id}. Live server data was not modified; use feature 8 selection preview and confirmation to activate it.`,
      };
    } catch (error) {
      if (!(error instanceof WorldGenError)) {
        console.error('Isolated world generation failed unexpectedly:', error.message);
        return { status: 'uncertain', message: 'Isolated world generation could not be verified; no live server data was modified.' };
      }
      return { status: error.outcome, message: `${error.message} No live server data was modified.` };
    }
  }

  async #configApplyContext(evaluation, body) {
    const lifecycle = lifecycleFor(evaluation, null);
    if (lifecycle.blockedReason) throw new OperationError(lifecycle.blockedReason, 409);
    if (!stoppedStates.has(evaluation.server.state)) {
      throw new OperationError('Applying configuration requires a confirmed stopped container.', 409);
    }
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!this.#backups || !this.#configTemplates || !location) {
      throw new OperationError('The verified server data mapping or configuration template store is unavailable.', 409);
    }
    const profile = await this.#restoreProfile(evaluation.server);
    if (!profile || !profile.loadingMode || profile.fingerprint !== await this.#configuration(evaluation.server)) {
      throw new OperationError('The upstream container configuration is unavailable or unsupported; configuration apply was blocked.', 409);
    }
    let template;
    if (typeof body.templateId === 'string' && body.templateId.length > 0) {
      template = await this.#configTemplates.getTemplate(body.templateId);
      assertVersionCompatible(template, evaluation.server);
    } else {
      if (!supportedConfigFiles.includes(body.targetFile)) {
        throw new ConfigTemplateError(
          `Unsupported target config file. Supported files: ${supportedConfigFiles.join(', ')}.`,
          400,
        );
      }
      const loaded = await readServerConfigDefaults({
        socketPath: this.#socketPath,
        server: evaluation.server,
        targetFile: body.targetFile,
      });
      const contentSha256 = createHash('sha256').update(JSON.stringify(loaded.defaults), 'utf8').digest('hex');
      template = {
        id: null,
        name: `Official Factorio defaults (${body.targetFile})`,
        targetFile: body.targetFile,
        factorioVersion: evaluation.server.version ?? '0.0.0',
        imageId: evaluation.server.imageId,
        content: loaded.defaults,
        contentSha256,
        secretPlaceholders: [],
      };
    }
    if (template.targetFile === 'server-settings.json'
      && profile.serverSettingsFile !== '/factorio/config/server-settings.json') {
      throw new OperationError(
        `This server uses SERVER_SETTINGS_FILE=${profile.serverSettingsFile}, not /factorio/config/server-settings.json; applying server-settings.json was blocked.`,
        409,
      );
    }
    let overrides = body.overrides;
    if (overrides === undefined) {
      const saved = await this.#configTemplates.getServerOverrides(evaluation.server.id);
      const entry = saved[template.targetFile];
      overrides = entry && entry.templateId === template.id ? entry.overrides : {};
    }
    const validOverrides = validateOverrides(overrides);
    const preview = await this.#backups.previewConfigApply({
      view: location.view,
      child: location.child,
      serverId: evaluation.server.id,
      targetFile: template.targetFile,
      template,
      overrides: validOverrides,
      imageId: evaluation.server.imageId,
      factorioVersion: evaluation.server.version,
      profileFingerprint: profile.fingerprint,
    });
    return { location, profile, configuration: profile.fingerprint, template, overrides: validOverrides, preview };
  }

  async #applyConfig(id, record, before, context) {
    const protectedBackup = await this.#backup(id, record, before, context, true, { allowEmptySaves: true });
    if (protectedBackup.status !== 'succeeded') {
      return {
        status: protectedBackup.status,
        message: `Configuration was not applied because the verified pre-change backup failed. ${protectedBackup.message}`,
      };
    }
    record.preChangeBackupId = record.backupId;
    record.phase = 'pre-change-backed-up';
    record.message = `Protected pre-change backup ${record.preChangeBackupId} was verified; staging ${context.template.targetFile}.`;
    await this.#journal.update((current) => ({ ...current, [id]: { ...current[id], ...record } }));
    try {
      await this.#recheckRestore(id, before, context);
      const result = await this.#backups.applyConfig({
        view: context.location.view,
        child: context.location.child,
        serverId: id,
        operationId: record.id,
        targetFile: context.template.targetFile,
        template: context.template,
        overrides: context.overrides,
        imageId: before.server.imageId,
        factorioVersion: before.server.version,
        profileFingerprint: context.profile.fingerprint,
        expectedFingerprint: context.preview.fingerprint,
        preChangeBackupId: record.preChangeBackupId,
        recheck: () => this.#recheckRestore(id, before, context),
        onState: (state) => this.#persistRestoreState(id, record, state),
      });
      return {
        status: 'succeeded',
        message: `Applied template "${context.template.name}" to ${result.targetFile} (${result.changeCount} change(s); ${result.preservedSecretFields.length} live secret field(s) and ${result.preservedConfigFiles.length} other config file(s) preserved untouched). Protected pre-change backup (${result.preChangeBackupId}) and explicit rollback path remain available. The server remains stopped.`,
      };
    } catch (error) {
      if (!(error instanceof BackupError) && !(error instanceof ConfigTemplateError)) {
        console.error('Configuration apply failed unexpectedly:', error.message);
        return { status: 'uncertain', message: 'Configuration apply could not be verified; the server remains stopped and recovery data was preserved.' };
      }
      return {
        status: error instanceof BackupError ? error.outcome : 'failed',
        message: `${error.message} The server remains stopped; protected recovery data was preserved.`,
      };
    }
  }

  async #modApplyContext(evaluation, body) {
    const lifecycle = lifecycleFor(evaluation, null);
    if (lifecycle.blockedReason) throw new OperationError(lifecycle.blockedReason, 409);
    if (!stoppedStates.has(evaluation.server.state)) {
      throw new OperationError('Applying mod changes requires a confirmed stopped container.', 409);
    }
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!this.#backups || !this.#modLibrary || !location) {
      throw new OperationError('The verified server data mapping or mod library is unavailable.', 409);
    }
    const profile = await this.#restoreProfile(evaluation.server);
    if (!profile || !profile.loadingMode || profile.fingerprint !== await this.#configuration(evaluation.server)) {
      throw new OperationError('The upstream container configuration is unavailable or unsupported; mod deployment was blocked.', 409);
    }
    const plan = this.#backups.validateModPlan(body);
    const preview = await this.#backups.previewModsApply({
      view: location.view,
      child: location.child,
      serverId: evaluation.server.id,
      imageId: evaluation.server.imageId,
      factorioVersion: evaluation.server.version,
      profileFingerprint: profile.fingerprint,
      plan,
      modLibrary: this.#modLibrary,
    });
    return { location, profile, configuration: profile.fingerprint, plan, preview };
  }

  async #applyMods(id, record, before, context) {
    const protectedBackup = await this.#backup(id, record, before, context, true, { allowEmptySaves: true });
    if (protectedBackup.status !== 'succeeded') {
      return {
        status: protectedBackup.status,
        message: `Mod changes were not applied because the verified pre-change backup failed. ${protectedBackup.message}`,
      };
    }
    record.preChangeBackupId = record.backupId;
    record.phase = 'pre-change-backed-up';
    record.message = `Protected pre-change backup ${record.preChangeBackupId} was verified; staging mod changes.`;
    await this.#journal.update((current) => ({ ...current, [id]: { ...current[id], ...record } }));
    try {
      await this.#recheckRestore(id, before, context);
      const result = await this.#backups.applyMods({
        view: context.location.view,
        child: context.location.child,
        serverId: id,
        operationId: record.id,
        imageId: before.server.imageId,
        factorioVersion: before.server.version,
        profileFingerprint: context.profile.fingerprint,
        plan: context.plan,
        modLibrary: this.#modLibrary,
        expectedFingerprint: context.preview.fingerprint,
        preChangeBackupId: record.preChangeBackupId,
        recheck: () => this.#recheckRestore(id, before, context),
        onState: (state) => this.#persistRestoreState(id, record, state),
      });
      return {
        status: 'succeeded',
        message: `Applied mod changes (${result.addedCount} added, ${result.removedCount} removed, ${result.modListChangeCount} mod-list toggle(s); mod-settings.dat ${result.modSettingsPreserved ? 'preserved' : 'not present'}). Protected pre-change backup (${result.preChangeBackupId}) and explicit rollback path remain available. The server remains stopped.`,
      };
    } catch (error) {
      if (!(error instanceof BackupError) && !(error instanceof ModError)) {
        console.error('Mod deployment failed unexpectedly:', error.message);
        return { status: 'uncertain', message: 'Mod deployment could not be verified; the server remains stopped and recovery data was preserved.' };
      }
      return {
        status: error instanceof BackupError ? error.outcome : 'failed',
        message: `${error.message} The server remains stopped; protected recovery data was preserved.`,
      };
    }
  }

  async #playerListsUpdateContext(evaluation, lists) {
    const lifecycle = lifecycleFor(evaluation, null);
    if (lifecycle.blockedReason) throw new OperationError(lifecycle.blockedReason, 409);
    if (!stoppedStates.has(evaluation.server.state)) {
      throw new OperationError('Updating player lists requires a confirmed stopped container.', 409);
    }
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!this.#backups || !location) {
      throw new OperationError('The verified server data mapping is unavailable.', 409);
    }
    const profile = await this.#restoreProfile(evaluation.server);
    if (!profile || !profile.loadingMode || profile.fingerprint !== await this.#configuration(evaluation.server)) {
      throw new OperationError('The upstream container configuration is unavailable or unsupported; player lists update was blocked.', 409);
    }
    return { location, profile, configuration: profile.fingerprint, lists };
  }

  async #credentialsUpdateContext(evaluation, { credentials, updatedFields }) {
    const lifecycle = lifecycleFor(evaluation, null);
    if (lifecycle.blockedReason) throw new OperationError(lifecycle.blockedReason, 409);
    if (!stoppedStates.has(evaluation.server.state)) {
      throw new OperationError('Updating server credentials requires a confirmed stopped container.', 409);
    }
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!this.#backups || !location) {
      throw new OperationError('The verified server data mapping is unavailable.', 409);
    }
    const profile = await this.#restoreProfile(evaluation.server);
    if (!profile || !profile.loadingMode || profile.fingerprint !== await this.#configuration(evaluation.server)) {
      throw new OperationError('The upstream container configuration is unavailable or unsupported; credential update was blocked.', 409);
    }
    if (profile.serverSettingsFile !== '/factorio/config/server-settings.json') {
      throw new OperationError(
        `This server uses SERVER_SETTINGS_FILE=${profile.serverSettingsFile}, not /factorio/config/server-settings.json; credential update was blocked.`,
        409,
      );
    }
    const live = await this.#backups.readLiveConfig({
      view: location.view,
      child: location.child,
      targetFile: 'server-settings.json',
    });
    if (!live.exists) {
      throw new OperationError('Cannot update credentials because server-settings.json does not exist in /factorio/config.', 404);
    }
    return { location, profile, configuration: profile.fingerprint, credentials, updatedFields };
  }

  async #updatePlayerLists(id, record, before, context) {
    const protectedBackup = await this.#backup(id, record, before, context, true, { allowEmptySaves: true });
    if (protectedBackup.status !== 'succeeded') {
      return {
        status: protectedBackup.status,
        message: `Player lists were not updated because the verified pre-change backup failed. ${protectedBackup.message}`,
      };
    }
    record.preChangeBackupId = record.backupId;
    record.phase = 'pre-change-backed-up';
    record.message = `Protected pre-change backup ${record.preChangeBackupId} was verified; staging updated player lists.`;
    await this.#journal.update((current) => ({ ...current, [id]: { ...current[id], ...record } }));
    try {
      await this.#recheckRestore(id, before, context);
      const result = await this.#backups.updatePlayerLists({
        view: context.location.view,
        child: context.location.child,
        serverId: id,
        operationId: record.id,
        lists: context.lists,
        preChangeBackupId: record.preChangeBackupId,
        recheck: () => this.#recheckRestore(id, before, context),
        onState: (state) => this.#persistRestoreState(id, record, state),
      });
      return {
        status: 'succeeded',
        message: `Updated player lists (whitelist: ${result.counts.whitelist}, admins: ${result.counts.adminlist}, banlist: ${result.counts.banlist}); ${result.preservedConfigFiles.length} other config file(s) preserved untouched. Protected pre-change backup (${result.preChangeBackupId}) and explicit rollback path remain available. The server remains stopped.`,
      };
    } catch (error) {
      if (!(error instanceof BackupError) && !(error instanceof ConfigTemplateError)) {
        console.error('Player lists update failed unexpectedly:', error.message);
        return { status: 'uncertain', message: 'Player lists update could not be verified; the server remains stopped and recovery data was preserved.' };
      }
      return {
        status: error instanceof BackupError ? error.outcome : 'failed',
        message: `${error.message} The server remains stopped; protected recovery data was preserved.`,
      };
    }
  }

  async #updateCredentials(id, record, before, context) {
    const protectedBackup = await this.#backup(id, record, before, context, true, { allowEmptySaves: true });
    if (protectedBackup.status !== 'succeeded') {
      return {
        status: protectedBackup.status,
        message: `Credentials were not updated because the verified pre-change backup failed. ${protectedBackup.message}`,
      };
    }
    record.preChangeBackupId = record.backupId;
    record.phase = 'pre-change-backed-up';
    record.message = `Protected pre-change backup ${record.preChangeBackupId} was verified; staging updated credentials (${context.updatedFields.join(', ')}).`;
    await this.#journal.update((current) => ({ ...current, [id]: { ...current[id], ...record } }));
    try {
      await this.#recheckRestore(id, before, context);
      const result = await this.#backups.updateCredentials({
        view: context.location.view,
        child: context.location.child,
        serverId: id,
        operationId: record.id,
        credentials: context.credentials,
        preChangeBackupId: record.preChangeBackupId,
        recheck: () => this.#recheckRestore(id, before, context),
        onState: (state) => this.#persistRestoreState(id, record, state),
      });
      return {
        status: 'succeeded',
        message: `Updated credentials (${result.updatedFields.join(', ')}) in server-settings.json; protected pre-change backup (${result.preChangeBackupId}) and explicit rollback path remain available. The server remains stopped.`,
      };
    } catch (error) {
      if (!(error instanceof BackupError) && !(error instanceof ConfigTemplateError)) {
        console.error('Credential update failed unexpectedly:', error.message);
        return { status: 'uncertain', message: 'Credential update could not be verified; the server remains stopped and recovery data was preserved.' };
      }
      return {
        status: error instanceof BackupError ? error.outcome : 'failed',
        message: `${error.message} The server remains stopped; protected recovery data was preserved.`,
      };
    }
  }

  async #restoreContext(evaluation, backupId) {
    const lifecycle = lifecycleFor(evaluation, null);
    if (lifecycle.blockedReason) throw new OperationError(lifecycle.blockedReason, 409);
    if (!stoppedStates.has(evaluation.server.state)) {
      throw new OperationError('Restore requires a confirmed stopped container.', 409);
    }
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!this.#backups || !location) throw new OperationError('The verified server data mapping is unavailable.', 409);
    const profile = await this.#restoreProfile(evaluation.server);
    if (!profile || !profile.loadingMode || profile.fingerprint !== await this.#configuration(evaluation.server)) {
      throw new OperationError('The actual upstream loading configuration is unavailable or changed; restore was blocked.', 409);
    }
    const preview = await this.#backups.previewRestore({
      view: location.view, child: location.child, serverId: evaluation.server.id, backupId,
      loadingMode: profile.loadingMode,
      imageId: evaluation.server.imageId,
      isBundledMod: (name) => isContainerBundledMod({
        socketPath: this.#socketPath,
        server: evaluation.server,
        modName: name,
      }),
    });
    return { location, profile, configuration: profile.fingerprint, preview };
  }

  async #selectionContext(evaluation, uploadId) {
    const lifecycle = lifecycleFor(evaluation, null);
    if (lifecycle.blockedReason) throw new OperationError(lifecycle.blockedReason, 409);
    if (!stoppedStates.has(evaluation.server.state)) throw new OperationError('Selection requires a confirmed stopped server.', 409);
    if (evaluation.server.restartPolicy !== 'no') {
      throw new OperationError('Selection requires Docker restart policy "no"; automatic Docker starts bypass selection checks.', 409);
    }
    if (typeof evaluation.server.imageId !== 'string' || !evaluation.server.imageId) {
      throw new OperationError('The Factorio image identity is unavailable; selection is blocked.', 409);
    }
    const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!this.#backups || !location) throw new OperationError('The verified server data mapping is unavailable.', 409);
    const profile = await this.#restoreProfile(evaluation.server);
    if (!profile || !profile.loadingMode || profile.fingerprint !== await this.#configuration(evaluation.server)) {
      throw new OperationError('The upstream loading configuration is unavailable or changed.', 409);
    }
    const preview = await this.#backups.previewUploadSelection({
      view: location.view, child: location.child, serverId: evaluation.server.id, uploadId,
      loadingMode: profile.loadingMode, imageId: evaluation.server.imageId,
    });
    return { location, profile, configuration: profile.fingerprint, preview };
  }

  async #rollbackContext(evaluation, restoreOperation) {
    const { server, ownership, drift } = evaluation;
    if (ownership.status !== 'verified' || ownership.conflicts.length || drift.length) {
      throw new OperationError('Rollback requires verified ownership and an undrifted container.', 409);
    }
    if (!stoppedStates.has(server.state)) throw new OperationError('Rollback requires a stopped container.', 409);
    const location = dataDirectoryFor(server, evaluation.ownershipContext);
    if (!this.#backups || !location) throw new OperationError('The verified server data mapping is unavailable.', 409);
    const preview = await this.#backups.previewRollback({
      view: location.view, serverId: server.id, restoreOperation,
    });
    return { location, preview };
  }

  // A backup never starts the container, whatever its outcome.
  async #backup(id, record, before, context, protectedBackup = false, { allowEmptySaves = false } = {}) {
    const unchanged = (value, other, fields) => fields.every((field) => same(value[field], other[field]));
    const recheck = async () => {
      let evaluation;
      let configuration;
      try {
        evaluation = await this.#evaluate(id);
        if (evaluation.server) configuration = await this.#configuration(evaluation.server);
      } catch {
        throw new BackupError('The container could not be reinspected before the backup was committed; its consistency is unknown. The server was not started.', 'uncertain');
      }
      if (!evaluation.registration || !evaluation.server) {
        throw new BackupError('The container is no longer present; the backup was discarded.', 'uncertain');
      }
      const location = dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
      const entry = lifecycleFor(evaluation, null).backup;
      if (!entry.available || !location || location.view !== context.location.view || location.child !== context.location.child
        || configuration !== context.configuration || !same(evaluation.registration, before.registration)
        || evaluation.ownership.mappingFingerprint !== before.ownership.mappingFingerprint
        || !unchanged(evaluation.server, before.server, [...configFields, 'state', 'startedAt', 'finishedAt', 'exitCode'])) {
        throw new BackupError('The container, registration, ownership or data mapping changed during the backup (it may have been started); the backup was discarded as inconsistent. The server was not started by the manager.');
      }
    };
    const server = before.server;
    try {
      const summary = await this.#backups.create({
        view: context.location.view, child: context.location.child, serverId: id, backupId: record.backupId, recheck, allowEmptySaves,
        onPhase: (phase, message) => { record.phase = phase; record.message = message; },
        metadata: {
          createdAt: record.startedAt, operationId: record.id,
          protected: protectedBackup,
          source: { name: server.name, image: server.image, imageId: server.imageId, factorioVersion: server.version,
            exitCode: server.exitCode, startedAt: server.startedAt, finishedAt: server.finishedAt, restartPolicy: server.restartPolicy },
        },
      });
      const hasSaves = summary.saves.length > 0;
      if (!hasSaves) {
        record.warnings.push('No save archive existed in saves/ yet; the pre-change backup captured configuration and mod state only.');
      } else if (server.exitCode !== null && server.exitCode !== 0) {
        record.warnings.push(`The container had exited with code ${server.exitCode}; the latest save may be incomplete.`);
      }
      return {
        status: 'succeeded',
        hasSaves,
        message: `Backup ${summary.id} was created and its copies verified (${summary.totalBytes} bytes; structural archive checks only, loadability is not verified). The server remains stopped.`,
      };
    } catch (error) {
      if (!(error instanceof BackupError)) {
        console.error('Backup failed unexpectedly:', error.message);
        return { status: 'uncertain', message: 'The backup could not be verified; the server was not started.' };
      }
      return { status: error.outcome, message: `${error.message} The server was not started.` };
    }
  }

  async #recheckRestore(id, before, context) {
    let evaluation;
    let profile;
    try {
      evaluation = await this.#evaluate(id);
      if (evaluation.server) profile = await this.#restoreProfile(evaluation.server);
    } catch {
      throw new BackupError('The container could not be reinspected during restore; no further directory changes were attempted.', 'uncertain');
    }
    const location = evaluation.server && dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
    if (!evaluation.registration || !evaluation.server || !profile
      || !stoppedStates.has(evaluation.server.state) || profile.fingerprint !== context.profile.fingerprint
      || !location || location.view !== context.location.view || location.child !== context.location.child
      || !same(evaluation.registration, before.registration)
      || evaluation.ownership.status !== 'verified' || evaluation.ownership.conflicts.length
      || evaluation.ownership.mappingFingerprint !== before.ownership.mappingFingerprint
      || evaluation.drift.length
      || !same(evaluation.server, before.server)) {
      throw new BackupError('The stopped container, registration, data mapping or upstream loading mode changed during restore; no further directory changes were attempted.', 'uncertain');
    }
  }

  async #persistRestoreState(id, record, state) {
    if (state.recovery) record.recovery = state.recovery;
    if (state.rollbackOf) record.rollbackRecoveryState = state;
    record.phase = state.phase;
    record.message = `Restore recovery state recorded: ${state.phase}.`;
    await this.#journal.update((current) => ({ ...current, [id]: { ...current[id], ...record } }));
  }

  async #restore(id, record, before, context) {
    const protectedBackup = await this.#backup(id, record, before, context, true, { allowEmptySaves: true });
    if (protectedBackup.status !== 'succeeded') {
      return {
        status: protectedBackup.status,
        message: `Restore was not applied because the verified pre-change backup failed. ${protectedBackup.message}`,
      };
    }
    record.preChangeBackupId = record.backupId;
    record.phase = 'pre-change-backed-up';
    record.message = `Protected pre-change backup ${record.preChangeBackupId} was verified; staging the selected restore.`;
    await this.#journal.update((current) => ({ ...current, [id]: { ...current[id], ...record } }));
    try {
      const result = await this.#backups.restore({
        view: context.location.view,
        child: context.location.child,
        serverId: id,
        backupId: record.targetBackupId,
        operationId: record.id,
        loadingMode: context.profile.loadingMode,
        imageId: before.server.imageId,
        expectedFingerprint: context.preview.fingerprint,
        preChangeBackupId: record.preChangeBackupId,
        isBundledMod: (name) => isContainerBundledMod({
          socketPath: this.#socketPath,
          server: before.server,
          modName: name,
        }),
        recheck: () => this.#recheckRestore(id, before, context),
        onState: (state) => this.#persistRestoreState(id, record, state),
      });
      return {
        status: 'succeeded',
        message: `Restore ${result.backupId} was staged and verified, then installed while the server remained stopped. The inspected upstream mode is ${context.profile.loadingMode.selection}; it is configured to load ${result.target} on its next startup. A protected pre-change backup (${result.preChangeBackupId}) and explicit rollback path remain available. No multi-directory atomicity is claimed.`,
      };
    } catch (error) {
      if (!(error instanceof BackupError)) {
        console.error('Restore failed unexpectedly:', error.message);
        return { status: 'uncertain', message: 'Restore could not be verified; the server remains stopped and recovery data was preserved.' };
      }
      return { status: error.outcome, message: `${error.message} The server remains stopped; protected recovery data was preserved.` };
    }
  }

  async #select(id, record, before, context) {
    const protectedBackup = await this.#backup(id, record, before, context, true, { allowEmptySaves: true });
    if (protectedBackup.status !== 'succeeded') {
      return { status: protectedBackup.status, message: `Selection was not applied because the protected backup failed. ${protectedBackup.message}` };
    }
    record.preChangeBackupId = record.backupId;
    record.phase = 'pre-change-backed-up';
    await this.#journal.update((current) => ({ ...current, [id]: { ...current[id], ...record } }));
    try {
      await this.#recheckRestore(id, before, context);
      const current = await this.#evaluate(id);
      const fresh = await this.#selectionContext(current, record.uploadId);
      if (fresh.preview.fingerprint !== context.preview.fingerprint) {
        throw new BackupError('Live data or the staged upload changed after confirmation; no live data was changed.');
      }
      const options = {
        view: context.location.view, child: context.location.child, serverId: id,
        backupId: record.preChangeBackupId, loadingMode: context.profile.loadingMode,
        imageId: before.server.imageId, uploadId: record.uploadId,
        isBundledMod: (name) => isContainerBundledMod({
          socketPath: this.#socketPath,
          server: before.server,
          modName: name,
        }),
      };
      const restorePreview = await this.#backups.previewRestore(options);
      await this.#recheckRestore(id, before, context);
      const verified = await this.#selectionContext(await this.#evaluate(id), record.uploadId);
      if (verified.preview.fingerprint !== context.preview.fingerprint) {
        throw new BackupError('Live data or the staged upload changed during selection preparation; no live data was changed.');
      }
      const result = await this.#backups.restore({
        ...options,
        operationId: record.id,
        expectedFingerprint: restorePreview.fingerprint,
        preChangeBackupId: record.preChangeBackupId,
        recheck: () => this.#recheckRestore(id, before, context),
        onState: (state) => this.#persistRestoreState(id, record, state),
      });
      record.selection = {
        uploadId: record.uploadId, uploadName: context.preview.uploadName,
        target: result.target, uploadSha256: context.preview.uploadSha256,
        acceptedSha256: context.preview.uploadSha256, profileFingerprint: context.profile.fingerprint,
        imageId: before.server.imageId, hasStarted: false,
      };
      return { status: 'succeeded', message: `Uploaded save installed as ${result.target}; protected backup and explicit rollback are retained. The server remains stopped. Fixed-name mode does not automatically resume a newer autosave; the running world is unknown.` };
    } catch (error) {
      if (!(error instanceof BackupError)) {
        console.error('Save selection failed:', error.message);
        return { status: 'uncertain', message: 'Save selection could not be verified; the server remains stopped and recovery data was preserved.' };
      }
      return { status: error.outcome, message: `${error.message} The server remains stopped; protected recovery data was preserved.` };
    }
  }

  async #rollback(id, record, before, context) {
    const recheck = async () => {
      const evaluation = await this.#evaluate(id);
      const location = evaluation.server && dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
      if (!evaluation.registration || !evaluation.server || !stoppedStates.has(evaluation.server.state)
        || !location || location.view !== context.location.view || location.child !== context.location.child
        || evaluation.ownership.status !== 'verified' || evaluation.ownership.conflicts.length
        || evaluation.ownership.mappingFingerprint !== before.ownership.mappingFingerprint
        || evaluation.drift.length || !same(evaluation.registration, before.registration)
        || !same(evaluation.server, before.server)) {
        throw new BackupError('The stopped container or its ownership changed during rollback; no further directory changes were attempted.', 'uncertain');
      }
    };
    try {
      const result = await this.#backups.rollbackRestore({
        view: context.location.view,
        serverId: id,
        restoreOperation: context.restoreOperation,
        rollbackOperationId: record.id,
        expectedFingerprint: context.preview.fingerprint,
        expectedSnapshot: context.preview[rollbackSnapshotSymbol],
        recheck,
        onState: async (state) => {
          record.phase = state.phase;
          record.rollbackRecoveryState = state;
          record.message = `Rollback recovery state recorded: ${state.phase}.`;
          await this.#journal.update((current) => ({ ...current, [id]: { ...current[id], ...record } }));
        },
      });
      return {
        status: 'succeeded',
        message: `The original live saves, configuration and mod settings were restored from protected directory identities. The confirmed pre-rollback live directories were preserved and verified${result.preservedCurrent.length ? ` (${result.preservedCurrent.join(', ')})` : ''} under .manager/restores/${context.restoreOperation.id}/replaced/${record.id}. The server remains stopped; no multi-directory atomicity is claimed. Recovery backup ${result.backupId} remains available.`,
      };
    } catch (error) {
      if (!(error instanceof BackupError)) {
        console.error('Rollback failed unexpectedly:', error.message);
        return { status: 'uncertain', message: 'Rollback could not be verified; the server remains stopped and recovery data was preserved.' };
      }
      return { status: error.outcome, message: `${error.message} The server remains stopped; recovery data was preserved.` };
    }
  }

  // Docker's restart endpoint would hide a force-kill and start anyway, so restart is a verified stop followed by a start.
  async #restart(id, record, before) {
    const stopped = await this.#step(id, 'stop', record, before.server);
    const abort = (status, message, extra = {}) => ({ status, message: `Restart aborted; the container was not started. ${message}`, ...extra });
    if (stopped.status !== 'succeeded') return abort(stopped.status, stopped.message, { forced: stopped.forced });
    const after = stopped.after;
    if (after?.exitCode !== 0 || after.state !== 'exited') {
      return abort('failed', `The container exited with code ${after?.exitCode}, not a clean exit; check logs and saves.`);
    }
    if (after.startedAt !== before.server.startedAt) {
      return abort('failed', 'The container was started again during the stop (its start time changed).');
    }
    record.phase = 'checking';
    record.message = 'The container stopped gracefully; rechecking identity, ownership and drift before starting.';
    let evaluation;
    try {
      evaluation = await this.#evaluate(id);
    } catch {
      return abort('uncertain', 'The container could not be reinspected after the stop.');
    }
    if (!evaluation.registration || !evaluation.server) return abort('uncertain', 'The container is no longer present after the stop.');
    const entry = lifecycleFor(evaluation, null).actions.start;
    if (!entry.available) return abort('failed', `${entry.reason} It changed during the stop.`);
    const fresh = evaluation.server;
    const unchanged = (value, other, fields) => fields.every((field) => same(value[field], other[field]));
    if (!unchanged(fresh, before.server, configFields) || !unchanged(fresh, after, [...configFields, 'state', 'startedAt', 'finishedAt', 'exitCode'])
      || fresh.state !== 'exited' || !same(evaluation.registration, before.registration)
      || evaluation.ownership.status !== 'verified' || evaluation.ownership.mappingFingerprint !== before.ownership.mappingFingerprint) {
      return abort('failed', 'The container, registration or ownership state changed during the stop.');
    }
    const started = await this.#step(id, 'start', record, fresh);
    return started.status === 'succeeded'
      ? { status: 'succeeded', message: 'The container stopped gracefully and was started again (Docker state only; Factorio readiness is not verified).' }
      : { ...started, message: `The container was stopped gracefully, but the start did not succeed. ${started.message}` };
  }

  async #step(id, action, record, before) {
    if (action === 'start' && record.selection && !record.selection.hasStarted) {
      try {
        if (record.selection.invalidated) {
          throw new OperationError('The selected save was changed by a restore; explicitly review it before starting.', 409);
        }
        const checkSelection = async () => {
          const evaluation = await this.#evaluate(id);
          if (!evaluation.server || !same(evaluation.server, before)) {
            throw new OperationError('The container changed before selection verification.', 409);
          }
          const context = await this.#selectionContext(evaluation, record.selection.uploadId);
          if (context.profile.fingerprint !== record.selection.profileFingerprint
            || evaluation.server.imageId !== record.selection.imageId
            || context.preview.target !== record.selection.target
            || context.preview.uploadSha256 !== record.selection.uploadSha256) {
            throw new OperationError('The selected upload or fixed-name configuration changed; review selection before starting.', 409);
          }
          if (context.preview.currentSha256 !== record.selection.acceptedSha256) {
            throw new OperationError(`The selected fixed-name save changed${record.selection.hasStarted || record.selection.startAttempted ? ' after a previous start attempt; legitimate Factorio saves and external writes cannot be distinguished' : ' since activation'}. Review and confirm the current save before starting.`, 409);
          }
          await this.#recheckRestore(id, evaluation, context);
        };
        await checkSelection();
        record.selection.startAttempted = true;
        await this.#journal.update((current) => ({ ...current, [id]: { ...current[id], ...record } }));
        await checkSelection();
      } catch (error) {
        return { status: 'failed', message: `The container was not started: ${error.message}` };
      }
    }
    record.phase = action === 'stop' ? 'stopping' : 'starting';
    record.message = action === 'stop'
      ? `Waiting up to ${this.#grace} s for a graceful stop before Docker force-kills the container.`
      : 'Docker is starting the container.';
    const timeoutMs = (action === 'start' ? 0 : this.#grace * 1000) + this.#margin;
    let result;
    try {
      result = await controlContainer(this.#socketPath, id, action, { graceSeconds: this.#grace, timeoutMs });
    } catch (error) {
      const seen = await this.#reinspect(id);
      return { status: error.definitive ? 'failed' : 'uncertain',
        message: `${error.message} ${seen.text}${error.definitive ? '' : ' The result is uncertain.'}` };
    }
    record.phase = 'verifying';
    record.message = 'Reinspecting the container.';
    if (!result.changed) {
      return { status: 'failed',
        message: `Docker made no change: the container was already ${action === 'start' ? 'running' : 'stopped'}, so it was changed externally after the check.` };
    }
    if (action === 'start' && this.#settle) await new Promise((resolve) => setTimeout(resolve, this.#settle));
    return this.#verify(id, action, before, record);
  }

  async #reinspect(id) {
    try {
      const { server } = await this.#evaluate(id);
      if (!server) return { server: null, text: 'The container is no longer present.' };
      return { server, text: `Observed Docker state: ${server.state}${server.exitCode === null ? '' : ` (exit code ${server.exitCode})`}.` };
    } catch {
      return { server: null, text: 'The container could not be reinspected.' };
    }
  }

  async #verify(id, action, before, record) {
    const seen = await this.#reinspect(id);
    const after = seen.server;
    if (!after) return { status: 'uncertain', message: `Docker accepted the ${action}. ${seen.text}` };
    let outcome;
    if (action === 'stop') {
      if (after.state === 'exited' && after.exitCode === 137) {
        outcome = { status: 'failed', forced: true, message: `The container stopped only after the ${this.#grace} s grace period (exit code 137, force-killed). The latest save may be incomplete; check logs and saves, then acknowledge before starting.` };
      } else if (after.state === 'exited') {
        outcome = { status: 'succeeded', message: 'The container stopped.' };
        if (after.exitCode !== 0) record.warnings.push(`The container exited with code ${after.exitCode}; check the logs.`);
      } else if (after.state === 'running') {
        outcome = { status: 'failed', message: 'The container is running again; a restart policy or an external action started it.' };
      }
    } else if (after.state === 'running') {
      outcome = { status: 'succeeded', message: `The container is running (Docker state only; Factorio readiness is not verified).` };
    } else if (after.state === 'exited') {
      outcome = { status: 'failed', message: `The container exited after the ${action} (exit code ${after.exitCode}); check the logs.` };
    }
    outcome ??= { status: 'uncertain', message: `Docker accepted the ${action}. ${seen.text}` };
    outcome.after = after;
    try {
      const evaluation = await this.#evaluate(id);
      if (evaluation.drift.length || evaluation.ownership.status !== 'verified') {
        record.warnings.push('Configuration or ownership changed during or after the operation; review it before another action.');
      }
    } catch { /* Reinspection above already established the state. */ }
    return outcome;
  }
}
