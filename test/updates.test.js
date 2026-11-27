import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, stat, statfs as readStatfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { decodeRconPackets, encodeRconPacket } from '../src/rcon.js';
import {
  checkLatestReleases,
  defaultUpdatePolicy,
  scanLogsForFatalErrors,
  UpdatePolicyStore,
  validateUpdatePolicy,
} from '../src/updates.js';

const initialId = 'a'.repeat(64);
const selfId = 'b'.repeat(12);
const managerId = 'b'.repeat(64);
const oldImageId = `sha256:${'1'.repeat(64)}`;
const newImageId = `sha256:${'2'.repeat(64)}`;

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
    const checksum = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, raw);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(raw.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + raw.length;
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

function makeModZip(info) {
  return buildZip([
    { name: `${info.name}_${info.version}/info.json`, data: JSON.stringify(info, null, 2) },
    { name: `${info.name}_${info.version}/data.lua`, data: '-- mod script\n' },
  ]);
}

function startMockRconServer({ password = 'rcon-secret-pw', getOnlineCount = () => 0 } = {}) {
  const receivedCommands = [];
  const tcpServer = createTcpServer((socket) => {
    let buffer = Buffer.alloc(0);
    let authenticated = false;
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const { packets, remaining } = decodeRconPackets(buffer);
      buffer = remaining;
      for (const pkt of packets) {
        if (pkt.type === 3) {
          if (pkt.body === password) {
            authenticated = true;
            socket.write(encodeRconPacket(pkt.id, 0, ''));
            socket.write(encodeRconPacket(pkt.id, 2, ''));
          } else {
            socket.write(encodeRconPacket(-1, 2, ''));
          }
        } else if (pkt.type === 2) {
          if (!authenticated) {
            socket.destroy();
            return;
          }
          receivedCommands.push(pkt.body);
          let reply = '';
          if (pkt.body === '/players online') {
            const count = getOnlineCount();
            reply = count === 0
              ? 'Online players (0):\n'
              : `Online players (${count}):\n${Array.from({ length: count }, (_, i) => `  player${i + 1} (online)`).join('\n')}\n`;
          } else if (pkt.body === '/time') {
            reply = '1 hour, 2 minutes';
          }
          socket.write(encodeRconPacket(pkt.id, 0, reply));
        }
      }
    });
  });
  return { tcpServer, receivedCommands };
}

function makeWorldZip(marker = 'v1-original-save') {
  return buildZip([{ name: 'world/level.dat', data: marker }]);
}

async function seedWorld(view) {
  const world = join(view, 'world');
  await mkdir(join(world, 'saves'), { recursive: true });
  await mkdir(join(world, 'config'), { recursive: true });
  await mkdir(join(world, 'mods'), { recursive: true });
  await writeFile(join(world, 'saves', 'world.zip'), makeWorldZip('v1-original-save'));
  await writeFile(join(world, 'config', 'server-settings.json'), JSON.stringify({
    name: 'Upgrade Test Server',
    description: 'Testing upgrades',
    tags: [],
    max_players: 8,
    visibility: { public: false, lan: true },
    autosave_interval: 10,
    autosave_slots: 5,
    afk_autokick_interval: 0,
    auto_pause: true,
    game_password: '',
    username: '',
    token: '',
  }, null, 2));
  await writeFile(join(world, 'config', 'rconpw'), 'rcon-secret-pw\n', { mode: 0o600 });
  await writeFile(join(world, 'mods', 'mod-list.json'), JSON.stringify({ mods: [{ name: 'base', enabled: true }] }, null, 2));
  return world;
}

function muxLogFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

