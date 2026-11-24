// Runs inside the disposable manager container (see e2e/docker-e2e.sh).
import assert from 'node:assert/strict';

const base = 'http://127.0.0.1:3000';
const [graceful, stubborn, backupTarget] = [process.env.SERVER_GRACEFUL, process.env.SERVER_STUBBORN, process.env.SERVER_BACKUP];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const inventory = async (id) => (await (await fetch(`${base}/api/servers`)).json()).servers.find((s) => s.id === id);
const post = (id, action, body) => fetch(`${base}/api/servers/${id}/operations/${action}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

async function control(id, action) {
  const server = await inventory(id);
  const entry = server.lifecycle?.actions[action];
  assert.ok(entry?.available, `${action} unavailable: ${server.managementBlockReason}`);
  const response = await post(id, action, { token: entry.token, confirm: entry.requiresConfirmation || undefined });
  assert.equal(response.status, 202, await response.text());
  for (let i = 0; i < 120; i++) {
    const { operation } = await inventory(id);
    if (operation.status !== 'running') return operation;
    await sleep(500);
  }
  throw new Error('operation did not finish');
}

for (const id of [graceful, stubborn, backupTarget]) {
  const server = await inventory(id);
  if (server.state !== 'created') throw new Error('unexpected initial state');
  const adopted = await fetch(`${base}/api/servers/${id}/adopt`, { method: 'POST' });
  if (adopted.status !== 201) {
    console.error(`NOT FEASIBLE: adoption returned ${adopted.status}: ${await adopted.text()}`);
    process.exit(3);
  }
  const adoptedServer = await inventory(id);
  if (adoptedServer.ownership.status !== 'verified') {
    // Fail-closed check: controls must be refused and the container left untouched.
    assert.equal(adoptedServer.managementBlocked, true);
    assert.equal((await post(id, 'start', { token: 'f'.repeat(64) })).status, 409);
    assert.equal((await inventory(id)).state, 'created');
    console.error(`NOT FEASIBLE (controls correctly blocked): ownership ${adoptedServer.ownership.status}: ${[...adoptedServer.ownership.conflicts, ...adoptedServer.ownership.issues].join(' ')}`);
    process.exit(3);
  }
}

assert.equal((await post(graceful, 'stop', { token: 'f'.repeat(64) })).status, 400);
assert.equal((await control(graceful, 'start')).status, 'succeeded');
assert.equal((await inventory(graceful)).state, 'running');
const firstStart = (await inventory(graceful)).startedAt;
const restarted = await control(graceful, 'restart');
assert.equal(restarted.status, 'succeeded', restarted.message);
assert.notEqual((await inventory(graceful)).startedAt, firstStart);
assert.equal((await control(graceful, 'stop')).status, 'succeeded');
assert.equal((await inventory(graceful)).state, 'exited');

assert.equal((await control(stubborn, 'start')).status, 'succeeded');
await sleep(1000);
const killed = await control(stubborn, 'restart');
assert.equal(killed.status, 'failed');
assert.match(killed.message, /force-killed/);
const after = await inventory(stubborn);
assert.equal(after.state, 'exited');
assert.equal(after.exitCode, 137);
assert.equal(after.managementBlocked, true);
assert.equal((await post(stubborn, 'start', { token: 'f'.repeat(64) })).status, 409);
assert.equal((await (await post(stubborn, 'acknowledge', { operationId: killed.id })).json()).operation.acknowledged, true);
assert.equal((await inventory(stubborn)).lifecycle.actions.start.available, true);

// Offline backup of a verified, stopped server with real Docker state; the manager never starts it.
const createdTarget = await inventory(backupTarget);
assert.equal(createdTarget.lifecycle.backup.available, false);
assert.equal((await control(backupTarget, 'start')).status, 'succeeded');
const live = await inventory(backupTarget);
assert.equal(live.lifecycle.backup.available, false);
assert.equal((await post(backupTarget, 'backup', { token: 'f'.repeat(64) })).status, 409);
assert.equal((await control(backupTarget, 'stop')).status, 'succeeded');
const backupResponse = await post(backupTarget, 'backup', { token: (await inventory(backupTarget)).lifecycle.backup.token });
assert.equal(backupResponse.status, 202, await backupResponse.text());
let backupOperation;
for (let i = 0; i < 120; i++) {
  backupOperation = (await inventory(backupTarget)).operation;
  if (backupOperation.status !== 'running') break;
  await sleep(500);
}
assert.equal(backupOperation.status, 'succeeded', backupOperation.message);
assert.equal((await inventory(backupTarget)).state, 'exited');
const listing = await (await fetch(`${base}/api/servers/${backupTarget}/backups`)).json();
assert.equal(listing.backups.length, 1);
assert.equal(listing.backups[0].saves[0].archive, 'central-directory-ok');
assert.doesNotMatch(JSON.stringify(listing) + JSON.stringify(backupOperation), /e2e-secret/);
console.log('end-to-end lifecycle and backup checks passed');
