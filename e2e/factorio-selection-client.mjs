import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const base = 'http://127.0.0.1:3000';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function request(path, options = {}) {
  const response = await fetch(`${base}${path}`, options);
  const body = await response.json();
  if (!response.ok) throw new Error(`${path}: ${body.error ?? response.status}`);
  return body;
}
async function server() {
  const { servers } = await request('/api/servers');
  const result = servers.find((item) => item.name === 'restore-fixed');
  assert.ok(result);
  return result;
}
async function finished(id) {
  for (let attempt = 0; attempt < 480; attempt++) {
    const { operation } = await request(`/api/servers/${id}/operation`);
    if (operation && operation.status !== 'running') return operation;
    await sleep(250);
  }
  throw new Error('selection operation timed out');
}
async function control(id, action) {
  const current = await server();
  const entry = current.lifecycle.actions[action];
  assert.equal(entry.available, true, entry.reason);
  await request(`/api/servers/${id}/operations/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: entry.token, confirm: true }),
  });
  const result = await finished(id);
  assert.equal(result.status, 'succeeded', result.message);
}
async function loadMarker(id) {
  const { text } = await request(`/api/servers/${id}/logs`);
  return text.split('\n').filter((line) => /Loading map.*\/factorio\/saves\/world\.zip/i.test(line)).at(-1) ?? null;
}
async function waitForLoad(id, previous) {
  for (let attempt = 0; attempt < 180; attempt++) {
    const marker = await loadMarker(id);
    if (marker && marker !== previous) return;
    await sleep(500);
  }
  throw new Error('Factorio did not log loading the selected fixed path');
}

const discovered = await server();
const id = discovered.id;
assert.equal(discovered.state, 'exited');
await request(`/api/servers/${id}/adopt`, { method: 'POST' });
assert.equal((await server()).ownership.status, 'verified');
const path = '/managed-data/fixed/saves/world.zip';
const otherPath = '/managed-data/fixed/saves/other.zip';
const original = await readFile(path);
const other = await readFile(otherPath);
const desired = await readFile('/managed-data/alternate/saves/world.zip');
assert.notEqual(digest(original), digest(desired));

const staged = await request(`/api/servers/${id}/uploads`, {
  method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Save-Name': 'selected.zip' }, body: desired,
});
const preview = await request(`/api/servers/${id}/uploads/${staged.upload.id}/selection-preview`);
assert.equal(preview.target, 'world.zip');
assert.equal(preview.currentSha256, digest(original));
assert.equal(preview.uploadSha256, digest(desired));
await request(`/api/servers/${id}/operations/select`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ token: preview.token, previewToken: preview.fingerprint, uploadId: staged.upload.id, confirm: true }),
});
const selected = await finished(id);
assert.equal(selected.status, 'succeeded', selected.message);
assert.equal(digest(await readFile(path)), digest(desired));
assert.deepEqual(await readFile(otherPath), other);
assert.equal(digest(await readFile(`/managed-data/.manager/backups/${id}/${selected.preChangeBackupId}/saves/world.zip`)), digest(original));

let marker = await loadMarker(id);
await control(id, 'start');
await waitForLoad(id, marker);
await control(id, 'stop');
let current = await readFile(path);
if (digest(current) !== selected.selection.acceptedSha256) {
  const review = await request(`/api/servers/${id}/selection-review`);
  await request(`/api/servers/${id}/selection-review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: review.token, previewToken: review.fingerprint, confirm: true }),
  });
}
marker = await loadMarker(id);
await control(id, 'start');
await waitForLoad(id, marker);
await control(id, 'stop');
current = await readFile(path);

const rollback = await request(`/api/servers/${id}/operations/${selected.id}/rollback-preview`);
await request(`/api/servers/${id}/operations/rollback`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ token: rollback.token, previewToken: rollback.fingerprint, restoreOperationId: selected.id, confirm: true }),
});
const rolledBack = await finished(id);
assert.equal(rolledBack.status, 'succeeded', rolledBack.message);
assert.equal(digest(await readFile(path)), digest(original));
assert.equal(digest(await readFile(`/managed-data/.manager/restores/${id}/${selected.id}/replaced/${rolledBack.id}/saves/world.zip`)), digest(current));
console.log('fixed-name uploaded selection, repeated actual loading, preserved autosave and rollback verified');
