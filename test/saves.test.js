import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createApp } from '../src/server.js';
import { dataDirectoryFor } from '../src/safety.js';
import { openSaveMetadataDescriptor, readSaveInventory } from '../src/saves.js';

const id = 'a'.repeat(64);
const selfId = 'b'.repeat(12);
const managerId = 'b'.repeat(64);
const exec = promisify(execFile);

const listen = (server, ...args) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(...args, resolve);
});
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-save-inventory-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const view = join(directory, 'view');
  await mkdir(view, { mode: 0o700 });
  const world = join(view, 'world');
  await mkdir(join(world, 'saves'), { recursive: true });
  const savePath = join(world, 'saves', 'world.zip');
  await writeFile(savePath, 'save contents must not be read or changed');
  return { directory, view, world, savePath };
}

test('save inventory reports bounded metadata only and leaves save bytes unchanged', async (t) => {
  const { view, world, savePath } = await fixture(t);
  await writeFile(join(world, 'saves', 'notes.txt'), 'not a save');
  await writeFile(join(world, 'saves', 'UPPER.ZIP'), 'second save');
  const original = await readFile(savePath);
  const result = await readSaveInventory(view, 'world');
  assert.deepEqual(result.saves.map((item) => item.name), ['UPPER.ZIP', 'world.zip']);
  assert.equal(result.saves[1].size, original.length);
  assert.equal(result.scope, 'limited-folder-listing');
  assert.ok(Number.isFinite(Date.parse(result.saves[0].modifiedAt)));
  assert.deepEqual([result.currentSave, result.nextSave, result.selectionStatus], [null, null, 'unknown']);
  assert.deepEqual(await readFile(savePath), original);
});

test('blocks nested directories, non-zip symlinks and undecodable names rather than omitting saves', async (t) => {
  const { view, world } = await fixture(t);
  const saves = join(world, 'saves');
  await mkdir(join(saves, 'nested'));
  await writeFile(join(saves, 'nested', 'world.zip'), 'nested');
  await assert.rejects(readSaveInventory(view, 'world'), /nested directories/);
  await rm(join(saves, 'nested'), { recursive: true });
  await symlink('.', join(saves, 'alias'));
  await assert.rejects(readSaveInventory(view, 'world'), /symlink/);
  await rm(join(saves, 'alias'));
  const invalid = Buffer.concat([Buffer.from(`${saves}/`), Buffer.from([0xff]), Buffer.from('.zip')]);
  await writeFile(invalid, 'invalid');
  await assert.rejects(readSaveInventory(view, 'world'), /invalid entry/);
});

test('FIFO save entries are rejected without opening the FIFO', async (t) => {
  const { view, world } = await fixture(t);
  await exec('mkfifo', [join(world, 'saves', 'pipe.zip')]);
  await assert.rejects(readSaveInventory(view, 'world'), /not a regular file/);
});

test('special-device metadata is pinned with Linux O_PATH, not opened for reading', async () => {
  const directory = await open('/dev', 'r');
  let device;
  try {
    device = await openSaveMetadataDescriptor(directory, 'null');
    assert.equal((await device.stat()).isCharacterDevice(), true);
    const fdinfo = await readFile(`/proc/self/fdinfo/${device.fd}`, 'utf8');
    const flags = /^flags:\s+([0-7]+)$/m.exec(fdinfo);
    assert.ok(flags);
    assert.equal(Number.parseInt(flags[1], 8) & 0x200000, 0x200000);
    await assert.rejects(device.read(Buffer.alloc(1), 0, 1, 0), { code: 'EBADF' });
  } finally {
    await device?.close();
    await directory.close();
  }
});

test('device save entries are rejected without opening the device', async (t) => {
  const { view, world } = await fixture(t);
  try {
    await exec('mknod', [join(world, 'saves', 'device.zip'), 'c', '1', '3']);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 1) {
      t.skip('mknod or permission to create a device node is unavailable');
      return;
    }
    throw error;
  }
  await assert.rejects(readSaveInventory(view, 'world'), /not a regular file/);
});