async function readJsonBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function lab(t, { rconPort = null, appOptions = {} } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-updates-'));
  const view = join(directory, 'view');
  await mkdir(view, { mode: 0o700 });
  const world = await seedWorld(view);
  const socketPath = join(directory, 'docker.sock');

  const mount = { Type: 'bind', Source: '/host-data/world', Destination: '/factorio', RW: true };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };

  let idSeq = 0;
  const nextContainerId = () => {
    idSeq += 1;
    return `c${String(idSeq).padStart(63, '0')}`;
  };

  const images = new Map([
    ['factoriotools/factorio:2.1.24', { Id: oldImageId, RepoTags: ['factoriotools/factorio:2.1.24'], Config: { Labels: { 'factorio.version': '2.1.24' } } }],
    [oldImageId, { Id: oldImageId, RepoTags: ['factoriotools/factorio:2.1.24'], Config: { Labels: { 'factorio.version': '2.1.24' } } }],
  ]);

  const containers = new Map();
  const baseEnv = [
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'SAVES=/factorio/saves',
    'CONFIG=/factorio/config',
    'MODS=/factorio/mods',
    'SCENARIOS=/factorio/scenarios',
    'SCRIPTOUTPUT=/factorio/script-output',
    'LOAD_LATEST_SAVE=false',
    'SAVE_NAME=world',
  ];
  const initialPortBindings = rconPort
    ? {
      '34197/udp': [{ HostIp: '0.0.0.0', HostPort: '34197' }],
      '27015/tcp': [{ HostIp: '127.0.0.1', HostPort: String(rconPort) }],
    }
    : {
      '34197/udp': [{ HostIp: '0.0.0.0', HostPort: '34197' }],
    };

  containers.set(initialId, {
    Id: initialId,
    Name: '/world',
    Image: oldImageId,
    Config: {
      Image: 'factoriotools/factorio:2.1.24',
      Tty: false,
      Labels: {
        'factorio.version': '2.1.24',
        'traefik.enable': 'true',
      },
      Entrypoint: ['/docker-entrypoint.sh'],
      Cmd: null,
      Env: [...baseEnv],
    },
    State: {
      Status: 'running',
      Running: true,
      ExitCode: 0,
      StartedAt: 'start-0',
      FinishedAt: 'finish-0',
      Health: { Status: 'healthy' },
    },
    HostConfig: {
      NetworkMode: 'bridge',
      PortBindings: initialPortBindings,
      RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
      Binds: ['/host-data/world:/factorio:rw'],
    },
    Mounts: [mount],
    NetworkSettings: {
      Ports: rconPort
        ? {
          '34197/udp': [{ HostIp: '0.0.0.0', HostPort: '34197' }],
          '27015/tcp': [{ HostIp: '127.0.0.1', HostPort: String(rconPort) }],
        }
        : {
          '34197/udp': [{ HostIp: '0.0.0.0', HostPort: '34197' }],
        },
      Networks: {
        bridge: { IPAddress: '172.17.0.2' },
        'factorio-net': { IPAddress: '172.20.0.5', Aliases: ['world', initialId.slice(0, 12)] },
      },
    },
    Ports: rconPort
      ? [
        { IP: '0.0.0.0', PublicPort: 34197, PrivatePort: 34197, Type: 'udp' },
        { IP: '127.0.0.1', PublicPort: rconPort, PrivatePort: 27015, Type: 'tcp' },
      ]
      : [{ IP: '0.0.0.0', PublicPort: 34197, PrivatePort: 34197, Type: 'udp' }],
    logs: 'Factorio 2.1.24 initialized\n',
  });

  const dockerState = {
    pullableImages: new Map([
      ['factoriotools/factorio:2.1.25', { Id: newImageId, RepoTags: ['factoriotools/factorio:2.1.25'], Config: { Labels: { 'factorio.version': '2.1.25' } } }],
    ]),
    onStartContainer: null,
    calls: [],
  };

  const daemon = createServer(async (request, response) => {
    const rawUrl = request.url ?? '';
    const qIdx = rawUrl.indexOf('?');
    const path = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    const query = new URLSearchParams(qIdx === -1 ? '' : rawUrl.slice(qIdx + 1));
    const { method } = request;
    dockerState.calls.push(`${method} ${rawUrl}`);

    if (method === 'GET' && path === '/info') {
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify({ OSType: 'linux', SecurityOptions: ['name=seccomp'] }));
    }

    if (method === 'GET' && path === '/containers/json') {
      response.setHeader('Content-Type', 'application/json');
      const list = [...containers.values()].map((c) => ({
        Id: c.Id,
        Image: c.Config.Image,
        Labels: c.Config.Labels,
        Ports: c.State.Running ? c.Ports : [],
        Mounts: c.Mounts,
      }));
      list.push({ Id: managerId, Image: 'factorio-docker-manager:test', Ports: [], Mounts: [managerMount] });
      return response.end(JSON.stringify(list));
    }

    if (method === 'GET' && path === `/containers/${selfId}/json`) {
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify({
        Id: managerId,
        Config: { Hostname: selfId },
        Mounts: [managerMount],
      }));
    }

    if (method === 'POST' && path === '/images/create') {
      const fromImage = query.get('fromImage');
      const img = dockerState.pullableImages.get(fromImage) ?? images.get(fromImage);
      if (!img) {
        response.writeHead(404, { 'Content-Type': 'application/json' });
        return response.end(JSON.stringify({ message: `manifest for ${fromImage} not found` }));
      }
      images.set(fromImage, img);
      images.set(img.Id, img);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      return response.end(`${JSON.stringify({ status: `Pulled ${fromImage}` })}\n`);
    }

    const imgMatch = /^\/images\/([^/]+)\/json$/.exec(path);
    if (method === 'GET' && imgMatch) {
      const ref = decodeURIComponent(imgMatch[1]);
      const img = images.get(ref);
      if (!img) {
        response.writeHead(404, { 'Content-Type': 'application/json' });
        return response.end(JSON.stringify({ message: `No such image: ${ref}` }));
      }
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify(img));
    }

    if (method === 'POST' && path === '/containers/create') {
      const name = query.get('name');
      const spec = await readJsonBody(request);
      if ([...containers.values()].some((c) => c.Name === `/${name}`)) {
        response.writeHead(409, { 'Content-Type': 'application/json' });
        return response.end(JSON.stringify({ message: `Conflict. Container name "/${name}" is already in use.` }));
      }
      const img = images.get(spec.Image);
      if (!img) {
        response.writeHead(404, { 'Content-Type': 'application/json' });
        return response.end(JSON.stringify({ message: `No such image: ${spec.Image}` }));
      }
      const createdId = nextContainerId();
      const mergedLabels = {
        ...(img.Config?.Labels ?? {}),
        ...(spec.Labels ?? {}),
      };
      const portBindings = spec.HostConfig?.PortBindings ?? {};
      const ports = [];
      for (const [key, bindings] of Object.entries(portBindings)) {
        const [priv, proto] = key.split('/');
        for (const b of bindings ?? []) {
          ports.push({ IP: b.HostIp || '0.0.0.0', PublicPort: Number(b.HostPort), PrivatePort: Number(priv), Type: proto });
        }
      }
      const networks = {};
      for (const [netName, netCfg] of Object.entries(spec.NetworkingConfig?.EndpointsConfig ?? {})) {
        networks[netName] = { IPAddress: '172.20.0.6', ...(netCfg || {}) };
      }
      containers.set(createdId, {
        Id: createdId,
        Name: `/${name}`,
        Image: img.Id,
        Config: {
          Image: spec.Image,
          Tty: false,
          Labels: mergedLabels,
          Entrypoint: spec.Entrypoint ?? ['/docker-entrypoint.sh'],
          Cmd: spec.Cmd ?? null,
          Env: spec.Env ?? [],
        },
        State: {
          Status: 'created',
          Running: false,
          ExitCode: 0,
          StartedAt: '',
          FinishedAt: '',
          Health: { Status: 'starting' },
        },
        HostConfig: {
          ...(spec.HostConfig ?? {}),
          NetworkMode: spec.HostConfig?.NetworkMode ?? 'bridge',
          PortBindings: portBindings,
          RestartPolicy: spec.HostConfig?.RestartPolicy ?? { Name: 'no', MaximumRetryCount: 0 },
        },
        Mounts: [mount],
        NetworkSettings: {
          Ports: Object.fromEntries(
            Object.entries(portBindings).map(([k, v]) => [k, (v ?? []).map((b) => ({ HostIp: b.HostIp || '0.0.0.0', HostPort: String(b.HostPort) }))]),
          ),
          Networks: networks,
        },
        Ports: ports,
        logs: '',
      });
      response.writeHead(201, { 'Content-Type': 'application/json' });
      return response.end(JSON.stringify({ Id: createdId }));
    }

    const netConnect = /^\/networks\/([^/]+)\/connect$/.exec(path);
    if (method === 'POST' && netConnect) {
      const body = await readJsonBody(request);
      const container = containers.get(body.Container);
      if (!container) {
        response.writeHead(404);
        return response.end();
      }
      container.NetworkSettings.Networks[decodeURIComponent(netConnect[1])] = {
        IPAddress: '172.21.0.9',
        ...(body.EndpointConfig ?? {}),
      };
      response.writeHead(200);
      return response.end();
    }

    const inspectMatch = /^\/containers\/([a-f0-9]{64})\/json$/.exec(path);
    if (method === 'GET' && inspectMatch) {
      const c = containers.get(inspectMatch[1]);
      if (!c) {
        response.writeHead(404, { 'Content-Type': 'application/json' });
        return response.end(JSON.stringify({ message: 'No such container' }));
      }
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify(c));
    }

    const logsMatch = /^\/containers\/([a-f0-9]{64})\/logs$/.exec(path);
    if (method === 'GET' && logsMatch) {
      const c = containers.get(logsMatch[1]);
      if (!c) {
        response.writeHead(404);
        return response.end();
      }
      response.writeHead(200, { 'Content-Type': 'application/vnd.docker.raw-stream' });
      return response.end(c.logs ? muxLogFrame(c.logs) : Buffer.alloc(0));
    }

    const ctrlMatch = /^\/containers\/([a-f0-9]{64})\/(start|stop)$/.exec(path);
    if (method === 'POST' && ctrlMatch) {
      const c = containers.get(ctrlMatch[1]);
      if (!c) {
        response.writeHead(404);
        return response.end();
      }
      const action = ctrlMatch[2];
      if (action === 'stop') {
        if (!c.State.Running) {
          response.writeHead(304);
          return response.end();
        }
        c.State.Status = 'exited';
        c.State.Running = false;
        c.State.ExitCode = 0;
        c.State.FinishedAt = new Date().toISOString();
        response.writeHead(204);
        return response.end();
      }
      if (action === 'start') {
        if (c.State.Running) {
          response.writeHead(304);
          return response.end();
        }
        c.State.Status = 'running';
        c.State.Running = true;
        c.State.ExitCode = 0;
        c.State.StartedAt = new Date().toISOString();
        c.State.Health = { Status: 'healthy' };
        c.logs = `Factorio ${c.Config.Labels['factorio.version'] ?? 'unknown'} running\n`;
        if (dockerState.onStartContainer) {
          await dockerState.onStartContainer(c, world);
        }
        response.writeHead(204);
        return response.end();
      }
    }

    const delMatch = /^\/containers\/([a-f0-9]{64})$/.exec(path);
    if (method === 'DELETE' && delMatch) {
      const c = containers.get(delMatch[1]);
      if (!c) {
        response.writeHead(404);
        return response.end();
      }
      if (c.State.Running) {
        response.writeHead(409, { 'Content-Type': 'application/json' });
        return response.end(JSON.stringify({ message: 'You cannot remove a running container.' }));
      }
      containers.delete(delMatch[1]);
      response.writeHead(204);
      return response.end();
    }

    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ message: `Unhandled ${method} ${rawUrl}` }));
  });

  await listen(daemon, socketPath);

  let fakeNow = Date.parse('2026-11-27T00:00:00.000Z');
  const nowFn = () => {
    fakeNow += 1000;
    return new Date(fakeNow);
  };

  const stateFilePath = join(directory, 'registrations.json');
  const operationsFilePath = join(directory, 'operations.json');
  const auditFilePath = join(directory, 'audit.jsonl');
  const readMountInfo = async () => `10 1 8:1 / ${view} rw - ext4 /dev/sda1 rw\n`;
  const statfsFn = async (path) => {
    const real = await readStatfs(path);
    return { ...real, bavail: Math.max(Number(real.bavail), 2_000_000), bsize: Math.max(Number(real.bsize), 4096) };
  };

  const releasesState = {
    payload: {
      stable: { headless: '2.1.25' },
      experimental: { headless: '2.1.26' },
    },
    error: null,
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
    nowFn,
    settleMs: 10,
    stopTimeoutSeconds: 2,
    requestMarginMs: 2000,
    upgradePollMs: 15,
    upgradeNoHealthcheckWaitMs: 30,
    upgradeHealthTimeoutMsOverride: 300,
    enableUpdateScheduler: false,
    rconEnabled: Boolean(rconPort),
    fetchReleasesFn: async () => {
      if (releasesState.error) throw new Error(releasesState.error);
      return releasesState.payload;
    },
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
      options.headers['Content-Type'] = options.headers['Content-Type'] ?? 'application/json';
      options.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const response = await fetch(`${base}${path}`, options);
    const data = await response.json().catch(() => null);
    return { status: response.status, data };
  };

  const waitOperation = async (serverId, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { data } = await api(`/api/servers/${serverId}/operation`);
      if (data?.operation && data.operation.status !== 'running') return data.operation;
      await sleep(20);
    }
    throw new Error('Timed out waiting for operation to finish');
  };

  const adopted = await api(`/api/servers/${initialId}/adopt`, { method: 'POST' });
  assert.equal(adopted.status, 201);

  return {
    directory,
    view,
    world,
    app,
    api,
    waitOperation,
    containers,
    dockerState,
    releasesState,
    auditFilePath,
    stateFilePath,
    advanceTimeMs: (ms) => { fakeNow += ms; },
  };
}

