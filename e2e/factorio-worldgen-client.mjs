import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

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
  const result = servers.find((item) => item.name === 'worldgen-target');
  assert.ok(result, 'worldgen-target not found');
  return result;
}

async function finished(id) {
  for (let attempt = 0; attempt < 600; attempt++) {
    const { operation } = await request(`/api/servers/${id}/operation`);
    if (operation && operation.status !== 'running') return operation;
    await sleep(250);
  }
  throw new Error('operation timed out');
}

async function control(id, action) {
  const current = await server();
  const entry = current.lifecycle.actions[action];
  assert.equal(entry.available, true, entry.reason);
  await request(`/api/servers/${id}/operations/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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
  throw new Error('Factorio did not log loading the activated generated world');
}

const discovered = await server();
const id = discovered.id;
assert.equal(discovered.state, 'exited');
await request(`/api/servers/${id}/adopt`, { method: 'POST' });
let adopted = await server();
assert.equal(adopted.ownership.status, 'verified');
assert.equal(adopted.lifecycle.generate.available, true);

const liveSavePath = '/managed-data/world/saves/world.zip';
const liveSettingsPath = '/managed-data/world/config/server-settings.json';
const originalSave = await readFile(liveSavePath);
const originalSettings = await readFile(liveSettingsPath);

// 1. Failure case: invalid preset causes real Factorio to exit non-zero; live data must remain untouched.
await request(`/api/servers/${id}/operations/generate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    token: adopted.lifecycle.generate.token,
    name: 'should-fail.zip',
    preset: 'nonexistent-preset-xyz',
  }),
});
const failedOp = await finished(id);
assert.equal(failedOp.status, 'failed', failedOp.message);
assert.equal(failedOp.needsAcknowledgement, true);
assert.equal(digest(await readFile(liveSavePath)), digest(originalSave));
assert.deepEqual(await readFile(liveSettingsPath), originalSettings);
assert.deepEqual(await readdir(`/managed-data/.manager/worldgen/${id}`), []);

await request(`/api/servers/${id}/operations/acknowledge`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ operationId: failedOp.id }),
});

// 2. Happy path: generate a real Factorio 2.1.24 world in isolated staging with preset, seed and settings.
// Factorio requires a complete map-settings.json when --map-settings is passed.
const baseMapSettings = JSON.parse(await readFile('/managed-data/world/config/map-settings.json', 'utf8'));
baseMapSettings.pollution.enabled = false;
adopted = await server();
assert.equal(adopted.lifecycle.generate.available, true);
await request(`/api/servers/${id}/operations/generate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    token: adopted.lifecycle.generate.token,
    name: 'isolated-new.zip',
    preset: 'rich-resources',
    seed: 1337,
    mapGenSettings: { seed: 1337 },
    mapSettings: baseMapSettings,
  }),
});
const genOp = await finished(id);
assert.equal(genOp.status, 'succeeded', genOp.message);
assert.ok(genOp.generatedUpload?.id);
assert.equal(genOp.generatedUpload.name, 'isolated-new.zip');
assert.ok(genOp.generatedUpload.size > 1000, 'generated archive should be a real Factorio save');
assert.notEqual(genOp.generatedUpload.sha256, digest(originalSave));

// Live data must still be completely untouched after generation.
assert.equal(digest(await readFile(liveSavePath)), digest(originalSave));
assert.deepEqual(await readFile(liveSettingsPath), originalSettings);
assert.deepEqual(await readdir(`/managed-data/.manager/worldgen/${id}`), []);

// 3. Separate confirmed activation through Feature 8.
const listed = await request(`/api/servers/${id}/uploads`);
assert.ok(listed.uploads.some((u) => u.id === genOp.generatedUpload.id && u.name === 'isolated-new.zip'));

const preview = await request(`/api/servers/${id}/uploads/${genOp.generatedUpload.id}/selection-preview`);
assert.equal(preview.target, 'world.zip');
assert.equal(preview.currentSha256, digest(originalSave));
assert.equal(preview.uploadSha256, genOp.generatedUpload.sha256);

await request(`/api/servers/${id}/operations/select`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    token: preview.token,
    previewToken: preview.fingerprint,
    uploadId: genOp.generatedUpload.id,
    confirm: true,
  }),
});
const selected = await finished(id);
assert.equal(selected.status, 'succeeded', selected.message);
assert.equal(digest(await readFile(liveSavePath)), genOp.generatedUpload.sha256);
assert.equal(
  digest(await readFile(`/managed-data/.manager/backups/${id}/${selected.preChangeBackupId}/saves/world.zip`)),
  digest(originalSave),
);

// 4. Start the real Factorio server to verify it actually loads the generated world, then stop cleanly.
const previousMarker = await loadMarker(id);
await control(id, 'start');
await waitForLoad(id, previousMarker);
await control(id, 'stop');
console.log('real Factorio 2.1.24 isolated world creation, failure isolation, feature-8 activation, and live load verified');