test('symlinked save paths and save files fail closed without following external targets', async (t) => {
  const { view, world, directory } = await fixture(t);
  const outside = join(directory, 'outside');
  await mkdir(outside);
  const outsideSave = join(outside, 'private.zip');
  await writeFile(outsideSave, 'must remain untouched');
  await rm(join(world, 'saves'), { recursive: true });
  await symlink(outside, join(world, 'saves'));
  await assert.rejects(readSaveInventory(view, 'world'), /symlink|missing or inaccessible/i);
  await rm(join(world, 'saves'));
  await mkdir(join(world, 'saves'));
  await symlink(outsideSave, join(world, 'saves', 'escape.zip'));
  await assert.rejects(readSaveInventory(view, 'world'), /symlink|not a regular file/i);
  assert.equal(await readFile(outsideSave, 'utf8'), 'must remain untouched');
});

test('missing saves directories and oversized inventories are visible errors', async (t) => {
  const { view, world } = await fixture(t);
  await rm(join(world, 'saves'), { recursive: true });
  await assert.rejects(readSaveInventory(view, 'world'), /missing or inaccessible/i);
  await mkdir(join(world, 'saves'));
  for (let i = 0; i < 501; i++) await writeFile(join(world, 'saves', `entry-${i}.txt`), '');
  await assert.rejects(readSaveInventory(view, 'world'), /500-entry inventory limit/);
});