test('unit: UpdatePolicyStore validation, 0600 persistence, failedVersions, migrateServerId, and checkLatestReleases offline resilience', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factorio-update-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'update-policies.json');
  const store = new UpdatePolicyStore(storePath);

  assert.throws(() => validateUpdatePolicy({ checkIntervalMinutes: 10 }), /between 30 and 1440/);
  assert.throws(() => validateUpdatePolicy({ healthTimeoutSeconds: 10 }), /between 60 and 300/);
  assert.throws(() => validateUpdatePolicy({ channel: 'nightly' }), /stable, latest, pinned/);
  assert.throws(() => validateUpdatePolicy({ bogus: true }), /Unknown update policy field/);

  const initial = await store.getServerState(initialId);
  assert.deepEqual(initial.policy, defaultUpdatePolicy);
  assert.equal(initial.isDefault, true);

  await store.setServerPolicy(initialId, {
    channel: 'latest',
    checkIntervalMinutes: 120,
    autoUpgradeEnabled: true,
    requireZeroPlayers: false,
    healthTimeoutSeconds: 200,
  });
  const fileStat = await stat(storePath);
  assert.equal(fileStat.mode & 0o777, 0o600);

  await store.addFailedVersion(initialId, ['2.1.25', newImageId]);
  let updated = await store.getServerState(initialId);
  assert.deepEqual(updated.failedVersions, ['2.1.25', newImageId]);

  const targetId = 'd'.repeat(64);
  await store.migrateServerId(initialId, targetId);
  const oldAfter = await store.getServerState(initialId);
  assert.equal(oldAfter.isDefault, true);
  const migrated = await store.getServerState(targetId);
  assert.equal(migrated.policy.channel, 'latest');
  assert.deepEqual(migrated.failedVersions, ['2.1.25', newImageId]);

  await store.clearFailedVersion(targetId, '2.1.25');
  updated = await store.getServerState(targetId);
  assert.deepEqual(updated.failedVersions, [newImageId]);

  // Releases parser & offline resilience
  const okReleases = await checkLatestReleases({
    fetchReleasesFn: async () => ({
      stable: { headless: '2.1.25' },
      experimental: { headless: '2.1.26' },
    }),
  });
  assert.equal(okReleases.stable, '2.1.25');
  assert.equal(okReleases.experimental, '2.1.26');
  assert.equal(okReleases.error, null);

  const offlineReleases = await checkLatestReleases({
    fetchReleasesFn: async () => {
      throw new Error('ENETUNREACH');
    },
  });
  assert.equal(offlineReleases.stable, null);
  assert.match(offlineReleases.error, /ENETUNREACH/);

  const oversized = await checkLatestReleases({
    fetchReleasesFn: async () => new Response('x'.repeat(70 * 1024), { status: 200 }),
  });
  assert.equal(oversized.stable, null);
  assert.match(oversized.error, /exceeded 65536-byte limit/);

  assert.match(scanLogsForFatalErrors('0.123 Error Util.cpp: Failed to load mods: foo') ?? '', /Error Util\.cpp/);
  assert.equal(scanLogsForFatalErrors('Factorio 2.1.25 initialized cleanly'), null);
});

