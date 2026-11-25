import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, readFile, stat, unlink, utimes, writeFile } from 'node:fs/promises';

const base = 'http://127.0.0.1:3000';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function request(path, options = {}) {
  const response = await fetch(`${base}${path}`, { cache: 'no-store', ...options });
  const body = await response.json();
  if (!response.ok) throw new Error(`${options.method ?? 'GET'} ${path}: ${body.error ?? response.status}`);
  return body;
}

async function inventory() {
  const { servers } = await request('/api/servers');
  const server = servers.find((item) => item.name === 'restore-target');
  assert.ok(server, 'isolated upstream Factorio container is discovered');
  return server;
}

async function waitForOperation(id) {
  for (let attempt = 0; attempt < 240; attempt++) {
    const { operation } = await request(`/api/servers/${id}/operation`);
    if (operation && operation.status !== 'running') return operation;
    await sleep(250);
  }
  throw new Error('manager operation timed out');
}

async function control(id, action, confirm = true) {
  const server = await inventory();
  const entry = action === 'backup' ? server.lifecycle.backup : server.lifecycle.actions[action];
  assert.equal(entry?.available, true, `${action} is available: ${entry?.reason}`);
  const body = { token: entry.token };
  if (confirm) body.confirm = true;
  const started = await request(`/api/servers/${id}/operations/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(started.operation.status, 'running');
  const operation = await waitForOperation(id);
  assert.equal(operation.status, 'succeeded', operation.message);
  return operation;
}

async function loadCount(id, saveName) {
  const { text } = await request(`/api/servers/${id}/logs`);
  const escaped = saveName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (text.match(new RegExp(`Loading map[^\\n]*/factorio/saves/${escaped}`, 'gi')) ?? []).length;
}

async function waitForLoad(id, saveName, previousCount) {
  for (let attempt = 0; attempt < 180; attempt++) {
    if (await loadCount(id, saveName) > previousCount) return;
    await sleep(500);
  }
  const { text } = await request(`/api/servers/${id}/logs`);
  throw new Error(`Factorio did not log loading ${saveName} after startup:\n${text}`);
}

const current = await inventory();
assert.equal(current.state, 'exited');
const id = current.id;
await request(`/api/servers/${id}/adopt`, { method: 'POST' });
const adopted = await inventory();
assert.equal(adopted.ownership.status, 'verified', JSON.stringify(adopted.ownership));
assert.equal(adopted.managementBlocked, false);

const originalSavePath = '/managed-data/world/saves/world.zip';
const otherSavePath = '/managed-data/world/saves/other.zip';
const closeTimestamp = 1_700_000_000;
await utimes(originalSavePath, closeTimestamp, closeTimestamp);
await utimes(otherSavePath, closeTimestamp + 0.001, closeTimestamp + 0.001);
const backupOperation = await control(id, 'backup', false);
const originalSave = await readFile(originalSavePath);
const expectedOtherSave = await readFile(otherSavePath);
const alternateSave = await readFile('/managed-data/alternate/saves/world.zip');
const upload = await request(`/api/servers/${id}/uploads`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/octet-stream', 'X-Save-Name': 'isolated-upload.zip' },
  body: originalSave,
});
assert.equal(upload.upload.sha256, digest(originalSave));
assert.deepEqual(await readFile(originalSavePath), originalSave);
assert.ok((await stat(otherSavePath, { bigint: true })).mtimeNs > (await stat(originalSavePath, { bigint: true })).mtimeNs,
  'the filesystem retains a one-millisecond save timestamp ordering');
assert.notEqual(digest(originalSave), digest(alternateSave), 'separately generated worlds are distinct');
assert.notEqual(digest(originalSave), digest(expectedOtherSave), 'the archived target saves are distinct');

await copyFile('/managed-data/alternate/saves/world.zip', originalSavePath);
await unlink('/managed-data/world/saves/other.zip');
const changedSave = await readFile(originalSavePath);
assert.equal(digest(changedSave), digest(alternateSave));

const preview = await request(`/api/servers/${id}/backups/${backupOperation.backupId}/restore-preview`);
assert.equal(preview.loadingMode.selection, 'latest-save');
assert.equal(preview.loadingMode.loadLatestSave, true);
assert.equal(preview.target, 'other.zip', 'restoration preserves the newer save selected by upstream latest-save mode');

const restoreStarted = await request(`/api/servers/${id}/operations/restore`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    token: preview.token, previewToken: preview.fingerprint,
    backupId: backupOperation.backupId, confirm: true,
  }),
});
assert.equal(restoreStarted.operation.status, 'running');
const restoreOperation = await waitForOperation(id);
assert.equal(restoreOperation.action, 'restore');
assert.equal(restoreOperation.status, 'succeeded', restoreOperation.message);
assert.equal((await inventory()).state, 'exited');
assert.equal(digest(await readFile(originalSavePath)), digest(originalSave));
assert.equal(digest(await readFile('/managed-data/world/saves/other.zip')), digest(expectedOtherSave));
assert.notEqual(digest(await readFile(originalSavePath)), digest(changedSave));

const rollbackPreview = await request(`/api/servers/${id}/operations/${restoreOperation.id}/rollback-preview`);
const rollbackStarted = await request(`/api/servers/${id}/operations/rollback`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    token: rollbackPreview.token, previewToken: rollbackPreview.fingerprint,
    restoreOperationId: restoreOperation.id, confirm: true,
  }),
});
assert.equal(rollbackStarted.operation.status, 'running');
const rollbackOperation = await waitForOperation(id);
assert.equal(rollbackOperation.action, 'rollback');
assert.equal(rollbackOperation.status, 'succeeded', rollbackOperation.message);
assert.equal(digest(await readFile(originalSavePath)), digest(changedSave));
await assert.rejects(readFile('/managed-data/world/saves/other.zip'), { code: 'ENOENT' });

const latestPreview = await request(`/api/servers/${id}/backups/${backupOperation.backupId}/restore-preview`);
assert.equal(latestPreview.target, 'other.zip');
const latestRestoreStarted = await request(`/api/servers/${id}/operations/restore`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    token: latestPreview.token, previewToken: latestPreview.fingerprint,
    backupId: backupOperation.backupId, confirm: true,
  }),
});
assert.equal(latestRestoreStarted.operation.status, 'running');
const latestRestoreOperation = await waitForOperation(id);
assert.equal(latestRestoreOperation.status, 'succeeded', latestRestoreOperation.message);
assert.equal(digest(await readFile(originalSavePath)), digest(originalSave));
assert.equal(digest(await readFile('/managed-data/world/saves/other.zip')), digest(expectedOtherSave));

const count = await loadCount(id, 'other.zip');
await control(id, 'start');
await waitForLoad(id, 'other.zip', count);
await control(id, 'stop');

const postStartOtherSave = await readFile(otherSavePath);
const postStartMarker = Buffer.from('preserve post-start state');
await writeFile('/managed-data/world/config/post-start-marker', postStartMarker);
const postStartPreview = await request(`/api/servers/${id}/operations/${latestRestoreOperation.id}/rollback-preview`);
assert.equal(postStartPreview.currentState.find((entry) => entry.name === 'config').changedSinceRestore, true);
const postStartRollback = await request(`/api/servers/${id}/operations/rollback`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    token: postStartPreview.token, previewToken: postStartPreview.fingerprint,
    restoreOperationId: latestRestoreOperation.id, confirm: true,
  }),
});
assert.equal(postStartRollback.operation.status, 'running');
const postStartRollbackOperation = await waitForOperation(id);
assert.equal(postStartRollbackOperation.status, 'succeeded', postStartRollbackOperation.message);
assert.equal(digest(await readFile(originalSavePath)), digest(changedSave));
await assert.rejects(readFile(otherSavePath), { code: 'ENOENT' });
assert.deepEqual(
  await readFile(`/managed-data/.manager/restores/${id}/${latestRestoreOperation.id}/replaced/${postStartRollbackOperation.id}/saves/other.zip`),
  postStartOtherSave,
);
assert.deepEqual(
  await readFile(`/managed-data/.manager/restores/${id}/${latestRestoreOperation.id}/replaced/${postStartRollbackOperation.id}/config/post-start-marker`),
  postStartMarker,
);

const originalLoadCount = await loadCount(id, 'world.zip');
await control(id, 'start');
await waitForLoad(id, 'world.zip', originalLoadCount);
await control(id, 'stop');

const backups = await request(`/api/servers/${id}/backups`);
assert.ok(backups.backups.some((backup) => backup.id === latestRestoreOperation.preChangeBackupId && backup.protected));
assert.equal((await inventory()).state, 'exited');
console.log('protected backup, close-timestamp latest-save loading, post-start state preservation and explicit rollback verified');