test('a save removed between directory enumeration and metadata open fails closed', async (t) => {
  const { view, savePath } = await fixture(t);
  const originalOpen = fsPromises.open;
  let removed = false;
  fsPromises.open = async (path, ...args) => {
    if (!removed && typeof path === 'string' && /^\/proc\/self\/fd\/\d+\/world\.zip$/.test(path)) {
      removed = true;
      await rm(savePath);
    }
    return originalOpen(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(readSaveInventory(view, 'world'), /missing or inaccessible/);
    assert.equal(removed, true);
  } finally {
    fsPromises.open = originalOpen;
    syncBuiltinESMExports();
  }
});

test('named volume mapping resolves only the verified immediate child without exposing source paths', () => {
  const mount = {
    type: 'volume', source: '/docker/volumes/world/_data', name: 'world',
    destination: '/factorio', readWrite: true,
  };
  const context = {
    view: '/managed-data',
    self: { Mounts: [{ Type: 'bind', Source: '/host-data', Destination: '/managed-data' }] },
    volumes: new Map([['world', {
      Name: 'world', Driver: 'local', Scope: 'local', Mountpoint: mount.source,
      Options: { type: 'none', o: 'bind', device: '/host-data/world' },
    }]]),
  };
  assert.deepEqual(dataDirectoryFor({ mounts: [mount] }, context), { view: '/managed-data', child: 'world' });
  context.volumes.get('world').Options.device = '/host-data/world/../other';
  assert.equal(dataDirectoryFor({ mounts: [mount] }, context), null);
});

test('save endpoint requires adopted verified data and reinspection catches a changed mount', async (t) => {
  const { directory, view, world, savePath } = await fixture(t);
  const socketPath = join(directory, 'docker.sock');
  const bindMount = { Type: 'bind', Source: '/host-data/world', Destination: '/factorio', RW: true };
  const volumeMount = {
    Type: 'volume', Source: '/docker/volumes/world/_data', Name: 'world',
    Destination: '/factorio', RW: true,
  };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };
  let changeMount = false;
  let namedMapping = false;
  let mountChecks = 0;
  let externalFileChange = false;
  let configChange = null;
  const defaultEnv = [
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'SAVES=/factorio/saves', 'CONFIG=/factorio/config', 'MODS=/factorio/mods',
    'SCENARIOS=/factorio/scenarios', 'SCRIPTOUTPUT=/factorio/script-output', 'TOKEN=hidden',
  ];
  let env = [...defaultEnv];
  let entrypoint = ['/docker-entrypoint.sh'];
  let cmd = null;
  let inspections = 0;
  let namedApp;
  const serverMount = () => namedMapping ? volumeMount : bindMount;
  const docker = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/info') {
      response.end(JSON.stringify({ OSType: 'linux', SecurityOptions: [] }));
    } else if (request.url === '/containers/json?all=1') {
      response.end(JSON.stringify([
        { Id: id, Image: 'factoriotools/factorio:stable', Ports: [], Mounts: [serverMount()] },
        { Id: managerId, Image: 'manager', Mounts: [managerMount] },
      ]));
    } else if (request.url === '/volumes/world') {
      response.end(JSON.stringify({
        Name: 'world', Driver: 'local', Scope: 'local', Mountpoint: volumeMount.Source,
        Options: { type: 'none', o: 'bind', device: '/host-data/world' },
      }));
    } else if (request.url === `/containers/${id}/json`) {
      if ((externalFileChange || configChange) && ++inspections >= 3 && externalFileChange) {
        writeFileSync(savePath, 'changed externally during inventory');
        externalFileChange = false;
      }
      if (configChange && inspections >= 3) {
        configChange();
        configChange = null;
      }
      response.end(JSON.stringify({
        Id: id, Name: '/world', Image: 'image-id',
        State: { Status: 'exited', Running: false, ExitCode: 0, StartedAt: 'start', FinishedAt: 'finish' },
        Config: { Image: 'factoriotools/factorio:stable', Env: env, Entrypoint: entrypoint, Cmd: cmd },
        HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null },
        Mounts: [serverMount()],
      }));
    } else if (request.url === `/${'containers'}/${selfId}/json`) {
      response.end(JSON.stringify({ Id: managerId, Config: { Hostname: selfId }, Mounts: [managerMount] }));
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await listen(docker, socketPath);
  const app = createApp({
    dockerSocketPath: socketPath,
    stateFilePath: join(directory, 'registrations.json'),
    dataView: view,
    selfId,
    readMountInfo: async () => {
      mountChecks++;
      const type = changeMount && mountChecks >= 2 ? 'overlay' : 'ext4';
      return `1 0 0:1 / ${view} rw - ${type} /dev/test rw\n`;
    },
  });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => { if (namedApp) await close(namedApp); await close(app); await close(docker); });
  const base = `http://127.0.0.1:${app.address().port}`;
  assert.equal((await fetch(`${base}/api/servers/${id}/saves`)).status, 404);
  assert.equal((await fetch(`${base}/api/servers/${id}/adopt`, { method: 'POST' })).status, 201);

  const response = await fetch(`${base}/api/servers/${id}/saves`);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.doesNotMatch(body, /host-data|TOKEN|hidden|save contents/);
  assert.equal(JSON.parse(body).saves[0].name, 'world.zip');
  assert.equal(JSON.parse(body).scope, 'limited-folder-listing');
  assert.equal((await readFile(savePath, 'utf8')), 'save contents must not be read or changed');

  namedMapping = true;
  namedApp = createApp({
    dockerSocketPath: socketPath,
    stateFilePath: join(directory, 'named-registrations.json'),
    dataView: view,
    selfId,
    readMountInfo: async () => `1 0 0:1 / ${view} rw - ext4 /dev/test rw\n`,
  });
  await listen(namedApp, 0, '127.0.0.1');
  const volumeBase = `http://127.0.0.1:${namedApp.address().port}`;
  assert.equal((await fetch(`${volumeBase}/api/servers/${id}/adopt`, { method: 'POST' })).status, 201);
  const volumeInventory = await fetch(`${volumeBase}/api/servers/${id}/saves`);
  assert.equal(volumeInventory.status, 200);
  assert.equal((await volumeInventory.json()).saves[0].name, 'world.zip');
  namedMapping = false;

  for (const invalid of [
    defaultEnv.filter((entry) => !entry.startsWith('SAVES=')),
    defaultEnv.map((entry) => entry === 'SAVES=/factorio/saves' ? 'SAVES=/elsewhere' : entry),
    defaultEnv.map((entry) => entry === 'SAVES=/factorio/saves' ? 'SAVES=' : entry),
    defaultEnv.map((entry) => entry === 'SAVES=/factorio/saves' ? 'SAVES=/factorio/saves/../other' : entry),
    [...defaultEnv, 'SAVES=/factorio/saves'],
    [...defaultEnv, 'SAVE_NAME=/elsewhere/secret.zip'],
    [...defaultEnv, 'SAVE_NAME=../secret.zip'],
    [...defaultEnv, 'SAVE_NAME=one.zip', 'SAVE_NAME=two.zip'],
    [...defaultEnv, 'bad-env'],
    [...defaultEnv, 'BASH_ENV=/factorio/injected'],
    [...defaultEnv, 'LD_PRELOAD=/factorio/injected'],
    [...defaultEnv, 'UPDATE_MODS_ON_START=true'],
    [...defaultEnv, 'LOAD_LATEST_SAVE=invalid'],
    [...defaultEnv, 'GENERATE_NEW_SAVE=invalid'],
    defaultEnv.filter((entry) => !entry.startsWith('CONFIG=')),
    defaultEnv.map((entry) => entry === 'MODS=/factorio/mods' ? 'MODS=/elsewhere' : entry),
    defaultEnv.map((entry) => entry.startsWith('PATH=') ? 'PATH=/factorio/bin:/bin' : entry),
    null,
  ]) {
    env = invalid;
    const refused = await fetch(`${base}/api/servers/${id}/saves`);
    assert.equal(refused.status, 409);
    const message = await refused.text();
    assert.doesNotMatch(message, /elsewhere|secret\.zip|host-data|TOKEN|hidden/);
  }
  env = [...defaultEnv, 'SAVE_NAME=world.zip'];
  entrypoint = ['/custom-entrypoint'];
  cmd = ['custom-command'];
  const custom = await fetch(`${base}/api/servers/${id}/saves`);
  assert.equal(custom.status, 409);
  entrypoint = ['/docker-entrypoint.sh'];
  assert.equal((await fetch(`${base}/api/servers/${id}/saves`)).status, 409);
  cmd = null;
  entrypoint = null;
  assert.equal((await fetch(`${base}/api/servers/${id}/saves`)).status, 409);
  entrypoint = ['/docker-entrypoint.sh'];
  env = [...defaultEnv];

  for (const change of [
    () => { env = defaultEnv.map((entry) => entry === 'SAVES=/factorio/saves' ? 'SAVES=/different' : entry); },
    () => { env = [...defaultEnv, 'SAVE_NAME=other.zip']; },
    () => { env = [...defaultEnv, 'BASH_ENV=/factorio/injected']; },
    () => { entrypoint = ['/changed-entrypoint']; },
    () => { cmd = ['changed-command']; },
  ]) {
    configChange = change;
    inspections = 0;
    const configRaced = await fetch(`${base}/api/servers/${id}/saves`);
    assert.equal(configRaced.status, 409);
    assert.match((await configRaced.json()).error, /configuration changed/i);
    env = [...defaultEnv];
    entrypoint = ['/docker-entrypoint.sh'];
    cmd = null;
  }

  externalFileChange = true;
  inspections = 0;
  const raced = await fetch(`${base}/api/servers/${id}/saves`);
  assert.equal(raced.status, 409);
  assert.match((await raced.json()).error, /changed during inventory/i);
  assert.equal(await readFile(savePath, 'utf8'), 'changed externally during inventory');
  await writeFile(savePath, 'save contents must not be read or changed');

  changeMount = true;
  mountChecks = 0;
  const changed = await fetch(`${base}/api/servers/${id}/saves`);
  assert.equal(changed.status, 409);
  assert.match((await changed.json()).error, /ownership|mount|changed/i);
  assert.equal((await readFile(savePath, 'utf8')), 'save contents must not be read or changed');
});