test('pre-upgrade check and preview surface mod compatibility warnings before upgrading', async (t) => {
  const { world, api } = await lab(t);
  await writeFile(
    join(world, 'mods', 'old-mod_1.0.0.zip'),
    makeModZip({
      name: 'old-mod',
      version: '1.0.0',
      title: 'Old Mod',
      factorio_version: '1.1',
    }),
  );

  const checkRes = await api(`/api/servers/${initialId}/updates/check`, { method: 'POST', body: {} });
  assert.equal(checkRes.status, 200);
  assert.equal(checkRes.data.lastCheck.updateAvailable, true);
  assert.equal(checkRes.data.lastCheck.targetVersion, '2.1.25');
  assert.equal(checkRes.data.lastCheck.modCompatibilityWarnings.length, 1);
  assert.equal(checkRes.data.lastCheck.modCompatibilityWarnings[0].status, 'incompatible');
  assert.match(checkRes.data.lastCheck.modCompatibilityWarnings[0].message, /incompatible with server Factorio 2\.1\.25/i);

  const previewRes = await api(`/api/servers/${initialId}/upgrade/preview`, { method: 'POST', body: {} });
  assert.equal(previewRes.status, 200);
  assert.equal(previewRes.data.backupRequired, true);
  assert.equal(previewRes.data.requiresStop, true);
  assert.equal(previewRes.data.modCompatibilityWarnings.length, 1);
  assert.equal(previewRes.data.modCompatibilityWarnings[0].status, 'incompatible');
});

