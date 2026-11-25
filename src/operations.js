import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { controlContainer } from './docker.js';
import { BackupError, newBackupId, rollbackSnapshotSymbol } from './backups.js';
import { controlToken, dataDirectoryFor } from './safety.js';

const actions = ['start', 'stop', 'restart'];
const journalActions = [...actions, 'backup', 'restore', 'rollback'];
const disruptive = new Set(['stop', 'restart', 'restore', 'rollback']);
const statuses = ['running', 'succeeded', 'failed', 'uncertain', 'interrupted'];
const configFields = ['id', 'name', 'image', 'imageId', 'version', 'restartPolicy', 'restartRetries', 'networkMode',
  'mounts', 'portBindings', 'mappingFingerprint'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const startableStates = ['exited', 'created'];
const restoreToken = (server, registration, ownership, action, target, fingerprint) =>
  createHash('sha256').update(JSON.stringify({
    base: controlToken(server, registration, ownership, action), action, target, fingerprint,
  })).digest('hex');
const rollbackRecord = (id, operations, restoreOperationId) => {
  const record = operations[id];
  if (record?.id === restoreOperationId && record.action === 'restore') return record;
  if (record?.action === 'rollback' && record.rollbackOf === restoreOperationId && record.recovery) {
    return { ...record, id: restoreOperationId, action: 'restore' };
  }
  const historical = record?.recoveryHistory?.[restoreOperationId];
  if (historical?.action === 'restore' && historical.recovery) return historical;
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
  if (record && ['restore', 'rollback'].includes(record.action) && record.recovery && record.status !== 'succeeded') {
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

export function lifecycleFor(evaluation, record, journalError = null) {
  const { server, ownership, drift } = evaluation;
  let blockedReason = null;
  if (journalError) blockedReason = `${journalError} Lifecycle controls fail closed.`;
  else if (previousBlock(record)) blockedReason = previousBlock(record);
  else if (ownership.conflicts.length) blockedReason = `Mount conflict: ${ownership.conflicts.join(' ')}`;
  else if (ownership.status !== 'verified') {
    blockedReason = `Ownership is not verified under the supported model. ${ownership.issues.join(' ')}`.trim();
  } else if (drift.length) blockedReason = 'The container changed since registration; review the changes before controlling it.';

  const states = { start: startableStates, stop: ['running'], restart: ['running'] };
  const result = {};
  for (const action of actions) {
    const reason = blockedReason
      ?? (states[action].includes(server.state) ? null : `${action} is unavailable while the container is ${server.state}.`);
    result[action] = {
      available: reason === null,
      reason,
      requiresConfirmation: disruptive.has(action),
      token: reason === null ? controlToken(server, evaluation.registration, ownership, action) : null,
    };
  }
  const backupReason = blockedReason
    ?? (server.state === 'exited' ? null : `A backup needs a confirmed stopped container; it is ${server.state}.`);
  return {
    blockedReason,
    actions: result,
    backup: {
      available: backupReason === null,
      reason: backupReason,
      requiresConfirmation: false,
      token: backupReason === null ? controlToken(server, evaluation.registration, ownership, 'backup') : null,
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
  #configuration;
  #restoreProfile;
  #dataMutationId = null;

  constructor({ socketPath, journalPath, evaluate, stopTimeoutSeconds = 60, requestMarginMs = 30000, settleMs = 2000,
    backups = null, configuration = async () => null, restoreProfile = async () => null }) {
    this.#backups = backups;
    this.#configuration = configuration;
    this.#restoreProfile = restoreProfile;
    this.#socketPath = socketPath;
    this.#journal = new Journal(journalPath);
    this.#evaluate = evaluate;
    this.#grace = stopTimeoutSeconds;
    this.#margin = requestMarginMs;
    this.#settle = settleMs;
  }

  #effective(id, stored) {
    const record = this.#latest.get(id) ?? stored[id] ?? null;
    if (record?.status === 'running' && !this.#active.has(id)) {
      return { ...record, status: 'interrupted', phase: 'interrupted',
        message: record.action === 'backup'
          ? `The manager stopped or restarted during this backup. No recovery point was replaced, but an incomplete staging directory (incomplete-${record.backupId}) may remain and is not a usable backup. The server was not started.`
          : record.action === 'restore' || record.action === 'rollback'
            ? 'The manager stopped during staged restore or rollback. The server was not started; inspect the durable recovery phase and use the explicit rollback preview if the original directories are available.'
            : 'The manager stopped or restarted during this operation, so its Docker outcome is unknown.' };
    }
    return record;
  }

  // Clients render acknowledgement from this single server-side flag.
  #view(record) {
    if (!record) return null;
    const { recoveryHistory, ...visible } = record;
    const rollbackRestoreIds = new Set(
      Object.values(recoveryHistory ?? {})
        .filter((historical) => historical?.action === 'restore' && historical.recovery
          && typeof historical.id === 'string' && /^[a-f0-9-]{36}$/.test(historical.id))
        .map((historical) => historical.id),
    );
    if (record.status !== 'running' && record.action === 'restore' && record.recovery
      && typeof record.id === 'string' && /^[a-f0-9-]{36}$/.test(record.id)) rollbackRestoreIds.add(record.id);
    if (record.status !== 'running' && record.action === 'rollback' && record.recovery
      && typeof record.rollbackOf === 'string' && /^[a-f0-9-]{36}$/.test(record.rollbackOf)) rollbackRestoreIds.add(record.rollbackOf);
    return {
      ...visible,
      rollbackRestoreIds: [...rollbackRestoreIds],
      needsAcknowledgement: blocking(record),
    };
  }

  async records() {
    try {
      const { operations } = await this.#journal.read();
      return { error: null, get: (id) => this.#view(this.#effective(id, operations)) };
    } catch (error) {
      return { error: error.message, get: (id) => this.#view(this.#latest.get(id) ?? null) };
    }
  }

  async current(id) {
    return (await this.records()).get(id);
  }

  async acknowledge(id, operationId) {
    if (this.#active.has(id)) throw new OperationError('An operation is still running for this server.', 409);
    const { operations } = await this.#journal.read();
    const record = this.#effective(id, operations);
    if (!blocking(record) || record.id !== operationId) {
      throw new OperationError('There is no matching unacknowledged operation result.', 409);
    }
    const updated = { ...record, acknowledged: true };
    delete updated.journalUnresolved;
    await this.#journal.update((current) => {
      if (this.#active.has(id) || (current[id] && current[id].id !== operationId)) {
        throw new OperationError('The operation changed while acknowledging; refresh and retry.', 409);
      }
      return { ...current, [id]: updated };
    });
    this.#latest.set(id, updated);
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
    const mutatesData = ['backup', 'restore', 'rollback'].includes(action);
    if (mutatesData && this.#dataMutationId) {
      throw new OperationError('Another backup is already running; restore and rollback are serialized with backups.', 409);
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
        && ['restore', 'rollback'].includes(operations[id]?.action);
      if (blocked && !mayRollbackBlockedRestore) throw new OperationError(blocked, 409);
      if (action === 'rollback' && (!rollbackTarget || rollbackTarget.serverId !== id
        || rollbackTarget.status === 'running' || !rollbackTarget.recovery)) {
        throw new OperationError('Rollback requires a completed or interrupted restore with a durable recovery record.', 409);
      }

      const record = {
        id: randomUUID(), serverId: id, action, status: 'running', phase: 'checking',
        message: 'Reinspecting the container before changing it.', warnings: [],
        startedAt: new Date().toISOString(), finishedAt: null, acknowledged: false,
      };
      const recoveryHistory = { ...(currentOperation?.recoveryHistory ?? {}) };
      if (currentOperation?.action === 'restore' && currentOperation.recovery) {
        const restored = { ...currentOperation };
        delete restored.recoveryHistory;
        recoveryHistory[currentOperation.id] = restored;
      }
      if (Object.keys(recoveryHistory).length) record.recoveryHistory = recoveryHistory;
      if (action === 'backup') record.backupId = newBackupId();
      if (action === 'restore') {
        if (typeof requestBody.backupId !== 'string' || typeof requestBody.previewToken !== 'string') {
          throw new OperationError('A current restore preview and backup ID are required.', 400);
        }
        record.backupId = newBackupId();
        record.targetBackupId = requestBody.backupId;
      }
      if (action === 'rollback') {
        record.rollbackOf = requestBody.restoreOperationId;
        record.recovery = rollbackTarget.recovery;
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

  async #execute(id, action, record, before, context, lockOwner) {
    let outcome;
    try {
      if (action === 'backup') outcome = await this.#backup(id, record, before, context);
      else if (action === 'restore') outcome = await this.#restore(id, record, before, context);
      else if (action === 'rollback') outcome = await this.#rollback(id, record, before, context);
      else if (action === 'restart') outcome = await this.#restart(id, record, before);
      else outcome = await this.#step(id, action, record, before.server);
    } catch (error) {
      console.error('Lifecycle operation failed unexpectedly:', error.message);
      outcome = { status: 'uncertain', message: 'The operation could not be verified.' };
    }
    const final = { ...record, status: outcome.status, phase: 'finished', message: outcome.message,
      finishedAt: new Date().toISOString() };
    if (outcome.forced || (['backup', 'restore', 'rollback'].includes(action) && outcome.status !== 'succeeded')) final.requiresAcknowledgement = true;
    try {
      await this.#journal.update((current) => ({ ...current, [id]: final }));
    } catch (error) {
      // The durable record still says "running"; stay blocked until acknowledgement saves a result.
      final.journalUnresolved = true;
      final.warnings = [...final.warnings, 'The final result could not be saved durably. Controls stay blocked until it is acknowledged and saved.'];
      console.error('Operation journal update failed:', error.message);
    }
    this.#latest.set(id, final);
    this.#active.delete(id);
    if (lockOwner && this.#dataMutationId === lockOwner) this.#dataMutationId = null;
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

  async #restoreContext(evaluation, backupId) {
    const lifecycle = lifecycleFor(evaluation, null);
    if (lifecycle.blockedReason) throw new OperationError(lifecycle.blockedReason, 409);
    if (evaluation.server.state !== 'exited') {
      throw new OperationError('Restore requires a confirmed stopped (exited) server.', 409);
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
    });
    return { location, profile, configuration: profile.fingerprint, preview };
  }

  async #rollbackContext(evaluation, restoreOperation) {
    const { server, ownership, drift } = evaluation;
    if (ownership.status !== 'verified' || ownership.conflicts.length || drift.length) {
      throw new OperationError('Rollback requires verified ownership and an undrifted container.', 409);
    }
    if (server.state !== 'exited') throw new OperationError('Rollback requires a stopped (exited) server.', 409);
    const location = dataDirectoryFor(server, evaluation.ownershipContext);
    if (!this.#backups || !location) throw new OperationError('The verified server data mapping is unavailable.', 409);
    const preview = await this.#backups.previewRollback({
      view: location.view, serverId: server.id, restoreOperation,
    });
    return { location, preview };
  }

  // A backup never starts the container, whatever its outcome.
  async #backup(id, record, before, context, protectedBackup = false) {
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
        view: context.location.view, child: context.location.child, serverId: id, backupId: record.backupId, recheck,
        onPhase: (phase, message) => { record.phase = phase; record.message = message; },
        metadata: {
          createdAt: record.startedAt, operationId: record.id,
          protected: protectedBackup,
          source: { name: server.name, image: server.image, imageId: server.imageId, factorioVersion: server.version,
            exitCode: server.exitCode, startedAt: server.startedAt, finishedAt: server.finishedAt, restartPolicy: server.restartPolicy },
        },
      });
      if (server.exitCode !== 0) record.warnings.push(`The container had exited with code ${server.exitCode}; the latest save may be incomplete.`);
      return { status: 'succeeded', message: `Backup ${summary.id} was created and its copies verified (${summary.totalBytes} bytes; structural archive checks only, loadability is not verified). The server remains stopped.` };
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
      || evaluation.server.state !== 'exited' || profile.fingerprint !== context.profile.fingerprint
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
    const protectedBackup = await this.#backup(id, record, before, context, true);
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

  async #rollback(id, record, before, context) {
    const recheck = async () => {
      const evaluation = await this.#evaluate(id);
      const location = evaluation.server && dataDirectoryFor(evaluation.server, evaluation.ownershipContext);
      if (!evaluation.registration || !evaluation.server || evaluation.server.state !== 'exited'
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