function buildTestZip(entries = [['level.dat', 'save-data']]) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [nameText, contentText] of entries) {
    const name = Buffer.from(nameText);
    const data = Buffer.from(contentText);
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

async function waitForOp(base, serverId, operationId) {
  for (let i = 0; i < 400; i++) {
    const res = await (await fetch(`${base}/api/servers/${serverId}/operation`)).json();
    if (res.operation && res.operation.id === operationId && res.operation.status !== 'running') {
      return res.operation;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for operation');
}

test('live save download, backup save download, and staging an existing live save work safely', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-save-download-stage-'));
  const view = join(directory, 'view');
  await mkdir(view, { mode: 0o700 });
  const world = join(view, 'world');
  await mkdir(join(world, 'saves'), { recursive: true });
  await mkdir(join(world, 'config'), { recursive: true });
  await mkdir(join(world, 'mods'), { recursive: true });

  const activeBytes = buildTestZip([['world/level.dat', 'active-world-v1']]);
  const autosaveBytes = buildTestZip([['world/level.dat', 'autosave2-world-v2']]);
  await writeFile(join(world, 'saves', 'world.zip'), activeBytes);
  await writeFile(join(world, 'saves', '_autosave2.zip'), autosaveBytes);
  await writeFile(join(world, 'config', 'server-settings.json'), '{"name":"Test"}\n');
  await writeFile(join(world, 'mods', 'mod-list.json'), '{"mods":[{"name":"base","enabled":true}]}\n');

  const outsideSecret = join(directory, 'outside.zip');
  await writeFile(outsideSecret, 'secret-outside-bytes');
  await symlink(outsideSecret, join(world, 'saves', 'symlinked.zip'));

  const socketPath = join(directory, 'docker.sock');
  const bindMount = { Type: 'bind', Source: '/host-data/world', Destination: '/factorio', RW: true };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };
  const defaultEnv = [
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'SAVES=/factorio/saves',
    'CONFIG=/factorio/config',
    'MODS=/factorio/mods',
    'SCENARIOS=/factorio/scenarios',
    'SCRIPTOUTPUT=/factorio/script-output',
    'LOAD_LATEST_SAVE=false',
    'SAVE_NAME=world',
  ];

  const docker = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/info') {
      response.end(JSON.stringify({ OSType: 'linux', SecurityOptions: [] }));
    } else if (request.url === '/containers/json?all=1') {
      response.end(JSON.stringify([
        { Id: id, Image: 'factoriotools/factorio:2.1.24', Ports: [], Mounts: [bindMount] },
        { Id: managerId, Image: 'manager', Mounts: [managerMount] },
      ]));
    } else if (request.url === `/containers/${id}/json`) {
      response.end(JSON.stringify({
        Id: id,
        Name: '/world',
        Image: 'sha256:' + '2'.repeat(64),
        State: { Status: 'exited', Running: false, ExitCode: 0, StartedAt: 's1', FinishedAt: 'f1' },
        Config: {
          Image: 'factoriotools/factorio:2.1.24',
          Env: defaultEnv,
          Entrypoint: ['/docker-entrypoint.sh'],
          Cmd: null,
        },
        HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null },
        Mounts: [bindMount],
      }));
    } else if (request.url === `/containers/${selfId}/json`) {
      response.end(JSON.stringify({ Id: managerId, Config: { Hostname: selfId }, Mounts: [managerMount] }));
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await listen(docker, socketPath);

  const app = createApp({
    dockerSocketPath: socketPath,
    stateFilePath: join(directory, 'registrations.json'),
    dataView: view,
    selfId,
    readMountInfo: async () => `1 0 0:1 / ${view} rw - ext4 /dev/test rw\n`,
  });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await close(docker);
    await rm(directory, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${app.address().port}`;
  assert.equal((await fetch(`${base}/api/servers/${id}/adopt`, { method: 'POST' })).status, 201);

  // 1. Live save download works and sets safe headers
  const dlRes = await fetch(`${base}/api/servers/${id}/saves/world.zip/download`);
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get('content-type'), 'application/zip');
  assert.equal(dlRes.headers.get('content-disposition'), 'attachment; filename="world.zip"');
  assert.equal(dlRes.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), activeBytes);

  // Path traversal and symlinks rejected
  assert.equal((await fetch(`${base}/api/servers/${id}/saves/..%2Foutside.zip/download`)).status, 400);
  assert.equal((await fetch(`${base}/api/servers/${id}/saves/../../etc/passwd/download`)).status, 404);
  assert.equal((await fetch(`${base}/api/servers/${id}/saves/symlinked.zip/download`)).status, 409);
  assert.equal((await fetch(`${base}/api/servers/${id}/saves/missing.zip/download`)).status, 404);
  assert.equal((await fetch(`${base}/api/servers/${id}/saves/symlinked.zip/stage`, { method: 'POST' })).status, 409);

  // Remove the symlink before testing offline backup and activation (which fail closed on symlinks in saves/)
  await rm(join(world, 'saves', 'symlinked.zip'));

  // 2. Backup save download works
  const serversList = await (await fetch(`${base}/api/servers`)).json();
  const backupToken = serversList.servers[0].lifecycle.backup.token;
  const backupReq = await fetch(`${base}/api/servers/${id}/operations/backup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: backupToken }),
  });
  assert.equal(backupReq.status, 202);
  const backupReqJson = await backupReq.json();
  const backupOp = await waitForOp(base, id, backupReqJson.operation.id);
  assert.equal(backupOp.status, 'succeeded');

  const backupDl = await fetch(`${base}/api/servers/${id}/backups/${backupOp.backupId}/saves/_autosave2.zip/download`);
  assert.equal(backupDl.status, 200);
  assert.equal(backupDl.headers.get('content-type'), 'application/zip');
  assert.equal(backupDl.headers.get('content-disposition'), 'attachment; filename="_autosave2.zip"');
  assert.deepEqual(Buffer.from(await backupDl.arrayBuffer()), autosaveBytes);
  assert.equal((await fetch(`${base}/api/servers/${id}/backups/${backupOp.backupId}/saves/missing.zip/download`)).status, 404);

  // 3. Stage existing live autosave and activate it via Feature 8
  const stageRes = await fetch(`${base}/api/servers/${id}/saves/_autosave2.zip/stage`, { method: 'POST' });
  assert.equal(stageRes.status, 201);
  const { upload } = await stageRes.json();
  assert.equal(upload.name, '_autosave2.zip');
  assert.equal(upload.sha256, createHash('sha256').update(autosaveBytes).digest('hex'));

  const previewRes = await fetch(`${base}/api/servers/${id}/uploads/${upload.id}/selection-preview`);
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json();
  assert.equal(preview.target, 'world.zip');

  const selectRes = await fetch(`${base}/api/servers/${id}/operations/select`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: preview.token,
      previewToken: preview.fingerprint,
      uploadId: upload.id,
      confirm: true,
    }),
  });
  assert.equal(selectRes.status, 202);
  const selectResJson = await selectRes.json();
  const selectOp = await waitForOp(base, id, selectResJson.operation.id);
  assert.equal(selectOp.status, 'succeeded', selectOp.message);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), autosaveBytes);
});