test('successful end-to-end upgrade stops server, creates protected backup, recreates container, migrates identity/stores, and passes health check', async (t) => {
  const { api, waitOperation, containers, view } = await lab(t);

  // Seed retention policy, config template/override, and update policy before upgrade to verify migration.
  const retentionPut = await api(`/api/servers/${initialId}/retention`, {
    method: 'PUT',
    body: { keepAllMinutes: 120, hourly: 12, daily: 7, weekly: 4, monthly: 3, lowDiskBytes: 1024 * 1024 },
  });
  assert.equal(retentionPut.status, 200);

  const policyPut = await api(`/api/servers/${initialId}/updates`, {
    method: 'PUT',
    body: { channel: 'stable', checkIntervalMinutes: 90, healthTimeoutSeconds: 120 },
  });
  assert.equal(policyPut.status, 200);

  const templateImport = await api('/api/config/templates', {
    method: 'POST',
    body: {
      name: 'Base 2.1.24 Template',
      targetFile: 'server-settings.json',
      factorioVersion: '2.1.24',
      content: {
        name: 'Upgrade Test Server',
        description: 'Testing',
        tags: [],
        max_players: 8,
        visibility: { public: false, lan: true },
        autosave_interval: 10,
        autosave_slots: 5,
        afk_autokick_interval: 0,
        auto_pause: true,
      },
    },
  });
  assert.equal(templateImport.status, 201);
  const overridePut = await api(`/api/servers/${initialId}/config/overrides`, {
    method: 'PUT',
    body: {
      targetFile: 'server-settings.json',
      templateId: templateImport.data.template.id,
      overrides: { max_players: 12 },
    },
  });
  assert.equal(overridePut.status, 200);

  // Check for updates & preview upgrade.
  const checkRes = await api(`/api/servers/${initialId}/updates/check`, { method: 'POST', body: {} });
  assert.equal(checkRes.status, 200);
  assert.equal(checkRes.data.lastCheck.updateAvailable, true);

  const overviewBefore = await api('/api/servers');
  assert.equal(overviewBefore.status, 200);
  assert.equal(overviewBefore.data.servers[0].updateStatus.updateAvailable, true);
  assert.equal(overviewBefore.data.servers[0].updateStatus.targetVersion, '2.1.25');

  const previewRes = await api(`/api/servers/${initialId}/upgrade/preview`, { method: 'POST', body: {} });
  assert.equal(previewRes.status, 200);
  assert.equal(previewRes.data.targetImage, 'factoriotools/factorio:2.1.25');
  assert.equal(previewRes.data.targetVersion, '2.1.25');

  // Execute confirmed upgrade.
  const reqRes = await api(`/api/servers/${initialId}/operations/upgrade`, {
    method: 'POST',
    body: {
      token: previewRes.data.token,
      previewToken: previewRes.data.fingerprint,
      targetImage: previewRes.data.targetImage,
      targetVersion: previewRes.data.targetVersion,
      confirm: true,
    },
  });
  assert.equal(reqRes.status, 202);

  const op = await waitOperation(initialId);
  assert.equal(op.status, 'succeeded', op.message);
  assert.equal(op.upgradeResult.rolledBack, false);
  assert.equal(op.upgradeResult.newVersion, '2.1.25');
  assert.equal(op.upgradeResult.newImageId, newImageId);
  assert.ok(op.newServerId && op.newServerId !== initialId);

  const newId = op.newServerId;
  assert.equal(containers.has(initialId), false);
  assert.equal(containers.has(newId), true);
  const recreated = containers.get(newId);
  assert.equal(recreated.Image, newImageId);
  assert.equal(recreated.State.Running, true);
  assert.equal(recreated.Config.Labels['traefik.enable'], 'true');
  assert.ok(recreated.NetworkSettings.Networks['factorio-net']);

  // Verify inventory reflects new ID with zero drift and preserved policies/backups/overrides.
  const listAfter = await api('/api/servers');
  assert.equal(listAfter.status, 200);
  assert.equal(listAfter.data.servers.length, 1);
  const srv = listAfter.data.servers[0];
  assert.equal(srv.id, newId);
  assert.equal(srv.version, '2.1.25');
  assert.equal(srv.drift.length, 0);
  assert.equal(srv.managementBlocked, false);
  assert.equal(srv.updateStatus.updateAvailable, false);

  const backupsRes = await api(`/api/servers/${newId}/backups`);
  assert.equal(backupsRes.status, 200);
  assert.equal(backupsRes.data.backups.length, 1);
  assert.equal(backupsRes.data.backups[0].protected, true);
  assert.equal(backupsRes.data.backups[0].source.factorioVersion, '2.1.24');

  const retentionAfter = await api(`/api/servers/${newId}/retention`);
  assert.equal(retentionAfter.status, 200);
  assert.equal(retentionAfter.data.policy.keepAllMinutes, 120);

  const updatesAfter = await api(`/api/servers/${newId}/updates`);
  assert.equal(updatesAfter.status, 200);
  assert.equal(updatesAfter.data.policy.checkIntervalMinutes, 90);

  const overridesAfter = await api(`/api/servers/${newId}/config/overrides`);
  assert.equal(overridesAfter.status, 200);
  assert.equal(overridesAfter.data.overrides['server-settings.json'].overrides.max_players, 12);

  // Old backup directory moved cleanly.
  await assert.rejects(() => stat(join(view, '.manager', 'backups', initialId)), /ENOENT/);
});

