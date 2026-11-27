import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, open, readFile, rm, stat, statfs as readStatfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { createApp } from '../src/server.js';
import { readModInfoFromZipHandle } from '../src/mods.js';

const id = 'a'.repeat(64);
const selfId = 'b'.repeat(12);
const managerId = 'b'.repeat(64);

const listen = (server, ...args) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(...args, resolve);
});
const close = (server) => new Promise((resolve) => {
  server.closeAllConnections?.();
  server.close(resolve);
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const item of entries) {
    const name = Buffer.from(item.name, 'utf8');
    const raw = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data, 'utf8');
    const method = item.method ?? 0;
    const payload = method === 8 ? deflateRawSync(raw) : raw;
    const checksum = item.crc ?? crc32(raw);
    const uncompressedSize = item.spoofUncompressed ?? raw.length;
    const compressedSize = payload.length;
    const flags = item.flags ?? 0x800;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + payload.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

function makeModZip(info, { method = 0, folder = `${info.name}_${info.version}`, extraEntries = [] } = {}) {
  return buildZip([
    { name: `${folder}/info.json`, data: JSON.stringify(info, null, 2), method },
    { name: `${folder}/data.lua`, data: '-- mod script\n', method },
    ...extraEntries,
  ]);
}

async function seedWorld(view) {
  const world = join(view, 'world');
  await mkdir(join(world, 'saves'), { recursive: true });
  await mkdir(join(world, 'config'), { recursive: true });
  await mkdir(join(world, 'mods'), { recursive: true });
  await writeFile(join(world, 'saves', 'world.zip'), buildZip([{ name: 'world/level.dat', data: 'save-data' }]));
  await writeFile(join(world, 'config', 'server-settings.json'), JSON.stringify({ name: 'Mod Test Server' }));
  await writeFile(join(world, 'mods', 'mod-settings.dat'), Buffer.from('SETTINGS_BINARY_V1'));
  return world;
}

async function lab(t, appOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-mods-'));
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
    extraEnv: ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'],
    ownershipValid: true,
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
        Id: managerId,
        Config: { Hostname: selfId },
        Mounts: docker.ownershipValid ? [managerMount] : [],
      }));
    }
    if (url === `/containers/${id}/json`) {
      return response.end(JSON.stringify({
        Id: id,
        Name: '/world',
        Image: docker.imageId,
        Config: {
          Image: 'factoriotools/factorio:2.1.24',
          Labels: docker.version ? { 'factorio.version': docker.version } : {},
          Entrypoint: ['/docker-entrypoint.sh'],
          Cmd: null,
          Env: [
            'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            'SAVES=/factorio/saves',
            'CONFIG=/factorio/config',
            'MODS=/factorio/mods',
            'SCENARIOS=/factorio/scenarios',
            'SCRIPTOUTPUT=/factorio/script-output',
            ...docker.extraEnv,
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
  const auditFilePath = join(directory, 'audit.jsonl');
  const readMountInfo = async () => `10 1 8:1 / ${view} rw - ext4 /dev/sda1 rw\n`;
  const statfsFn = async (path) => {
    const real = await readStatfs(path);
    return { ...real, bavail: Math.max(Number(real.bavail), 2_000_000), bsize: Math.max(Number(real.bsize), 4096) };
  };

  const app = createApp({
    dockerSocketPath: socketPath,
    stateFilePath,
    operationsFilePath,
    auditFilePath,
    dataView: view,
    selfId,
    readMountInfo,
    statfsFn,
    settleMs: 10,
    ...appOptions,
  });
  await listen(app, 0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.address().port}`;

  t.after(async () => {
    await close(app);
    await close(daemon);
    await rm(directory, { recursive: true, force: true });
  });

  const api = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const options = { method, headers: { ...headers } };
    if (body !== undefined) {
      if (Buffer.isBuffer(body)) {
        options.headers['Content-Type'] = options.headers['Content-Type'] ?? 'application/octet-stream';
        options.body = body;
      } else {
        options.headers['Content-Type'] = options.headers['Content-Type'] ?? 'application/json';
        options.body = typeof body === 'string' ? body : JSON.stringify(body);
      }
    }
    const response = await fetch(`${base}${path}`, options);
    const data = await response.json().catch(() => null);
    return { status: response.status, data };
  };

  const waitOperation = async (timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { data } = await api(`/api/servers/${id}/operation`);
      if (data?.operation && data.operation.status !== 'running') return data.operation;
      await sleep(20);
    }
    throw new Error('Timed out waiting for operation to finish');
  };

  const adopted = await api(`/api/servers/${id}/adopt`, { method: 'POST' });
  assert.equal(adopted.status, 201);

  return { directory, view, world, docker, api, waitOperation, auditFilePath };
}

test('unit: safe mod ZIP info.json parsing supports stored/deflate and rejects zip bombs, missing info.json, traversal, and DLC spoofing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factorio-mod-zip-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const checkBytes = async (buf) => {
    const p = join(dir, `${Math.random().toString(16).slice(2)}.zip`);
    await writeFile(p, buf);
    const handle = await open(p, 'r');
    try {
      return await readModInfoFromZipHandle(handle, buf.length);
    } finally {
      await handle.close();
    }
  };

  // Valid stored (method 0) & deflate (method 8)
  const storedInfo = {
    name: 'awesome-belts',
    version: '1.2.3',
    title: 'Awesome Belts',
    author: 'Engineer',
    factorio_version: '2.0',
    dependencies: ['base >= 2.0', '? space-age'],
  };
  const storedParsed = await checkBytes(makeModZip(storedInfo, { method: 0 }));
  assert.equal(storedParsed.name, 'awesome-belts');
  assert.equal(storedParsed.version, '1.2.3');
  assert.equal(storedParsed.factorio_version, '2.0');
  assert.deepEqual(storedParsed.dependencies, ['base >= 2.0', '? space-age']);

  const deflatedParsed = await checkBytes(makeModZip(storedInfo, { method: 8 }));
  assert.equal(deflatedParsed.name, 'awesome-belts');
  assert.equal(deflatedParsed.title, 'Awesome Belts');

  // Missing info.json (or root info.json without <modFolder>/)
  await assert.rejects(
    checkBytes(buildZip([{ name: 'info.json', data: JSON.stringify(storedInfo) }])),
    /exactly one <modFolder>\/info\.json/,
  );

  // Zip bomb: compressed stream inflates beyond 512 KiB even when header lies about uncompressed size
  const bombData = Buffer.alloc(600 * 1024, 0x41);
  const bombZip = buildZip([
    { name: 'bomb_1.0.0/info.json', data: bombData, method: 8, spoofUncompressed: 128 },
  ]);
  await assert.rejects(checkBytes(bombZip), /524288-byte inflated size limit/);

  // Path traversal
  await assert.rejects(
    checkBytes(buildZip([{ name: '../evil/info.json', data: JSON.stringify(storedInfo) }])),
    /unsafe entry path/,
  );

  // Bundled DLC spoofing rejected
  for (const dlc of ['base', 'elevated-rails', 'quality', 'space-age']) {
    await assert.rejects(
      checkBytes(makeModZip({ ...storedInfo, name: dlc })),
      /reserved for bundled Factorio DLC/,
    );
  }

  // Invalid mod name and invalid semver
  await assert.rejects(
    checkBytes(makeModZip({ ...storedInfo, name: '.hidden' })),
    /invalid "name"/,
  );
  await assert.rejects(
    checkBytes(makeModZip({ ...storedInfo, version: '2.0' })),
    /valid X\.Y\.Z/,
  );
});

test('API: shared mod library upload, deduplication, conflict rejection, sorted listing, deletion, and audit log', async (t) => {
  const { view, api, auditFilePath } = await lab(t);

  const initial = await api('/api/mods');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data.mods, []);

  const modA1 = makeModZip({
    name: 'alpha-logistics',
    version: '1.2.0',
    title: 'Alpha Logistics',
    author: 'Alice',
    factorio_version: '2.1',
    dependencies: ['base >= 2.0'],
  }, { method: 8 });
  const modA10 = makeModZip({
    name: 'alpha-logistics',
    version: '1.10.0',
    title: 'Alpha Logistics',
    author: 'Alice',
    factorio_version: '2.1',
    dependencies: ['base >= 2.0'],
  }, { method: 8 });
  const modB = makeModZip({
    name: 'beta-turrets',
    version: '0.5.1',
    title: 'Beta Turrets',
    author: 'Bob',
    factorio_version: '2.0',
  }, { method: 0 });

  const up1 = await api('/api/mods', { method: 'POST', body: modA1 });
  assert.equal(up1.status, 201);
  assert.equal(up1.data.deduplicated, false);
  assert.equal(up1.data.mod.filename, 'alpha-logistics_1.2.0.zip');

  // Verify permissions (0700 dir, 0600 files)
  const libDir = join(view, '.manager', 'mods-library');
  assert.equal((await stat(libDir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(libDir, 'alpha-logistics_1.2.0.zip'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(libDir, 'alpha-logistics_1.2.0.meta.json'))).mode & 0o777, 0o600);

  // Deduplication on identical SHA-256
  const upDup = await api('/api/mods', { method: 'POST', body: modA1 });
  assert.equal(upDup.status, 200);
  assert.equal(upDup.data.deduplicated, true);
  assert.equal(upDup.data.mod.sha256, up1.data.mod.sha256);

  // Conflict (409) when same (name, version) has different bytes
  const modA1Modified = makeModZip({
    name: 'alpha-logistics',
    version: '1.2.0',
    title: 'Alpha Logistics Tampered',
    author: 'Eve',
    factorio_version: '2.1',
  }, { method: 8 });
  const upConflict = await api('/api/mods', { method: 'POST', body: modA1Modified });
  assert.equal(upConflict.status, 409);

  // Upload 1.10.0 and beta-turrets
  assert.equal((await api('/api/mods', { method: 'POST', body: modA10 })).status, 201);
  assert.equal((await api('/api/mods', { method: 'POST', body: modB })).status, 201);

  // Listing sorted by name asc, version desc (1.10.0 before 1.2.0)
  const listed = await api('/api/mods');
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.data.mods.map((m) => `${m.name}@${m.version}`),
    ['alpha-logistics@1.10.0', 'alpha-logistics@1.2.0', 'beta-turrets@0.5.1'],
  );

  // Delete and verify 404 on repeat
  const del = await api('/api/mods/alpha-logistics/1.2.0', { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(del.data.deleted.filename, 'alpha-logistics_1.2.0.zip');
  assert.equal((await api('/api/mods/alpha-logistics/1.2.0', { method: 'DELETE' })).status, 404);

  const auditLines = (await readFile(auditFilePath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(auditLines.some((e) => e.event === 'mods.upload' && e.status === 201));
  assert.ok(auditLines.some((e) => e.event === 'mods.delete' && e.status === 200));
});

test('API: per-server mod inspection, preview, deployment with safety backup, mod-settings.dat preservation, and explicit rollback', async (t) => {
  const { world, api, waitOperation } = await lab(t);

  // Seed initial live mods: old-mod_1.0.0.zip (enabled), remove-me_0.9.0.zip (enabled), and mod-list.json with DLC toggles
  const oldModZip = makeModZip({
    name: 'old-mod',
    version: '1.0.0',
    title: 'Old Mod',
    author: 'Dev',
    factorio_version: '2.0',
    dependencies: ['base >= 2.0'],
  });
  const removeMeZip = makeModZip({
    name: 'remove-me',
    version: '0.9.0',
    title: 'Remove Me',
    author: 'Dev',
    factorio_version: '1.1',
    dependencies: ['missing-dep >= 1.0'],
  });
  await writeFile(join(world, 'mods', 'old-mod_1.0.0.zip'), oldModZip);
  await writeFile(join(world, 'mods', 'remove-me_0.9.0.zip'), removeMeZip);
  await writeFile(join(world, 'mods', 'mod-list.json'), JSON.stringify({
    mods: [
      { name: 'base', enabled: true },
      { name: 'elevated-rails', enabled: false },
      { name: 'quality', enabled: true },
      { name: 'space-age', enabled: false },
      { name: 'old-mod', enabled: true },
      { name: 'remove-me', enabled: true },
    ],
  }, null, 2));

  // Upload new versions to library
  const oldModV2Zip = makeModZip({
    name: 'old-mod',
    version: '2.0.0',
    title: 'Old Mod',
    author: 'Dev',
    factorio_version: '2.1',
    dependencies: ['base >= 2.0'],
  }, { method: 8 });
  const newModZip = makeModZip({
    name: 'new-helper',
    version: '1.0.0',
    title: 'New Helper',
    author: 'Dev',
    factorio_version: '2.0',
    dependencies: ['base >= 2.0'],
  }, { method: 8 });
  assert.equal((await api('/api/mods', { method: 'POST', body: oldModV2Zip })).status, 201);
  assert.equal((await api('/api/mods', { method: 'POST', body: newModZip })).status, 201);

  // Inspect live mods
  const inspected = await api(`/api/servers/${id}/mods`);
  assert.equal(inspected.status, 200);
  assert.equal(inspected.data.modSettingsPresent, true);
  assert.equal(inspected.data.bundledMods.find((d) => d.name === 'quality').enabled, true);
  assert.equal(inspected.data.bundledMods.find((d) => d.name === 'space-age').enabled, false);
  assert.equal(inspected.data.customMods.length, 2);
  // Check compatibility & dependency warnings surfaced
  assert.ok(inspected.data.compatibilityWarnings.some((w) => w.modName === 'old-mod' && w.status === 'warning'));
  assert.ok(inspected.data.compatibilityWarnings.some((w) => w.modName === 'remove-me' && w.status === 'incompatible'));
  assert.ok(inspected.data.dependencyWarnings.some((w) => w.modName === 'remove-me' && w.type === 'missing'));

  // Preview mod changes: upgrade old-mod to 2.0.0, install new-helper 1.0.0, remove remove-me_0.9.0.zip, enable space-age, disable old-mod
  const plan = {
    enable: ['space-age'],
    disable: ['old-mod'],
    install: [
      { name: 'old-mod', version: '2.0.0' },
      { name: 'new-helper', version: '1.0.0' },
    ],
    remove: ['remove-me_0.9.0.zip'],
  };
  const preview = await api(`/api/servers/${id}/mods/preview`, { method: 'POST', body: plan });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.modSettingsPreserved, true);
  assert.deepEqual(preview.data.filesToAdd.map((f) => f.filename).sort(), ['new-helper_1.0.0.zip', 'old-mod_2.0.0.zip']);
  assert.deepEqual(preview.data.filesToRemove, ['old-mod_1.0.0.zip', 'remove-me_0.9.0.zip']);
  assert.ok(preview.data.warnings.some((w) => w.includes('2.0')));

  // Missing confirm: true rejected with 400
  const unconfirmed = await api(`/api/servers/${id}/operations/apply-mods`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, ...plan },
  });
  assert.equal(unconfirmed.status, 400);

  // Apply changes
  const applyRes = await api(`/api/servers/${id}/operations/apply-mods`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, confirm: true, ...plan },
  });
  assert.equal(applyRes.status, 202);
  const op = await waitOperation();
  assert.equal(op.status, 'succeeded');
  assert.equal(op.action, 'apply-mods');
  assert.ok(op.preChangeBackupId);
  assert.ok(op.rollbackRestoreIds.includes(op.id));

  // Verify live files on disk, SHA-256 match, and mod-settings.dat preserved
  const afterInspect = await api(`/api/servers/${id}/mods`);
  assert.equal(afterInspect.status, 200);
  assert.deepEqual(afterInspect.data.customMods.map((m) => m.filename).sort(), ['new-helper_1.0.0.zip', 'old-mod_2.0.0.zip']);
  assert.equal(afterInspect.data.bundledMods.find((d) => d.name === 'base').enabled, true);
  assert.equal(afterInspect.data.bundledMods.find((d) => d.name === 'space-age').enabled, true);
  assert.equal(afterInspect.data.customMods.find((m) => m.name === 'old-mod').enabled, false);
  assert.equal(afterInspect.data.customMods.find((m) => m.name === 'new-helper').enabled, true);

  const expectedHelperSha = createHash('sha256').update(newModZip).digest('hex');
  assert.equal(afterInspect.data.customMods.find((m) => m.name === 'new-helper').sha256, expectedHelperSha);
  assert.equal((await readFile(join(world, 'mods', 'mod-settings.dat'))).toString('utf8'), 'SETTINGS_BINARY_V1');

  // Verify pre-change backup is protected
  const backupsList = await api(`/api/servers/${id}/backups`);
  assert.equal(backupsList.status, 200);
  const preBackup = backupsList.data.backups.find((b) => b.id === op.preChangeBackupId);
  assert.equal(preBackup.protected, true);

  // Explicit rollback restores previous mods/
  const rbPreview = await api(`/api/servers/${id}/operations/${op.id}/rollback-preview`);
  assert.equal(rbPreview.status, 200);
  assert.deepEqual(rbPreview.data.currentState.map((s) => s.name), ['mods']);

  const rbExec = await api(`/api/servers/${id}/operations/rollback`, {
    method: 'POST',
    body: {
      token: rbPreview.data.token,
      previewToken: rbPreview.data.fingerprint,
      restoreOperationId: op.id,
      confirm: true,
    },
  });
  assert.equal(rbExec.status, 202);
  const rbOp = await waitOperation();
  assert.equal(rbOp.status, 'succeeded');

  const afterRollback = await api(`/api/servers/${id}/mods`);
  assert.equal(afterRollback.status, 200);
  assert.deepEqual(afterRollback.data.customMods.map((m) => m.filename).sort(), ['old-mod_1.0.0.zip', 'remove-me_0.9.0.zip']);
  assert.equal(afterRollback.data.bundledMods.find((d) => d.name === 'space-age').enabled, false);
  assert.equal((await readFile(join(world, 'mods', 'mod-settings.dat'))).toString('utf8'), 'SETTINGS_BINARY_V1');
});

test('API: refuses mod deployment when running, when ownership is unverified, or when preview is stale', async (t) => {
  const { world, docker, api } = await lab(t);

  const helperZip = makeModZip({
    name: 'helper-mod',
    version: '1.0.0',
    title: 'Helper Mod',
    author: 'Tester',
    factorio_version: '2.1',
  });
  assert.equal((await api('/api/mods', { method: 'POST', body: helperZip })).status, 201);
  await writeFile(join(world, 'mods', 'mod-list.json'), JSON.stringify({ mods: [{ name: 'base', enabled: true }] }));

  // 1. Stale preview check (modify mods/ between preview and apply)
  const plan = { install: [{ name: 'helper-mod', version: '1.0.0' }] };
  const preview = await api(`/api/servers/${id}/mods/preview`, { method: 'POST', body: plan });
  assert.equal(preview.status, 200);

  await writeFile(join(world, 'mods', 'extra.zip'), helperZip);
  const staleApply = await api(`/api/servers/${id}/operations/apply-mods`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, confirm: true, ...plan },
  });
  assert.equal(staleApply.status, 409);
  await rm(join(world, 'mods', 'extra.zip'));

  // 2. Running server refused for preview and apply (while GET /mods still works)
  docker.status = 'running';
  const whileRunningGet = await api(`/api/servers/${id}/mods`);
  assert.equal(whileRunningGet.status, 200);

  const whileRunningPreview = await api(`/api/servers/${id}/mods/preview`, { method: 'POST', body: plan });
  assert.equal(whileRunningPreview.status, 409);

  const whileRunningApply = await api(`/api/servers/${id}/operations/apply-mods`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, confirm: true, ...plan },
  });
  assert.equal(whileRunningApply.status, 409);

  // 3. Unverified ownership refused
  docker.status = 'exited';
  docker.ownershipValid = false;
  assert.equal((await api(`/api/servers/${id}/mods`)).status, 409);
  assert.equal((await api(`/api/servers/${id}/mods/preview`, { method: 'POST', body: plan })).status, 409);
});
