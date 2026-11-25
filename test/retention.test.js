import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, rm, stat, statfs as readStatfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { defaultRetentionPolicy, evaluateRetention, RetentionError, validateRetentionPolicy } from '../src/retention.js';

const id = 'a'.repeat(64);
const selfId = 'b'.repeat(12);
const managerId = 'b'.repeat(64);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const MONTH_MS = 30 * DAY_MS;

const listen = (server, ...args) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(...args, resolve);
});
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function zipBytes(entries = ['save-content']) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  entries.forEach((content, index) => {
    const name = Buffer.from(`world/level-${index}.dat`);
    const data = Buffer.from(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  });
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

function syntheticBackup(nowMs, ageMs, suffix, extra = {}) {
  const created = new Date(nowMs - ageMs);
  const stamp = created.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return {
    id: `${stamp}-${suffix.padStart(16, '0')}`,
    status: 'complete',
    createdAt: created.toISOString(),
    completedAt: created.toISOString(),
    totalBytes: 1000,
    protected: false,
    ...extra,
  };
}

async function seedWorld(view) {
  const world = join(view, 'world');
  await mkdir(join(world, 'saves'), { recursive: true });
  await mkdir(join(world, 'config'), { recursive: true });
  await mkdir(join(world, 'mods'), { recursive: true });
  await writeFile(join(world, 'saves', 'world.zip'), zipBytes(['live-world']));
  await writeFile(join(world, 'config', 'server-settings.json'), '{"name":"Test"}\n');
  await writeFile(join(world, 'mods', 'mod-list.json'), '{"mods":[{"name":"base","enabled":true}]}\n');
  return world;
}

async function lab(t, appOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-retention-'));
  const view = join(directory, 'view');
  await mkdir(view, { mode: 0o700 });
  const world = await seedWorld(view);
  const socketPath = join(directory, 'docker.sock');
  const mount = { Type: 'bind', Source: '/host-data/world', Destination: '/factorio', RW: true };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };

  const docker = {
    status: 'exited',
    exitCode: 0,
    startedAt: 'start-0',
    restart: 'no',
    imageId: `sha256:${'1'.repeat(64)}`,
    version: '2.1.24',
  };

  const daemon = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const { url, method } = request;
    if (url === '/info') {
      return response.end(JSON.stringify({ OSType: 'linux', SecurityOptions: ['name=seccomp'] }));
    }
    if (url === '/containers/json?all=1') {
      return response.end(JSON.stringify([
        { Id: id, Image: 'factoriotools/factorio:2.1.24', Ports: [], Mounts: [mount] },
        { Id: managerId, Image: 'factorio-docker-manager:test', Ports: [], Mounts: [managerMount] },
      ]));
    }
    if (url === `/containers/${selfId}/json`) {
      return response.end(JSON.stringify({
        Id: managerId, Config: { Hostname: selfId }, Mounts: [managerMount],
      }));
    }
    if (url === `/containers/${id}/json`) {
      return response.end(JSON.stringify({
        Id: id,
        Name: '/world',
        Image: docker.imageId,
        Config: {
          Image: 'factoriotools/factorio:2.1.24',
          Labels: { 'factorio.version': docker.version },
          Entrypoint: ['/docker-entrypoint.sh'],
          Cmd: null,
          Env: [
            'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            'SAVES=/factorio/saves',
            'CONFIG=/factorio/config',
            'MODS=/factorio/mods',
            'SCENARIOS=/factorio/scenarios',
            'SCRIPTOUTPUT=/factorio/script-output',
            'LOAD_LATEST_SAVE=false',
            'SAVE_NAME=world',
          ],
        },
        State: {
          Status: docker.status,
          Running: docker.status === 'running',
          ExitCode: docker.exitCode,
          StartedAt: docker.startedAt,
          FinishedAt: 'finish-0',
        },
        HostConfig: {
          NetworkMode: 'bridge',
          PortBindings: {},
          RestartPolicy: { Name: docker.restart, MaximumRetryCount: 0 },
        },
        Mounts: [mount],
      }));
    }
    response.writeHead(404);
    response.end(JSON.stringify({ message: `unhandled ${method} ${url}` }));
  });

  await listen(daemon, socketPath);
  const stateFilePath = join(directory, 'registrations.json');
  const operationsFilePath = join(directory, 'operations.json');
  const retentionFilePath = join(directory, 'retention-policies.json');
  const readMountInfo = async () => `10 1 8:1 / ${view} rw - ext4 /dev/sda1 rw\n`;
  let freeBytesOverride = null;
  const statfsFn = async (path) => {
    const real = await readStatfs(path);
    if (freeBytesOverride !== null) {
      return { ...real, bsize: 4096, bavail: Math.floor(freeBytesOverride / 4096), blocks: 4_000_000 };
    }
    return { ...real, bavail: Math.max(Number(real.bavail), 2_000_000), bsize: Math.max(Number(real.bsize), 4096) };
  };

  let clockMs = Date.parse('2026-06-01T12:00:00.000Z');
  const nowFn = () => new Date(clockMs);

  const buildApp = (extra = {}) => createApp({
    dockerSocketPath: socketPath,
    stateFilePath,
    operationsFilePath,
    retentionFilePath,
    dataView: view,
    selfId,
    readMountInfo,
    statfsFn,
    nowFn,
    settleMs: 10,
    ...appOptions,
    ...extra,
  });

  let app = buildApp();
  await listen(app, 0, '127.0.0.1');
  let base = `http://127.0.0.1:${app.address().port}`;

  t.after(async () => {
    await close(app);
    await close(daemon);
    await rm(directory, { recursive: true, force: true });
  });

  async function api(path, options = {}) {
    const response = await fetch(`${base}${path}`, options);
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body };
  }

  async function jsonApi(method, path, payload) {
    return api(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async function adopt() {
    const res = await api(`/api/servers/${id}/adopt`, { method: 'POST' });
    assert.equal(res.status, 201);
  }

  async function serverState() {
    const res = await api('/api/servers');
    assert.equal(res.status, 200);
    return res.body.servers.find((s) => s.id === id);
  }

  async function waitOperation(expectedId = null) {
    for (let i = 0; i < 150; i++) {
      const res = await api(`/api/servers/${id}/operation`);
      const op = res.body.operation;
      if (op && (!expectedId || op.id === expectedId) && op.status !== 'running') return op;
      await sleep(20);
    }
    throw new Error('operation timed out');
  }

  async function createBackupAt(isoTimestamp, extraBody = {}) {
    clockMs = Date.parse(isoTimestamp);
    const server = await serverState();
    assert.equal(server.lifecycle.backup.available, true, server.lifecycle.backup.reason);
    const res = await jsonApi('POST', `/api/servers/${id}/operations/backup`, {
      token: server.lifecycle.backup.token,
      ...extraBody,
    });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const op = await waitOperation(res.body.operation.id);
    assert.equal(op.status, 'succeeded', op.message);
    return op.backupId;
  }

  async function restartApp(extra = {}) {
    await close(app);
    app = buildApp(extra);
    await listen(app, 0, '127.0.0.1');
    base = `http://127.0.0.1:${app.address().port}`;
  }

  return {
    directory,
    view,
    world,
    retentionFilePath,
    operationsFilePath,
    docker,
    api,
    jsonApi,
    adopt,
    serverState,
    waitOperation,
    createBackupAt,
    restartApp,
    setClock: (iso) => { clockMs = Date.parse(iso); },
    setFreeBytes: (bytes) => { freeBytesOverride = bytes; },
  };
}

test('unit: validates retention policies and rejects invalid configurations', () => {
  const valid = validateRetentionPolicy({
    keepAllMinutes: 30,
    hourly: 12,
    daily: 7,
    weekly: 4,
    monthly: 2,
    lowDiskBytes: 512 * 1024 * 1024,
  });
  assert.deepEqual(valid, {
    keepAllMinutes: 30,
    hourly: 12,
    daily: 7,
    weekly: 4,
    monthly: 2,
    lowDiskBytes: 512 * 1024 * 1024,
  });

  // Defaults are filled when omitted
  assert.deepEqual(validateRetentionPolicy({}), defaultRetentionPolicy);

  for (const bad of [
    null,
    [],
    'policy',
    { hourly: -1 },
    { hourly: 1.5 },
    { hourly: '24' },
    { hourly: 721 },
    { daily: 366 },
    { weekly: 105 },
    { monthly: 61 },
    { keepAllMinutes: 10081 },
    { lowDiskBytes: -5 },
    { unknownField: 1 },
  ]) {
    assert.throws(() => validateRetentionPolicy(bad), RetentionError);
  }
});

test('unit: controlled-clock time buckets, exact 1 ms boundaries, and sparse backups', () => {
  const nowMs = Date.parse('2026-06-15T12:00:00.000Z');
  const policy = {
    keepAllMinutes: 60,
    hourly: 24,
    daily: 7,
    weekly: 4,
    monthly: 2,
    lowDiskBytes: 0,
  };

  const backups = [
    // Inside keep-all window (inclusive at 60m)
    syntheticBackup(nowMs, 10 * 60 * 1000, '1'),
    syntheticBackup(nowMs, 60 * 60 * 1000, '2'),
    // 1 ms past keep-all window -> in hourly:1, same bucket as '2' (older, so deleted)
    syntheticBackup(nowMs, 60 * 60 * 1000 + 1, '3'),
    // Multiple in hourly:5 -> keep newest ('4'), delete older ('5')
    syntheticBackup(nowMs, 5 * HOUR_MS + 1000, '4'),
    syntheticBackup(nowMs, 5 * HOUR_MS + 30 * 60 * 1000, '5'),
    // Exact hourly boundary: 24h - 1ms -> hourly:23 (kept)
    syntheticBackup(nowMs, 24 * HOUR_MS - 1, '6'),
    // Exact hourly expiry: 24h + 0ms -> hourly:24 (outside hourly), but daily:1 (kept)
    syntheticBackup(nowMs, 24 * HOUR_MS, '7'),
    // Older in daily:1 -> deleted
    syntheticBackup(nowMs, 30 * HOUR_MS, '8'),
    // Sparse gap: 5 days ago -> daily:5 (kept)
    syntheticBackup(nowMs, 5 * DAY_MS + 1000, '9'),
    // Exact daily expiry: 7d - 1ms -> daily:6 (kept) vs 7d -> weekly:1 (kept)
    syntheticBackup(nowMs, 7 * DAY_MS - 1, 'a'),
    syntheticBackup(nowMs, 7 * DAY_MS, 'b'),
    // Older in weekly:1 -> deleted
    syntheticBackup(nowMs, 10 * DAY_MS, 'c'),
    // Exact weekly boundary: 4w - 1ms -> weekly:3 (kept)
    syntheticBackup(nowMs, 4 * WEEK_MS - 1, 'd'),
    // Monthly bucket 1 (30d..60d-1ms): 45d -> kept, 50d -> deleted
    syntheticBackup(nowMs, 45 * DAY_MS, 'e'),
    syntheticBackup(nowMs, 50 * DAY_MS, 'f'),
    // Exact monthly expiry: 2 * 30d - 1ms -> monthly:1 (older than 'e', so deleted),
    // and 2 * 30d -> outside all buckets -> deleted
    syntheticBackup(nowMs, 2 * MONTH_MS, '10'),
  ];

  const plan = evaluateRetention({ backups, policy, now: new Date(nowMs) });
  const keptSuffixes = new Set(plan.keep.map((b) => b.id.split('-')[1].replace(/^0+/, '')));
  const delSuffixes = new Set(plan.delete.map((b) => b.id.split('-')[1].replace(/^0+/, '')));

  for (const s of ['1', '2', '4', '6', '7', '9', 'a', 'b', 'd', 'e']) {
    assert.equal(keptSuffixes.has(s), true, `expected backup ${s} to be kept`);
  }
  for (const s of ['3', '5', '8', 'c', 'f', '10']) {
    assert.equal(delSuffixes.has(s), true, `expected backup ${s} to be deleted`);
  }

  // Verify exact reasons on key entries
  const entry2 = plan.keep.find((b) => b.id.endsWith('0000000000000002'));
  assert.ok(entry2.reasons.includes('keep-all-window'));
  assert.ok(entry2.reasons.includes('hourly:1'));
  const entry6 = plan.keep.find((b) => b.id.endsWith('0000000000000006'));
  assert.ok(entry6.reasons.includes('hourly:23'));
  const entry7 = plan.keep.find((b) => b.id.endsWith('0000000000000007'));
  assert.ok(!entry7.reasons.some((r) => r.startsWith('hourly:')));
  assert.ok(entry7.reasons.includes('daily:1'));
});

test('unit: preserves last usable recovery point, protected backups, recovery references, and skips invalid/incomplete', () => {
  const nowMs = Date.parse('2026-06-15T12:00:00.000Z');
  const zeroPolicy = { keepAllMinutes: 0, hourly: 0, daily: 0, weekly: 0, monthly: 0, lowDiskBytes: 0 };

  const newestComplete = syntheticBackup(nowMs, 365 * DAY_MS, '1');
  const oldProtectedManifest = syntheticBackup(nowMs, 400 * DAY_MS, '2', { protected: true });
  const oldProtectedManual = syntheticBackup(nowMs, 410 * DAY_MS, '3');
  const oldReferenced = syntheticBackup(nowMs, 420 * DAY_MS, '4');
  const futureBackup = syntheticBackup(nowMs, -60_000, '5');
  const oldExpired = syntheticBackup(nowMs, 430 * DAY_MS, '6');
  const invalidNewer = { id: '20260615T115900Z-ffffffffffffffff', status: 'invalid', reason: 'Corrupt manifest.' };
  const unreadableTs = { id: '20260615T115800Z-eeeeeeeeeeeeeeee', status: 'complete', createdAt: 'not-a-date', completedAt: 'not-a-date', totalBytes: 500 };

  // Test last-usable-recovery-point when newest usable is 1 year old (and no future backup)
  const planOnlyOld = evaluateRetention({
    backups: [invalidNewer, unreadableTs, newestComplete, oldProtectedManifest, oldProtectedManual, oldReferenced, oldExpired],
    incomplete: [{ id: '20260615T115959Z-dddddddddddddddd', status: 'incomplete' }],
    unrecognized: 2,
    policy: zeroPolicy,
    now: new Date(nowMs),
    protectedBackupIds: [oldProtectedManual.id],
    referencedBackupIds: [oldReferenced.id],
  });

  const keepById = new Map(planOnlyOld.keep.map((b) => [b.id, b]));
  assert.ok(keepById.get(newestComplete.id).reasons.includes('last-usable-recovery-point'));
  assert.ok(keepById.get(oldProtectedManifest.id).reasons.includes('protected-manifest'));
  assert.ok(keepById.get(oldProtectedManual.id).reasons.includes('protected-manual'));
  assert.ok(keepById.get(oldReferenced.id).reasons.includes('referenced-by-recovery'));
  assert.deepEqual(planOnlyOld.delete.map((b) => b.id), [oldExpired.id]);
  assert.equal(planOnlyOld.skipped.length, 3);
  assert.equal(planOnlyOld.unrecognizedCount, 2);

  // Future-dated backup is kept conservatively
  const planFuture = evaluateRetention({
    backups: [futureBackup, oldExpired],
    policy: zeroPolicy,
    now: new Date(nowMs),
  });
  const futureEntry = planFuture.keep.find((b) => b.id === futureBackup.id);
  assert.ok(futureEntry.reasons.includes('future-timestamp'));
  assert.deepEqual(planFuture.delete.map((b) => b.id), [oldExpired.id]);
});

test('persists retention policy with mode 0600, protects manual/pre-change backups, previews and prunes expired backups', async (t) => {
  const ctx = await lab(t);
  await ctx.adopt();

  // Invalid policy rejected
  const badPolicy = await ctx.jsonApi('PUT', `/api/servers/${id}/retention`, { hourly: -5 });
  assert.equal(badPolicy.status, 400);

  // Save custom retention policy: keepAll=0, hourly=2, daily=0, weekly=0, monthly=0
  const saved = await ctx.jsonApi('PUT', `/api/servers/${id}/retention`, {
    keepAllMinutes: 0,
    hourly: 2,
    daily: 0,
    weekly: 0,
    monthly: 0,
    lowDiskBytes: 256 * 1024 * 1024,
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.isDefault, false);
  const fileStat = await stat(ctx.retentionFilePath);
  assert.equal(fileStat.mode & 0o777, 0o600);

  // Create backups at controlled timestamps
  const bOldExpired1 = await ctx.createBackupAt('2026-06-01T07:00:00.000Z');
  const bOldProtectedManifest = await ctx.createBackupAt('2026-06-01T07:30:00.000Z', { protected: true });
  const bOldManualProtected = await ctx.createBackupAt('2026-06-01T08:00:00.000Z');
  const bHourly1Older = await ctx.createBackupAt('2026-06-01T10:10:00.000Z');
  const bHourly1Newer = await ctx.createBackupAt('2026-06-01T10:50:00.000Z');
  const bNewest = await ctx.createBackupAt('2026-06-01T11:30:00.000Z');

  // Protect bOldManualProtected via API
  const protRes = await ctx.jsonApi('PUT', `/api/servers/${id}/backups/${bOldManualProtected}/protection`, { protected: true });
  assert.equal(protRes.status, 200);
  assert.equal(protRes.body.protected, true);

  // Attempting to unprotect immutable manifest-protected backup fails with 409
  const unprotManifest = await ctx.jsonApi('PUT', `/api/servers/${id}/backups/${bOldProtectedManifest}/protection`, { protected: false });
  assert.equal(unprotManifest.status, 409);

  // Restart app to verify policy and manual protection survive restart
  await ctx.restartApp();
  ctx.setClock('2026-06-01T12:00:00.000Z');

  const getPolicy = await ctx.api(`/api/servers/${id}/retention`);
  assert.equal(getPolicy.status, 200);
  assert.equal(getPolicy.body.policy.hourly, 2);
  assert.deepEqual(getPolicy.body.protectedBackupIds, [bOldManualProtected]);

  // Preview retention
  const previewRes = await ctx.api(`/api/servers/${id}/backups/retention-preview`);
  assert.equal(previewRes.status, 200);
  const preview = previewRes.body;
  assert.equal(preview.disk.lowDiskWarning, false);
  const deleteIds = preview.delete.map((b) => b.id).sort();
  assert.deepEqual(deleteIds, [bOldExpired1, bHourly1Older].sort());
  const keepIds = new Set(preview.keep.map((b) => b.id));
  assert.ok(keepIds.has(bOldProtectedManifest));
  assert.ok(keepIds.has(bOldManualProtected));
  assert.ok(keepIds.has(bHourly1Newer));
  assert.ok(keepIds.has(bNewest));

  // Missing confirm: true rejected with 400
  const unconfirmed = await ctx.jsonApi('POST', `/api/servers/${id}/operations/prune-backups`, {
    token: preview.token,
    previewToken: preview.fingerprint,
  });
  assert.equal(unconfirmed.status, 400);

  // Confirmed prune succeeds
  const pruneReq = await ctx.jsonApi('POST', `/api/servers/${id}/operations/prune-backups`, {
    token: preview.token,
    previewToken: preview.fingerprint,
    confirm: true,
  });
  assert.equal(pruneReq.status, 202);
  const op = await ctx.waitOperation(pruneReq.body.operation.id);
  assert.equal(op.status, 'succeeded', op.message);
  assert.equal(op.pruneResult.deleted.length, 2);
  assert.equal(op.pruneResult.failed.length, 0);

  // Verify on disk that only the 4 kept backups remain
  const remaining = await readdir(join(ctx.view, '.manager', 'backups', id));
  assert.deepEqual(remaining.sort(), [bOldProtectedManifest, bOldManualProtected, bHourly1Newer, bNewest].sort());
});

test('stale preview fails closed on concurrent backup or clock boundary shift, and recovery-referenced backups are protected', async (t) => {
  const ctx = await lab(t);
  await ctx.adopt();

  await ctx.jsonApi('PUT', `/api/servers/${id}/retention`, {
    keepAllMinutes: 0,
    hourly: 1,
    daily: 0,
    weekly: 0,
    monthly: 0,
    lowDiskBytes: 0,
  });

  const b1 = await ctx.createBackupAt('2026-06-01T08:00:00.000Z');
  const b2 = await ctx.createBackupAt('2026-06-01T11:30:00.000Z');
  ctx.setClock('2026-06-01T12:00:00.000Z');

  const preview1 = (await ctx.api(`/api/servers/${id}/backups/retention-preview`)).body;
  assert.deepEqual(preview1.delete.map((b) => b.id), [b1]);

  // Create a new backup concurrently -> preview1 must fail closed with 409
  const b3 = await ctx.createBackupAt('2026-06-01T12:05:00.000Z');
  const staleRes = await ctx.jsonApi('POST', `/api/servers/${id}/operations/prune-backups`, {
    token: preview1.token,
    previewToken: preview1.fingerprint,
    confirm: true,
  });
  assert.equal(staleRes.status, 409);

  // Perform a restore from b1 so b1 is referenced in recovery history (targetBackupId)
  const restorePrev = await ctx.api(`/api/servers/${id}/backups/${b1}/restore-preview`);
  assert.equal(restorePrev.status, 200);
  const restoreReq = await ctx.jsonApi('POST', `/api/servers/${id}/operations/restore`, {
    token: restorePrev.body.token,
    previewToken: restorePrev.body.fingerprint,
    backupId: b1,
    confirm: true,
  });
  assert.equal(restoreReq.status, 202);
  const restoreOp = await ctx.waitOperation(restoreReq.body.operation.id);
  assert.equal(restoreOp.status, 'succeeded', restoreOp.message);

  // Advance clock far into the future so all buckets expire; b1 must STILL be kept because of recovery reference!
  ctx.setClock('2026-06-10T12:00:00.000Z');
  const preview2 = (await ctx.api(`/api/servers/${id}/backups/retention-preview`)).body;
  const keepMap = new Map(preview2.keep.map((b) => [b.id, b.reasons]));
  assert.ok(keepMap.get(b1)?.includes('referenced-by-recovery'), `expected b1 to be kept via recovery reference, got ${JSON.stringify([...keepMap])}`);
  // The pre-change backup created during restore is also kept as protected + referenced
  assert.ok(keepMap.has(restoreOp.preChangeBackupId));
  // Unreferenced expired backups (b2, b3) are candidates (except whichever is newest usable if any)
  assert.ok(preview2.delete.some((b) => b.id === b2 || b.id === b3));
});

test('reports failed deletions explicitly without false success and surfaces low disk space warnings', async (t) => {
  let failDeleteId = null;
  const ctx = await lab(t, {
    backupHooks: {
      beforeDeleteBackup: async (backupId) => {
        if (backupId === failDeleteId) {
          const err = new Error('Simulated EACCES permission denied while unlinking backup');
          err.code = 'EACCES';
          throw err;
        }
      },
    },
  });
  await ctx.adopt();

  // Configure low-disk threshold higher than available space to trigger low disk warning
  await ctx.jsonApi('PUT', `/api/servers/${id}/retention`, {
    keepAllMinutes: 0,
    hourly: 0,
    daily: 0,
    weekly: 0,
    monthly: 0,
    lowDiskBytes: 512 * 1024 * 1024,
  });

  const b1 = await ctx.createBackupAt('2026-06-01T06:00:00.000Z');
  const b2 = await ctx.createBackupAt('2026-06-01T07:00:00.000Z');
  const b3 = await ctx.createBackupAt('2026-06-01T08:00:00.000Z');
  ctx.setClock('2026-06-01T12:00:00.000Z');

  // Simulate low disk space (100 MiB free < 512 MiB threshold)
  ctx.setFreeBytes(100 * 1024 * 1024);

  const retentionRes = await ctx.api(`/api/servers/${id}/retention`);
  assert.equal(retentionRes.status, 200);
  assert.equal(retentionRes.body.disk.lowDiskWarning, true);
  assert.match(retentionRes.body.disk.warningMessage, /Low free disk space/i);

  const previewRes = await ctx.api(`/api/servers/${id}/backups/retention-preview`);
  assert.equal(previewRes.status, 200);
  assert.equal(previewRes.body.disk.lowDiskWarning, true);
  assert.ok(previewRes.body.warnings.some((w) => /Low free disk space/i.test(w)));
  assert.deepEqual(previewRes.body.delete.map((b) => b.id).sort(), [b1, b2].sort());
  // b3 is preserved as last-usable-recovery-point
  assert.deepEqual(previewRes.body.keep.map((b) => b.id), [b3]);

  // Inject failure on b2 while b1 succeeds
  failDeleteId = b2;
  const pruneReq = await ctx.jsonApi('POST', `/api/servers/${id}/operations/prune-backups`, {
    token: previewRes.body.token,
    previewToken: previewRes.body.fingerprint,
    confirm: true,
  });
  assert.equal(pruneReq.status, 202);
  const op = await ctx.waitOperation(pruneReq.body.operation.id);
  assert.equal(op.status, 'failed');
  assert.equal(op.needsAcknowledgement, true);
  assert.equal(op.pruneResult.deleted.length, 1);
  assert.equal(op.pruneResult.deleted[0].id, b1);
  assert.equal(op.pruneResult.failed.length, 1);
  assert.equal(op.pruneResult.failed[0].id, b2);
  assert.match(op.pruneResult.failed[0].error, /EACCES/);
  assert.ok(op.warnings.some((w) => /Low free disk space/i.test(w)));

  // Blocked until acknowledged
  const blockedPreview = await ctx.api(`/api/servers/${id}/backups/retention-preview`);
  assert.equal(blockedPreview.status, 409);

  // Acknowledge clears the block
  const ack = await ctx.jsonApi('POST', `/api/servers/${id}/operations/acknowledge`, { operationId: op.id });
  assert.equal(ack.status, 200);
  assert.equal(ack.body.operation.acknowledged, true);

  // b2 and b3 still exist on disk
  const remaining = await readdir(join(ctx.view, '.manager', 'backups', id));
  assert.deepEqual(remaining.sort(), [b2, b3].sort());
});