test('failed upgrade automatically downgrades to previousImageId, restores pre-upgrade backup, restarts server, and records failedVersion', async (t) => {
  const { api, waitOperation, containers, dockerState, world } = await lab(t);

  const originalSaveBytes = await readFile(join(world, 'saves', 'world.zip'));

  // Simulate Factorio 2.1.25 corrupting/forward-converting the save and crashing with mod incompatibility log.
  dockerState.onStartContainer = async (c, worldDir) => {
    if (c.Image === newImageId) {
      await writeFile(join(worldDir, 'saves', 'world.zip'), makeWorldZip('v2-forward-converted-save'));
      c.State.Status = 'exited';
      c.State.Running = false;
      c.State.ExitCode = 1;
      c.State.Health = { Status: 'unhealthy' };
      c.logs = '0.111 Error Util.cpp: Failed to load mods: mod foo is not compatible with 2.1.25\n';
    }
  };

  const previewRes = await api(`/api/servers/${initialId}/upgrade/preview`, {
    method: 'POST',
    body: { targetImage: 'factoriotools/factorio:2.1.25', targetVersion: '2.1.25' },
  });
  assert.equal(previewRes.status, 200);

  const reqRes = await api(`/api/servers/${initialId}/operations/upgrade`, {
    method: 'POST',
    body: {
      token: previewRes.data.token,
      previewToken: previewRes.data.fingerprint,
      targetImage: previewRes.data.targetImage,
      targetVersion: previewRes.data.targetVersion,
      confirm: true,
    },
  });
  assert.equal(reqRes.status, 202);

  const op = await waitOperation(initialId);
  assert.equal(op.status, 'failed');
  assert.equal(op.needsAcknowledgement, true);
  assert.equal(op.upgradeResult.rolledBack, true);
  assert.equal(op.upgradeResult.failedVersion, '2.1.25');
  assert.equal(op.upgradeResult.restoredVersion, '2.1.24');
  assert.equal(op.upgradeResult.restoredImageId, oldImageId);
  assert.match(op.upgradeResult.errorExcerpt, /Error Util\.cpp/);

  const restoredId = op.newServerId;
  assert.ok(restoredId && restoredId !== initialId);
  const restoredContainer = containers.get(restoredId);
  assert.ok(restoredContainer);
  assert.equal(restoredContainer.Image, oldImageId);
  assert.equal(restoredContainer.State.Running, true);

  // Verify the pre-upgrade save bytes were restored (forward-converted bytes reverted!).
  const currentSaveBytes = await readFile(join(world, 'saves', 'world.zip'));
  assert.equal(Buffer.compare(currentSaveBytes, originalSaveBytes), 0);

  // Verify failed version is recorded and can be cleared after acknowledging.
  const updatesState = await api(`/api/servers/${restoredId}/updates`);
  assert.equal(updatesState.status, 200);
  assert.ok(updatesState.data.failedVersions.includes('2.1.25'));
  assert.ok(updatesState.data.failedVersions.includes(newImageId));

  // Lifecycle controls remain blocked until acknowledged.
  const listBlocked = await api('/api/servers');
  assert.equal(listBlocked.data.servers[0].managementBlocked, true);

  const ackRes = await api(`/api/servers/${restoredId}/operations/acknowledge`, {
    method: 'POST',
    body: { operationId: op.id },
  });
  assert.equal(ackRes.status, 200);
  assert.equal(ackRes.data.operation.needsAcknowledgement, false);

  const listReady = await api('/api/servers');
  assert.equal(listReady.data.servers[0].managementBlocked, false);

  const clearRes = await api(`/api/servers/${restoredId}/updates/clear-failed`, {
    method: 'POST',
    body: { version: '2.1.25' },
  });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.data.failedVersions.includes('2.1.25'), false);
});

