import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, statfs as readStatfs, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { validateWorldGenRequest } from '../src/worldgen.js';

const id = 'a'.repeat(64);
const selfId = 'b'.repeat(12);
const managerId = 'b'.repeat(64);
const genContainerId = 'd'.repeat(64);

const listen = (server, ...args) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(...args, resolve);
});
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function zipBytes(entries = ['generated-save-content']) {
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

async function seedWorld(view) {
  const world = join(view, 'world');
  await mkdir(join(world, 'saves'), { recursive: true });
  await mkdir(join(world, 'config'), { recursive: true });
  await mkdir(join(world, 'mods'), { recursive: true });
  await writeFile(join(world, 'saves', 'world.zip'), zipBytes(['original-live-world']));
  await writeFile(join(world, 'config', 'server-settings.json'), '{"name":"Live Server","game_password":"secret"}\n');
  await writeFile(join(world, 'mods', 'mod-list.json'), '{"mods":[{"name":"base","enabled":true},{"name":"helper-mod","enabled":true}]}\n');
  await writeFile(join(world, 'mods', 'helper-mod_1.0.0.zip'), 'mod-archive-bytes');
  return world;
}

async function lab(t, appOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-worldgen-'));
  const view = join(directory, 'view');
  await mkdir(view, { mode: 0o700 });
  await mkdir(join(view, 'world'));
  const socketPath = join(directory, 'docker.sock');
  const mount = { Type: 'bind', Source: '/host-data/world', Destination: '/factorio', RW: true };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };

  const docker = {
    status: 'exited',
    exitCode: 0,
    startedAt: 'start-0',
    restart: 'no',
    imageId: 'sha256:' + '1'.repeat(64),
    extraEnv: ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'],
    createdSpecs: [],
    createdIds: [],
    removedIds: [],
    activeGenContainer: null,
    createStatus: 201,
    startStatus: 204,
    waitStatusCode: 0,
    waitHang: false,
    genLogs: 'Simulated Factorio error: invalid map-gen-settings\n',
    generatedBytes: zipBytes(['freshly-generated-world']),
    skipWriteArchive: false,
    onStartGen: null,
  };

  const daemon = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const { url, method } = request;

    if (method === 'POST' && url === '/containers/create') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const spec = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      docker.createdSpecs.push(spec);
      if (docker.createStatus !== 201) {
        response.writeHead(docker.createStatus);
        return response.end(JSON.stringify({ message: 'create failed' }));
      }
      const cid = genContainerId;
      docker.createdIds.push(cid);
      const bindSource = spec.HostConfig.Binds[0].split(':')[0];
      docker.activeGenContainer = {
        Id: cid,
        Image: 'factoriotools/factorio:2.1.24',
        Labels: spec.Labels,
        Ports: [],
        Mounts: [{ Type: 'bind', Source: bindSource, Destination: '/factorio', RW: true }],
      };
      response.writeHead(201);
      return response.end(JSON.stringify({ Id: cid }));
    }

    if (method === 'POST' && url === `/containers/${genContainerId}/start`) {
      if (docker.startStatus !== 204) {
        response.writeHead(docker.startStatus);
        return response.end(JSON.stringify({ message: 'start failed' }));
      }
      const spec = docker.createdSpecs.at(-1);
      const hostBind = spec.HostConfig.Binds[0].split(':')[0];
      const stagingFactorio = join(view, hostBind.slice('/host-data/'.length));
      if (docker.onStartGen) await docker.onStartGen({ spec, stagingFactorio });
      if (docker.waitStatusCode === 0 && !docker.waitHang && !docker.skipWriteArchive) {
        await writeFile(join(stagingFactorio, 'saves', 'generated.zip'), docker.generatedBytes);
      }
      response.writeHead(204);
      return response.end();
    }

    if (method === 'POST' && url === `/containers/${genContainerId}/wait`) {
      if (docker.waitHang) return; // Hang until client timeout
      response.writeHead(200);
      return response.end(JSON.stringify({ StatusCode: docker.waitStatusCode }));
    }

    if (method === 'GET' && url.startsWith(`/containers/${genContainerId}/logs`)) {
      const payload = Buffer.from(docker.genLogs, 'utf8');
      const frame = Buffer.alloc(8 + payload.length);
      frame[0] = 2;
      frame.writeUInt32BE(payload.length, 4);
      payload.copy(frame, 8);
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return response.end(frame);
    }

    if (method === 'DELETE' && url.startsWith(`/containers/${genContainerId}`)) {
      docker.removedIds.push(genContainerId);
      docker.activeGenContainer = null;
      response.writeHead(204);
      return response.end();
    }

    if (url === '/info') return response.end(JSON.stringify({ OSType: 'linux', SecurityOptions: [] }));
    if (url === '/containers/json?all=1') {
      const list = [
        { Id: id, Image: 'factoriotools/factorio:2.1.24', Ports: [], Mounts: [mount] },
        { Id: managerId, Image: 'manager', Mounts: [managerMount] },
      ];
      if (docker.activeGenContainer) list.push(docker.activeGenContainer);
      return response.end(JSON.stringify(list));
    }
    if (url === `/containers/${id}/json`) {
      return response.end(JSON.stringify({
        Id: id, Image: docker.imageId, Name: '/world',
        State: { Status: docker.status, Running: docker.status === 'running', ExitCode: docker.exitCode, StartedAt: docker.startedAt, FinishedAt: 'f' },
        Config: {
          Image: 'factoriotools/factorio:2.1.24',
          Entrypoint: ['/docker-entrypoint.sh'],
          Cmd: null,
          Env: [
            'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            'SAVES=/factorio/saves', 'CONFIG=/factorio/config', 'MODS=/factorio/mods',
            'SCENARIOS=/factorio/scenarios', 'SCRIPTOUTPUT=/factorio/script-output',
            ...docker.extraEnv,
          ],
        },
        HostConfig: { RestartPolicy: { Name: docker.restart }, NetworkMode: 'bridge', PortBindings: null },
        Mounts: [mount],
      }));
    }
    if (url === `/containers/${selfId}/json`) {
      return response.end(JSON.stringify({ Id: managerId, Config: { Hostname: selfId }, Mounts: [managerMount] }));
    }
    response.writeHead(404);
    response.end();
  });

  await listen(daemon, socketPath);
  const options = {
    dockerSocketPath: socketPath,
    stateFilePath: join(directory, 'state.json'),
    dataView: view,
    selfId,
    readMountInfo: async () => `1 0 0:1 / ${view} rw - ext4 /dev/test rw\n`,
    settleMs: 0,
    stopTimeoutSeconds: 1,
    requestMarginMs: 1000,
    ...appOptions,
  };
  const apps = [];
  const launch = async (extra = {}) => {
    const app = createApp({ ...options, ...extra });
    await listen(app, 0, '127.0.0.1');
    apps.push(app);
    const base = `http://127.0.0.1:${app.address().port}`;
    return {
      base,
      server: async () => (await (await fetch(`${base}/api/servers`)).json()).servers[0],
      post: (action, body) => fetch(`${base}/api/servers/${id}/operations/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }),
      async finished() {
        for (let i = 0; i < 400; i++) {
          const { operation } = await (await fetch(`${base}/api/servers/${id}/operation`)).json();
          if (operation && operation.status !== 'running') return operation;
          await sleep(25);
        }
        throw new Error('operation did not finish');
      },
    };
  };

  t.after(async () => {
    for (const app of apps) await close(app);
    await close(daemon);
    await sleep(100);
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const manager = await launch();
  assert.equal((await fetch(`${manager.base}/api/servers/${id}/adopt`, { method: 'POST' })).status, 201);
  return { docker, directory, view, manager, launch };
}

const skip = { skip: process.getuid() === 0 };

test('validateWorldGenRequest enforces strict bounds and rejects unsafe inputs', () => {
  const valid = validateWorldGenRequest({
    token: 'a'.repeat(64),
    name: 'my-world_1.zip',
    preset: 'rail-world',
    seed: 12345,
    mapGenSettings: { seed: 12345, water: 1.5 },
    mapSettings: { pollution: { enabled: false } },
  });
  assert.equal(valid.name, 'my-world_1.zip');
  assert.equal(valid.preset, 'rail-world');
  assert.equal(valid.seed, 12345);
  assert.ok(valid.mapGenSettingsJson.includes('"water"'));
  assert.ok(valid.mapSettingsJson.includes('"pollution"'));

  for (const bad of [
    null,
    [],
    { name: '../escape.zip' },
    { name: 'no-extension' },
    { name: 'ok.zip', unknownField: true },
    { name: 'ok.zip', preset: '--inject' },
    { name: 'ok.zip', preset: 'bad/preset' },
    { name: 'ok.zip', seed: -1 },
    { name: 'ok.zip', seed: 4294967296 },
    { name: 'ok.zip', seed: 1.5 },
    { name: 'ok.zip', seed: '12345' },
    { name: 'ok.zip', mapGenSettings: [] },
    { name: 'ok.zip', mapSettings: 'not-an-object' },
    { name: 'ok.zip', mapGenSettings: { huge: 'x'.repeat(300 * 1024) } },
  ]) {
    assert.throws(() => validateWorldGenRequest(bad));
  }
});

test('generates a world in isolated staging, leaves live data untouched, and activates via feature 8', skip, async (t) => {
  const { docker, view, manager } = await lab(t);
  const world = await seedWorld(view);
  const liveSaveBefore = await readFile(join(world, 'saves', 'world.zip'));
  const liveSettingsBefore = await readFile(join(world, 'config', 'server-settings.json'));

  let stagedConfigIni = null;
  let stagedMapGen = null;
  let stagedMapSettings = null;
  let stagedModFiles = null;
  let serversDuringGen = null;

  docker.onStartGen = async ({ stagingFactorio }) => {
    stagedConfigIni = await readFile(join(stagingFactorio, 'config', 'config.ini'), 'utf8');
    stagedMapGen = JSON.parse(await readFile(join(stagingFactorio, 'config', 'map-gen-settings.json'), 'utf8'));
    stagedMapSettings = JSON.parse(await readFile(join(stagingFactorio, 'config', 'map-settings.json'), 'utf8'));
    stagedModFiles = (await readdir(join(stagingFactorio, 'mods'))).sort();
    // Verify the disposable worldgen container is excluded from discovery and does not break ownership.
    const inv = await (await fetch(`${manager.base}/api/servers`)).json();
    serversDuringGen = inv.servers;
  };

  const server = await manager.server();
  assert.equal(server.lifecycle.generate.available, true);
  const response = await manager.post('generate', {
    token: server.lifecycle.generate.token,
    name: 'created-world.zip',
    preset: 'rail-world',
    seed: 424242,
    mapGenSettings: { terrain_segmentation: 1 },
    mapSettings: { pollution: { enabled: false } },
  });
  assert.equal(response.status, 202);
  const op = await manager.finished();
  assert.equal(op.status, 'succeeded', op.message);
  assert.ok(op.generatedUpload);
  assert.equal(op.generatedUpload.name, 'created-world.zip');
  assert.equal(op.generatedUpload.sha256, digest(docker.generatedBytes));

  // Verify container isolation & security properties.
  assert.equal(docker.createdSpecs.length, 1);
  const spec = docker.createdSpecs[0];
  assert.equal(spec.Image, docker.imageId);
  assert.equal(spec.User, `${process.geteuid()}:${process.getegid()}`);
  assert.equal(spec.HostConfig.NetworkMode, 'none');
  assert.equal(spec.HostConfig.Privileged, false);
  assert.deepEqual(spec.HostConfig.CapDrop, ['ALL']);
  assert.deepEqual(spec.HostConfig.SecurityOpt, ['no-new-privileges:true']);
  assert.equal(spec.HostConfig.ReadonlyRootfs, true);
  assert.equal(spec.HostConfig.RestartPolicy.Name, 'no');
  assert.ok(spec.HostConfig.Binds[0].startsWith(`/host-data/.manager/worldgen/${id}/${op.id}/factorio:/factorio:rw`));
  assert.ok(spec.Cmd.includes('--preset') && spec.Cmd.includes('rail-world'));
  assert.ok(spec.Cmd.includes('--map-gen-seed') && spec.Cmd.includes('424242'));
  assert.ok(spec.Cmd.includes('--map-gen-settings') && spec.Cmd.includes('/factorio/config/map-gen-settings.json'));
  assert.ok(spec.Cmd.includes('--map-settings') && spec.Cmd.includes('/factorio/config/map-settings.json'));

  // Verify staging had config.ini, map settings, and copied mods, and never live secrets.
  assert.match(stagedConfigIni, /write-data=\/factorio/);
  assert.deepEqual(stagedMapGen, { terrain_segmentation: 1 });
  assert.deepEqual(stagedMapSettings, { pollution: { enabled: false } });
  assert.deepEqual(stagedModFiles, ['helper-mod_1.0.0.zip', 'mod-list.json']);

  // Verify disposable container was invisible to discovery and did not break ownership.
  assert.equal(serversDuringGen.length, 1);
  assert.equal(serversDuringGen[0].ownership.status, 'verified');

  // Verify cleanup of disposable container and staging directory.
  assert.deepEqual(docker.removedIds, [genContainerId]);
  assert.deepEqual(await readdir(join(view, '.manager', 'worldgen', id)), []);

  // Verify live data is completely untouched after generation.
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), liveSaveBefore);
  assert.deepEqual(await readFile(join(world, 'config', 'server-settings.json')), liveSettingsBefore);

  // Separate confirmed activation through feature 8.
  const listed = await (await fetch(`${manager.base}/api/servers/${id}/uploads`)).json();
  assert.ok(listed.uploads.some((u) => u.id === op.generatedUpload.id && u.name === 'created-world.zip'));

  const previewRes = await fetch(`${manager.base}/api/servers/${id}/uploads/${op.generatedUpload.id}/selection-preview`);
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json();
  assert.equal(preview.target, 'world.zip');
  assert.equal(preview.uploadSha256, digest(docker.generatedBytes));

  const selectRes = await manager.post('select', {
    token: preview.token,
    previewToken: preview.fingerprint,
    uploadId: op.generatedUpload.id,
    confirm: true,
  });
  assert.equal(selectRes.status, 202);
  const selected = await manager.finished();
  assert.equal(selected.status, 'succeeded', selected.message);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), docker.generatedBytes);

  // Explicit rollback restores original live world.
  const rbPreview = await (await fetch(`${manager.base}/api/servers/${id}/operations/${selected.id}/rollback-preview`)).json();
  assert.equal((await manager.post('rollback', {
    token: rbPreview.token, previewToken: rbPreview.fingerprint, restoreOperationId: selected.id, confirm: true,
  })).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), liveSaveBefore);
});

test('non-zero exit, invalid archive, create failure and timeout all clean up and leave live data untouched', skip, async (t) => {
  const { docker, view, manager } = await lab(t, {
    worldGenLimitOverrides: {
      timeoutSeconds: 0.25,
      memoryBytes: 512 * 1024 * 1024,
      nanoCpus: 1_000_000_000,
      pidsLimit: 128,
      maxModBytes: 16 * 1024 * 1024,
      reserveBytes: 1024,
    },
  });
  const world = await seedWorld(view);
  const liveSaveBefore = await readFile(join(world, 'saves', 'world.zip'));

  const runAndExpectFailure = async (expectedPattern) => {
    const server = await manager.server();
    const res = await manager.post('generate', { token: server.lifecycle.generate.token, name: 'fail-test.zip' });
    assert.equal(res.status, 202);
    const op = await manager.finished();
    assert.equal(op.status, 'failed');
    assert.equal(op.needsAcknowledgement, true);
    assert.match(op.message, expectedPattern);
    assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), liveSaveBefore);
    assert.deepEqual(await readdir(join(view, '.manager', 'worldgen', id)), []);
    assert.equal((await manager.post('acknowledge', { operationId: op.id })).status, 200);
  };

  // 1. Non-zero exit from Factorio
  docker.waitStatusCode = 1;
  await runAndExpectFailure(/exited with code 1.*invalid map-gen-settings/);
  assert.equal(docker.removedIds.length, 1);

  // 2. Exit 0 but corrupt/invalid ZIP produced
  docker.waitStatusCode = 0;
  docker.generatedBytes = Buffer.from('not-a-valid-zip-at-all-0123456789');
  await runAndExpectFailure(/structural validation|end record|ZIP/i);
  assert.equal(docker.removedIds.length, 2);

  // 3. Container create failure
  docker.createStatus = 500;
  await runAndExpectFailure(/container creation/i);
  assert.equal(docker.removedIds.length, 2);

  // 4. Container timeout -> force-removed
  docker.createStatus = 201;
  docker.waitHang = true;
  await runAndExpectFailure(/timed out/i);
  assert.equal(docker.removedIds.length, 3);
  assert.equal(docker.activeGenContainer, null);

  // Confirm no staged uploads were committed from any failed attempt.
  const listed = await (await fetch(`${manager.base}/api/servers/${id}/uploads`)).json();
  assert.equal(listed.uploads.length, 0);
});

test('refuses world generation when server is running, mods contain symlinks, or disk space is insufficient', skip, async (t) => {
  let lowSpace = false;
  const { docker, view, manager } = await lab(t, {
    statfsFn: async (path) => {
      const current = await readStatfs(path);
      return lowSpace ? { bavail: 0n, bsize: current.bsize } : current;
    },
  });
  const world = await seedWorld(view);

  // Running server blocks generate
  docker.status = 'running';
  let server = await manager.server();
  assert.equal(server.lifecycle.generate.available, false);
  const blockedRunning = await manager.post('generate', { token: 'f'.repeat(64), name: 'world.zip' });
  assert.equal(blockedRunning.status, 409);

  // Stopped server with low disk space fails cleanly before container creation
  docker.status = 'exited';
  lowSpace = true;
  server = await manager.server();
  assert.equal((await manager.post('generate', { token: server.lifecycle.generate.token, name: 'world.zip' })).status, 202);
  let op = await manager.finished();
  assert.equal(op.status, 'failed');
  assert.match(op.message, /Insufficient free disk space/);
  assert.equal(docker.createdSpecs.length, 0);
  await manager.post('acknowledge', { operationId: op.id });

  // Symlink in live mods/ fails closed before container creation
  lowSpace = false;
  await symlink('/etc/passwd', join(world, 'mods', 'evil-link.zip'));
  server = await manager.server();
  assert.equal((await manager.post('generate', { token: server.lifecycle.generate.token, name: 'world.zip' })).status, 202);
  op = await manager.finished();
  assert.equal(op.status, 'failed');
  assert.match(op.message, /symlink/i);
  assert.equal(docker.createdSpecs.length, 0);
  await manager.post('acknowledge', { operationId: op.id });
});

test('interrupted world generation after manager restart requires acknowledgement and blocks controls', skip, async (t) => {
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { view, manager, launch } = await lab(t, {
    worldGenHooks: {
      beforeCreateContainer: async () => {
        entered();
        await gate;
      },
    },
  });
  await seedWorld(view);
  const server = await manager.server();
  assert.equal((await manager.post('generate', { token: server.lifecycle.generate.token, name: 'interrupted.zip' })).status, 202);
  await started;

  const restarted = await launch();
  const seen = await restarted.server();
  assert.equal(seen.operation.status, 'interrupted');
  assert.equal(seen.operation.needsAcknowledgement, true);
  assert.match(seen.operation.message, /isolated world generation.*No live server data was modified/i);
  assert.equal(seen.managementBlocked, true);
  release();
});