test('allows activating an initial uploaded save on a fresh fixed-name server without existing saves or mod-list', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-initial-save-'));
  const view = join(directory, 'view');
  await mkdir(view, { mode: 0o700 });
  const world = join(view, 'world');
  await mkdir(join(world, 'saves'), { recursive: true });
  await mkdir(join(world, 'config'), { recursive: true });
  await mkdir(join(world, 'mods'), { recursive: true });
  await writeFile(join(world, 'config', 'server-settings.json'), '{"name":"Fresh"}\n');

  const uploadedBytes = buildTestZip([['world/level.dat', 'initial-world-upload']]);
  const socketPath = join(directory, 'docker.sock');
  const bindMount = { Type: 'bind', Source: '/host-data/world', Destination: '/factorio', RW: true };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };

  const docker = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/info') {
      response.end(JSON.stringify({ OSType: 'linux', SecurityOptions: [] }));
    } else if (request.url === '/containers/json?all=1') {
      response.end(JSON.stringify([
        { Id: id, Image: 'factoriotools/factorio:2.1.24', Ports: [], Mounts: [bindMount] },
        { Id: managerId, Image: 'manager', Mounts: [managerMount] },
      ]));
    } else if (request.url === `/containers/${id}/json`) {
      response.end(JSON.stringify({
        Id: id,
        Name: '/world',
        Image: 'sha256:' + '2'.repeat(64),
        State: { Status: 'created', Running: false, ExitCode: null, StartedAt: '', FinishedAt: '' },
        Config: {
          Image: 'factoriotools/factorio:2.1.24',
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
          Entrypoint: ['/docker-entrypoint.sh'],
          Cmd: null,
        },
        HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null },
        Mounts: [bindMount],
      }));
    } else if (request.url === `/containers/${selfId}/json`) {
      response.end(JSON.stringify({ Id: managerId, Config: { Hostname: selfId }, Mounts: [managerMount] }));
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await listen(docker, socketPath);

  const app = createApp({
    dockerSocketPath: socketPath,
    stateFilePath: join(directory, 'registrations.json'),
    dataView: view,
    selfId,
    readMountInfo: async () => `1 0 0:1 / ${view} rw - ext4 /dev/test rw\n`,
  });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await close(docker);
    await rm(directory, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${app.address().port}`;
  assert.equal((await fetch(`${base}/api/servers/${id}/adopt`, { method: 'POST' })).status, 201);

  const uploadRes = await fetch(`${base}/api/servers/${id}/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Save-Name': 'starter.zip' },
    body: uploadedBytes,
  });
  assert.equal(uploadRes.status, 201);
  const { upload } = await uploadRes.json();

  const previewRes = await fetch(`${base}/api/servers/${id}/uploads/${upload.id}/selection-preview`);
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json();
  assert.equal(preview.target, 'world.zip');
  assert.equal(preview.currentSha256, null);
  assert.ok(preview.warnings.some((w) => /without overwriting anything/.test(w)));

  const selectRes = await fetch(`${base}/api/servers/${id}/operations/select`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: preview.token,
      previewToken: preview.fingerprint,
      uploadId: upload.id,
      confirm: true,
    }),
  });
  assert.equal(selectRes.status, 202);
  const selectOp = await waitForOp(base, id, (await selectRes.json()).operation.id);
  assert.equal(selectOp.status, 'succeeded', selectOp.message);
  assert.ok(selectOp.warnings.some((w) => /No save archive existed in saves\//.test(w)));
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), uploadedBytes);
});