test('unattended auto-upgrade scheduler skips when players are online via RCON, skips failedVersions, and triggers when 0 players online', async (t) => {
  let onlinePlayers = 1;
  const rcon = startMockRconServer({ getOnlineCount: () => onlinePlayers });
  await listen(rcon.tcpServer, 0, '127.0.0.1');
  t.after(() => close(rcon.tcpServer));
  const rconPort = rcon.tcpServer.address().port;

  const { directory, api, app, waitOperation, containers, advanceTimeMs } = await lab(t, { rconPort });

  // Enable auto-upgrade with requireZeroPlayers: true
  const policyRes = await api(`/api/servers/${initialId}/updates`, {
    method: 'PUT',
    body: {
      channel: 'stable',
      autoCheckEnabled: true,
      checkIntervalMinutes: 30,
      autoUpgradeEnabled: true,
      requireZeroPlayers: true,
    },
  });
  assert.equal(policyRes.status, 200);

  // 1. With 1 player online, scheduler checks for updates, sees 2.1.25, and skips auto-upgrade.
  await app.runScheduledUpdateChecks();
  let opRes = await api(`/api/servers/${initialId}/operation`);
  assert.equal(opRes.data.operation, null);
  let updRes = await api(`/api/servers/${initialId}/updates`);
  assert.equal(updRes.data.lastCheck.updateAvailable, true);
  assert.equal(updRes.data.lastCheck.targetVersion, '2.1.25');

  // 2. Drop players to 0, but mark '2.1.25' as failed -> scheduler skips it!
  onlinePlayers = 0;
  advanceTimeMs(31 * 60 * 1000);
  const store = new UpdatePolicyStore(join(directory, 'update-policies.json'));
  await store.addFailedVersion(initialId, '2.1.25');
  await app.runScheduledUpdateChecks();
  opRes = await api(`/api/servers/${initialId}/operation`);
  assert.equal(opRes.data.operation, null);

  // 3. Clear failed version -> scheduler triggers unattended auto-upgrade when onlineCount === 0!
  const clearRes = await api(`/api/servers/${initialId}/updates/clear-failed`, {
    method: 'POST',
    body: { version: '2.1.25' },
  });
  assert.equal(clearRes.status, 200);
  await app.runScheduledUpdateChecks();
  const op = await waitOperation(initialId);
  assert.equal(op.status, 'succeeded');
  assert.equal(op.autoUpgrade, true);
  assert.equal(op.upgradeResult.newVersion, '2.1.25');
  assert.ok(op.newServerId !== initialId);
  assert.equal(containers.get(op.newServerId).Image, newImageId);
  assert.ok(rcon.receivedCommands.includes('/players online'));
});
