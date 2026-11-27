import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildServerNetworking,
  detectPortConflicts,
  extractContainerNetworking,
  ipsConflict,
  isLoopbackIp,
  isWildcardIp,
} from '../src/networking.js';
import { createApp } from '../src/server.js';

const listen = (server, ...args) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(...args, resolve);
});
const close = (server) => new Promise((resolve) => {
  server.closeAllConnections?.();
  server.close(resolve);
});

function makeZipBuffer(filename = 'level.dat', payload = 'factorio-save-data') {
  const nameBuf = Buffer.from(filename, 'utf8');
  const dataBuf = Buffer.from(payload, 'utf8');
  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(0, 8);
  localHeader.writeUInt32LE(0, 14);
  localHeader.writeUInt32LE(dataBuf.length, 18);
  localHeader.writeUInt32LE(dataBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const centralOffset = localHeader.length + dataBuf.length;
  const centralHeader = Buffer.alloc(46 + nameBuf.length);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(0, 10);
  centralHeader.writeUInt32LE(0, 16);
  centralHeader.writeUInt32LE(dataBuf.length, 20);
  centralHeader.writeUInt32LE(dataBuf.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt32LE(0, 42);
  nameBuf.copy(centralHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, dataBuf, centralHeader, eocd]);
}

test('unit: IP normalization, wildcard, loopback, and conflict matching rules', () => {
  assert.equal(isLoopbackIp('127.0.0.1'), true);
  assert.equal(isLoopbackIp('127.0.1.10'), true);
  assert.equal(isLoopbackIp('::1'), true);
  assert.equal(isLoopbackIp('[::1]'), true);
  assert.equal(isLoopbackIp('localhost'), true);
  assert.equal(isLoopbackIp('0.0.0.0'), false);
  assert.equal(isLoopbackIp('::'), false);
  assert.equal(isLoopbackIp(''), false);
  assert.equal(isLoopbackIp('192.168.1.5'), false);

  assert.equal(isWildcardIp(''), true);
  assert.equal(isWildcardIp('0.0.0.0'), true);
  assert.equal(isWildcardIp('::'), true);
  assert.equal(isWildcardIp('127.0.0.1'), false);

  assert.equal(ipsConflict('127.0.0.1', '127.0.0.1'), true);
  assert.equal(ipsConflict('127.0.0.1', '127.0.0.2'), false);
  assert.equal(ipsConflict('0.0.0.0', '127.0.0.1'), true);
  assert.equal(ipsConflict('', '127.0.0.1'), true);
  assert.equal(ipsConflict('', '::1'), true);
  assert.equal(ipsConflict('::', '127.0.0.1'), true);
  assert.equal(ipsConflict('::', '::1'), true);
  assert.equal(ipsConflict('0.0.0.0', '::1'), false);
  assert.equal(ipsConflict('192.168.1.10', '192.168.1.11'), false);
});

test('unit: extracts configured, published, and advertised endpoints separately without leaking secrets', () => {
  const id = '1'.repeat(64);
  const details = {
    Id: id,
    Name: '/factory-main',
    State: { Status: 'running', Running: true },
    Config: {
      Env: [
        'PORT=34198',
        'RCON_PORT=27020',
        'RCON_PASSWORD=super-secret-rcon',
        'TOKEN=super-secret-token',
      ],
      Cmd: null,
      Labels: {
        'factorio-docker-manager.advertised-endpoint': 'play.example.test:34198',
      },
    },
    HostConfig: {
      NetworkMode: 'bridge',
      PortBindings: {
        '34198/udp': [{ HostIp: '0.0.0.0', HostPort: '34198' }],
        '27020/tcp': [{ HostIp: '127.0.0.1', HostPort: '27020' }],
      },
    },
    NetworkSettings: {
      Ports: {
        '34198/udp': [{ HostIp: '0.0.0.0', HostPort: '34198' }],
        '27020/tcp': [{ HostIp: '127.0.0.1', HostPort: '27020' }],
      },
    },
  };

  const profile = extractContainerNetworking(details);
  const net = buildServerNetworking({ id, name: 'factory-main', state: 'running' }, [], new Map([[id, profile]]));
  assert.doesNotMatch(JSON.stringify(net), /super-secret-rcon|super-secret-token/);
  assert.equal(net.networkMode, 'bridge');
  assert.equal(net.isHostNetwork, false);
  assert.equal(net.gamePort, 34198);
  assert.equal(net.rconPort, 27020);
  assert.equal(net.configured.length, 2);
  assert.equal(net.published.length, 2);
  assert.equal(net.advertised.status, 'declared');
  assert.equal(net.advertised.reachability, 'unverified');
  assert.deepEqual(net.advertised.endpoints.map((e) => e.address), ['play.example.test:34198']);
  assert.equal(net.rcon.exposed, false);
  assert.equal(net.rcon.privateOnly, true);
  assert.deepEqual(net.rcon.warnings, []);

  // Stopped container has configured endpoints, empty published endpoints, and unknown advertised when label absent.
  const stoppedDetails = {
    ...details,
    State: { Status: 'exited', Running: false },
    Config: { ...details.Config, Labels: {} },
    NetworkSettings: { Ports: {} },
  };
  const stoppedProfile = extractContainerNetworking(stoppedDetails);
  const stoppedNet = buildServerNetworking({ id, name: 'factory-main', state: 'exited' }, [], new Map([[id, stoppedProfile]]));
  assert.equal(stoppedNet.configured.length, 2);
  assert.deepEqual(stoppedNet.published, []);
  assert.equal(stoppedNet.advertised.status, 'unknown');
  assert.equal(stoppedNet.advertised.reachability, 'unverified');
  assert.deepEqual(stoppedNet.advertised.endpoints, []);
});

test('unit: detects UDP/TCP port conflicts across bridge, host-network, and non-Factorio containers', () => {
  const idA = 'a'.repeat(64);
  const idB = 'b'.repeat(64);
  const idC = 'c'.repeat(64);
  const idNonFactorio = 'd'.repeat(64);

  // 1. Bridge wildcard 0.0.0.0:34197/udp vs bridge loopback 127.0.0.1:34197/udp -> CONFLICT
  const profA = extractContainerNetworking({
    Id: idA, Name: '/alpha', State: { Status: 'exited', Running: false },
    Config: { Env: [] },
    HostConfig: { NetworkMode: 'bridge', PortBindings: { '34197/udp': [{ HostIp: '', HostPort: '34197' }] } },
  });
  const profB = extractContainerNetworking({
    Id: idB, Name: '/beta', State: { Status: 'exited', Running: false },
    Config: { Env: [] },
    HostConfig: { NetworkMode: 'bridge', PortBindings: { '34197/udp': [{ HostIp: '127.0.0.1', HostPort: '34197' }] } },
  });
  // Same port number 34197 but TCP instead of UDP -> NO conflict
  const profTcpSamePort = extractContainerNetworking({
    Id: idC, Name: '/tcp-only', State: { Status: 'running', Running: true },
    Config: { Env: [] },
    HostConfig: { NetworkMode: 'bridge', PortBindings: { '34197/tcp': [{ HostIp: '0.0.0.0', HostPort: '34197' }] } },
    NetworkSettings: { Ports: { '34197/tcp': [{ HostIp: '0.0.0.0', HostPort: '34197' }] } },
  });

  const map1 = new Map([[idA, profA], [idB, profB], [idC, profTcpSamePort]]);
  const containers1 = [{ Id: idA }, { Id: idB }, { Id: idC }];
  const conflictsA = detectPortConflicts(profA, containers1, map1);
  assert.equal(conflictsA.length, 1);
  assert.equal(conflictsA[0].otherContainerId, idB);
  assert.equal(conflictsA[0].protocol, 'udp');
  assert.equal(conflictsA[0].hostPort, 34197);

  // 2. Host network vs host network (default 34197/udp + 27015/tcp conflict)
  const hostDefaultA = extractContainerNetworking({
    Id: idA, Name: '/host-a', State: { Status: 'running', Running: true },
    Config: { Env: [] },
    HostConfig: { NetworkMode: 'host', PortBindings: null },
  });
  const hostDefaultB = extractContainerNetworking({
    Id: idB, Name: '/host-b', State: { Status: 'exited', Running: false },
    Config: { Env: [] },
    HostConfig: { NetworkMode: 'host', PortBindings: null },
  });
  const hostDistinctC = extractContainerNetworking({
    Id: idC, Name: '/host-c', State: { Status: 'running', Running: true },
    Config: { Env: ['PORT=34197', 'BIND=0.0.0.0:34200', 'RCON_PORT=27020'] },
    HostConfig: { NetworkMode: 'host', PortBindings: null },
  });
  assert.equal(hostDistinctC.gamePort, 34200, 'BIND port overrides PORT');
  const mapHost = new Map([[idA, hostDefaultA], [idB, hostDefaultB], [idC, hostDistinctC]]);
  const hostConflictsA = detectPortConflicts(hostDefaultA, [{ Id: idA }, { Id: idB }, { Id: idC }], mapHost);
  assert.equal(hostConflictsA.length, 2); // 34197/udp and 27015/tcp with host-b, none with host-c
  assert.ok(hostConflictsA.every((c) => c.otherContainerId === idB && c.scope === 'host-network'));
  assert.deepEqual(detectPortConflicts(hostDistinctC, [{ Id: idA }, { Id: idB }, { Id: idC }], mapHost), []);

  // 3. Host network vs bridge published port (including non-Factorio container)
  const nonFactorioContainer = {
    Id: idNonFactorio,
    Names: ['/proxy-udp'],
    State: 'running',
    HostConfig: { NetworkMode: 'bridge' },
    Ports: [{ IP: '0.0.0.0', PublicPort: 34200, PrivatePort: 34200, Type: 'udp' }],
  };
  const hostVsBridge = detectPortConflicts(hostDistinctC, [{ Id: idC }, nonFactorioContainer], new Map([[idC, hostDistinctC]]));
  assert.equal(hostVsBridge.length, 1);
  assert.equal(hostVsBridge[0].otherContainerId, idNonFactorio);
  assert.equal(hostVsBridge[0].hostPort, 34200);
  assert.equal(hostVsBridge[0].protocol, 'udp');
  assert.equal(hostVsBridge[0].scope, 'host-network');

  // 4. Ephemeral host port does not conflict while stopped, warns about ephemeral port
  const ephemeralProf = extractContainerNetworking({
    Id: idA, Name: '/ephemeral', State: { Status: 'exited', Running: false },
    Config: { Env: [] },
    HostConfig: { NetworkMode: 'bridge', PortBindings: { '34197/udp': [{ HostIp: '', HostPort: '' }] } },
  });
  const ephemeralNet = buildServerNetworking({ id: idA, name: 'ephemeral', state: 'exited' }, [{ Id: idA }, { Id: idB }], new Map([[idA, ephemeralProf], [idB, profB]]));
  assert.deepEqual(ephemeralNet.conflicts, []);
  assert.ok(ephemeralNet.warnings.some((w) => /ephemeral/i.test(w)));
});

test('unit: RCON privacy flags non-loopback and host-network exposure while allowing loopback-only', () => {
  const id = '9'.repeat(64);
  const exposedBridge = extractContainerNetworking({
    Id: id, Name: '/rcon-open', State: { Status: 'running', Running: true },
    Config: { Env: ['RCON_PORT=27015', 'RCON_PASSWORD=never-show-this'] },
    HostConfig: {
      NetworkMode: 'bridge',
      PortBindings: {
        '34197/udp': [{ HostIp: '0.0.0.0', HostPort: '34197' }],
        '27015/tcp': [{ HostIp: '0.0.0.0', HostPort: '27015' }],
      },
    },
    NetworkSettings: {
      Ports: {
        '34197/udp': [{ HostIp: '0.0.0.0', HostPort: '34197' }],
        '27015/tcp': [{ HostIp: '0.0.0.0', HostPort: '27015' }],
      },
    },
  });
  const netOpen = buildServerNetworking({ id, name: 'rcon-open', state: 'running' }, [], new Map([[id, exposedBridge]]));
  assert.equal(netOpen.rcon.exposed, true);
  assert.equal(netOpen.rcon.privateOnly, false);
  assert.ok(netOpen.rcon.warnings.some((w) => /non-loopback/.test(w)));
  assert.doesNotMatch(JSON.stringify(netOpen), /never-show-this/);

  const hostExposed = extractContainerNetworking({
    Id: id, Name: '/rcon-host', State: { Status: 'running', Running: true },
    Config: { Env: ['RCON_PORT=27015'] },
    HostConfig: { NetworkMode: 'host', PortBindings: null },
  });
  const netHostOpen = buildServerNetworking({ id, name: 'rcon-host', state: 'running' }, [], new Map([[id, hostExposed]]));
  assert.equal(netHostOpen.rcon.exposed, true);
  assert.ok(netHostOpen.rcon.warnings.some((w) => /Host network mode exposes RCON/.test(w)));

  const hostLoopbackRcon = extractContainerNetworking({
    Id: id, Name: '/rcon-host-lo', State: { Status: 'running', Running: true },
    Config: { Env: [], Cmd: ['--rcon-bind', '127.0.0.1:27015'] },
    HostConfig: { NetworkMode: 'host', PortBindings: null },
  });
  const netHostPrivate = buildServerNetworking({ id, name: 'rcon-host-lo', state: 'running' }, [], new Map([[id, hostLoopbackRcon]]));
  assert.equal(netHostPrivate.rcon.exposed, false);
  assert.equal(netHostPrivate.rcon.privateOnly, true);
});

test('two isolated adopted servers remain independent across saves, backups, config, retention, and lifecycle locks', { skip: process.getuid() === 0 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-multi-'));
  const view = join(directory, 'view');
  await mkdir(view, { mode: 0o700 });
  for (const name of ['alpha', 'beta']) {
    await mkdir(join(view, name, 'saves'), { recursive: true });
    await mkdir(join(view, name, 'config'), { recursive: true });
    await mkdir(join(view, name, 'mods'), { recursive: true });
    await writeFile(join(view, name, 'saves', `${name}-world.zip`), makeZipBuffer(`${name}.dat`, `save-${name}`));
    await writeFile(join(view, name, 'config', 'server-settings.json'), JSON.stringify({ name: `Server ${name}`, game_password: `secret-${name}` }));
    await writeFile(join(view, name, 'mods', 'mod-list.json'), JSON.stringify({ mods: [{ name: 'base', enabled: true }] }));
  }

  const alphaId = 'a'.repeat(64);
  const betaId = 'b'.repeat(64);
  const selfId = 'f'.repeat(12);
  const managerId = 'f'.repeat(64);
  const socketPath = join(directory, 'docker.sock');

  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };
  const alphaMount = { Type: 'bind', Source: '/host-data/alpha', Destination: '/factorio', RW: true };
  const betaMount = { Type: 'bind', Source: '/host-data/beta', Destination: '/factorio', RW: true };

  const baseEnv = [
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'SAVES=/factorio/saves',
    'CONFIG=/factorio/config',
    'MODS=/factorio/mods',
    'SCENARIOS=/factorio/scenarios',
    'SCRIPTOUTPUT=/factorio/script-output',
  ];

  const state = {
    alpha: {
      status: 'exited', startedAt: 'a-0', starts: 0,
      portBindings: {
        '34197/udp': [{ HostIp: '0.0.0.0', HostPort: '34197' }],
        '27015/tcp': [{ HostIp: '127.0.0.1', HostPort: '27015' }],
      },
      gate: null,
    },
    beta: {
      status: 'exited', startedAt: 'b-0', starts: 0,
      portBindings: {
        '34197/udp': [{ HostIp: '0.0.0.0', HostPort: '34198' }],
        '27015/tcp': [{ HostIp: '127.0.0.1', HostPort: '27016' }],
      },
      gate: null,
    },
  };

  const docker = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/info') return res.end(JSON.stringify({ OSType: 'linux', SecurityOptions: [] }));
    if (req.url === '/containers/json?all=1') {
      return res.end(JSON.stringify([
        { Id: alphaId, Names: ['/alpha'], Image: 'factoriotools/factorio:2.1.24', State: state.alpha.status, Ports: [], Mounts: [alphaMount] },
        { Id: betaId, Names: ['/beta'], Image: 'factoriotools/factorio:2.1.24', State: state.beta.status, Ports: [], Mounts: [betaMount] },
        { Id: managerId, Names: ['/manager'], Image: 'manager', State: 'running', Ports: [], Mounts: [managerMount] },
      ]));
    }
    if (req.url === `/containers/${selfId}/json`) {
      return res.end(JSON.stringify({ Id: managerId, Config: { Hostname: selfId }, HostConfig: { NetworkMode: 'bridge', PortBindings: null }, Mounts: [managerMount] }));
    }
    const match = /^\/containers\/([a-f0-9]{64})\/(json|start|stop)/.exec(req.url ?? '');
    if (match) {
      const key = match[1] === alphaId ? 'alpha' : match[1] === betaId ? 'beta' : null;
      if (!key) { res.writeHead(404); return res.end(); }
      const entry = state[key];
      if (match[2] === 'json') {
        const running = entry.status === 'running';
        return res.end(JSON.stringify({
          Id: match[1],
          Name: `/${key}`,
          Image: `sha256:${'1'.repeat(64)}`,
          State: { Status: entry.status, Running: running, ExitCode: 0, StartedAt: entry.startedAt, FinishedAt: 'f' },
          Config: {
            Image: 'factoriotools/factorio:2.1.24',
            Labels: { 'factorio.version': '2.1.24' },
            Entrypoint: ['/docker-entrypoint.sh'],
            Cmd: null,
            Env: [...baseEnv, `TOKEN=secret-token-${key}`],
          },
          HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: entry.portBindings },
          NetworkSettings: { Ports: running ? entry.portBindings : {} },
          Mounts: [key === 'alpha' ? alphaMount : betaMount],
        }));
      }
      if (req.method === 'POST') {
        if (entry.gate) await entry.gate;
        entry.status = match[2] === 'start' ? 'running' : 'exited';
        if (match[2] === 'start') entry.startedAt = `${key}-${++entry.starts}`;
        res.writeHead(204);
        return res.end();
      }
    }
    res.writeHead(404);
    res.end();
  });

  await listen(docker, socketPath);
  const app = createApp({
    dockerSocketPath: socketPath,
    stateFilePath: join(directory, 'state.json'),
    dataView: view,
    selfId,
    readMountInfo: async () => `1 0 0:1 / ${view} rw - ext4 /dev/test rw\n`,
    settleMs: 0,
    stopTimeoutSeconds: 1,
    requestMarginMs: 1000,
  });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await close(docker);
    await rm(directory, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${app.address().port}`;
  const getServers = async () => (await (await fetch(`${base}/api/servers`)).json()).servers;
  const byId = async (id) => (await getServers()).find((s) => s.id === id);

  // Adopt both servers independently
  assert.equal((await fetch(`${base}/api/servers/${alphaId}/adopt`, { method: 'POST' })).status, 201);
  assert.equal((await fetch(`${base}/api/servers/${betaId}/adopt`, { method: 'POST' })).status, 201);

  const [alpha, beta] = await Promise.all([byId(alphaId), byId(betaId)]);
  assert.equal(alpha.ownership.status, 'verified');
  assert.equal(beta.ownership.status, 'verified');
  assert.deepEqual(alpha.networking.conflicts, []);
  assert.deepEqual(beta.networking.conflicts, []);
  assert.equal(alpha.networking.rcon.privateOnly, true);
  assert.equal(beta.networking.rcon.privateOnly, true);
  assert.equal(alpha.managementBlocked, false);
  assert.equal(beta.managementBlocked, false);

  // Independent save listings
  const savesA = await (await fetch(`${base}/api/servers/${alphaId}/saves`)).json();
  const savesB = await (await fetch(`${base}/api/servers/${betaId}/saves`)).json();
  assert.deepEqual(savesA.saves.map((s) => s.name), ['alpha-world.zip']);
  assert.deepEqual(savesB.saves.map((s) => s.name), ['beta-world.zip']);

  // Independent retention policies
  assert.equal((await fetch(`${base}/api/servers/${alphaId}/retention`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keepAllMinutes: 10, hourly: 2, daily: 1, weekly: 0, monthly: 0, lowDiskBytes: 0 }),
  })).status, 200);
  const retA = await (await fetch(`${base}/api/servers/${alphaId}/retention`)).json();
  const retB = await (await fetch(`${base}/api/servers/${betaId}/retention`)).json();
  assert.equal(retA.policy.keepAllMinutes, 10);
  assert.equal(retB.policy.keepAllMinutes, 60); // default untouched

  // Independent backups
  const bkpA = await fetch(`${base}/api/servers/${alphaId}/operations/backup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: alpha.lifecycle.backup.token }),
  });
  assert.equal(bkpA.status, 202);
  while ((await byId(alphaId)).operation?.status === 'running') await new Promise((r) => setTimeout(r, 10));
  assert.equal((await byId(alphaId)).operation.status, 'succeeded');
  assert.equal((await (await fetch(`${base}/api/servers/${alphaId}/backups`)).json()).backups.length, 1);
  assert.equal((await (await fetch(`${base}/api/servers/${betaId}/backups`)).json()).backups.length, 0);

  // Independent per-server lifecycle locks: gate alpha start, verify beta can start & stop while alpha is running
  let releaseAlpha;
  state.alpha.gate = new Promise((resolve) => { releaseAlpha = resolve; });
  const freshA = await byId(alphaId);
  const freshB = await byId(betaId);

  const startA = await fetch(`${base}/api/servers/${alphaId}/operations/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: freshA.lifecycle.actions.start.token }),
  });
  assert.equal(startA.status, 202);

  // Concurrent request on alpha is rejected (409)
  const dupA = await fetch(`${base}/api/servers/${alphaId}/operations/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: freshA.lifecycle.actions.start.token }),
  });
  assert.equal(dupA.status, 409);

  // Beta starts independently while alpha is still gated
  const startB = await fetch(`${base}/api/servers/${betaId}/operations/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: freshB.lifecycle.actions.start.token }),
  });
  assert.equal(startB.status, 202);
  while ((await byId(betaId)).operation?.status === 'running') await new Promise((r) => setTimeout(r, 10));
  const runningB = await byId(betaId);
  assert.equal(runningB.state, 'running');
  assert.equal(runningB.networking.published.length, 2);

  releaseAlpha();
  while ((await byId(alphaId)).operation?.status === 'running') await new Promise((r) => setTimeout(r, 10));
  const runningA = await byId(alphaId);
  assert.equal(runningA.state, 'running');
  assert.equal(runningA.networking.published.length, 2);
});

test('blocks adoption, drift review, start and restart on UDP/TCP port conflicts while keeping stop available', { skip: process.getuid() === 0 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-port-conflict-'));
  const view = join(directory, 'view');
  await mkdir(view, { mode: 0o700 });
  await mkdir(join(view, 'srv-a'));
  await mkdir(join(view, 'srv-b'));

  const idA = '1'.repeat(64);
  const idB = '2'.repeat(64);
  const selfId = 'e'.repeat(12);
  const managerId = 'e'.repeat(64);
  const socketPath = join(directory, 'docker.sock');

  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };
  const mountA = { Type: 'bind', Source: '/host-data/srv-a', Destination: '/factorio', RW: true };
  const mountB = { Type: 'bind', Source: '/host-data/srv-b', Destination: '/factorio', RW: true };

  let statusA = 'exited';
  let portA = '34197';
  let portB = '34197'; // Initially conflicts with A!
  let modeB = 'bridge';
  let extraContainers = [];

  const docker = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/info') return res.end(JSON.stringify({ OSType: 'linux', SecurityOptions: [] }));
    if (req.url === '/containers/json?all=1') {
      return res.end(JSON.stringify([
        { Id: idA, Names: ['/srv-a'], Image: 'factoriotools/factorio:2.1.24', State: statusA, Ports: [], Mounts: [mountA] },
        { Id: idB, Names: ['/srv-b'], Image: 'factoriotools/factorio:2.1.24', State: 'exited', Ports: [], Mounts: [mountB] },
        { Id: managerId, Names: ['/manager'], Image: 'manager', State: 'running', Ports: [], Mounts: [managerMount] },
        ...extraContainers,
      ]));
    }
    if (req.url === `/containers/${selfId}/json`) {
      return res.end(JSON.stringify({ Id: managerId, Config: { Hostname: selfId }, HostConfig: { NetworkMode: 'bridge', PortBindings: null }, Mounts: [managerMount] }));
    }
    if (req.url === `/containers/${idA}/json`) {
      const running = statusA === 'running';
      const bindings = { '34197/udp': [{ HostIp: '0.0.0.0', HostPort: portA }] };
      return res.end(JSON.stringify({
        Id: idA, Name: '/srv-a', Image: `sha256:${'a'.repeat(64)}`,
        State: { Status: statusA, Running: running, ExitCode: 0, StartedAt: 's1', FinishedAt: 'f1' },
        Config: { Image: 'factoriotools/factorio:2.1.24', Labels: {}, Env: ['RCON_PASSWORD=hidden-rcon-pw'] },
        HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: bindings },
        NetworkSettings: { Ports: running ? bindings : {} },
        Mounts: [mountA],
      }));
    }
    if (req.url === `/containers/${idB}/json`) {
      const bindings = modeB === 'host' ? null : { '34197/udp': [{ HostIp: '127.0.0.1', HostPort: portB }] };
      return res.end(JSON.stringify({
        Id: idB, Name: '/srv-b', Image: `sha256:${'a'.repeat(64)}`,
        State: { Status: 'exited', Running: false, ExitCode: 0, StartedAt: 's2', FinishedAt: 'f2' },
        Config: { Image: 'factoriotools/factorio:2.1.24', Labels: {}, Env: modeB === 'host' ? [`PORT=${portB}`] : [] },
        HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: modeB, PortBindings: bindings },
        NetworkSettings: { Ports: {} },
        Mounts: [mountB],
      }));
    }
    if (req.method === 'POST' && req.url === `/containers/${idA}/start`) {
      statusA = 'running';
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'POST' && req.url?.startsWith(`/containers/${idA}/stop`)) {
      statusA = 'exited';
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await listen(docker, socketPath);
  const app = createApp({
    dockerSocketPath: socketPath,
    stateFilePath: join(directory, 'state.json'),
    dataView: view,
    selfId,
    readMountInfo: async () => `1 0 0:1 / ${view} rw - ext4 /dev/test rw\n`,
    settleMs: 0,
    stopTimeoutSeconds: 1,
    requestMarginMs: 1000,
  });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await close(docker);
    await rm(directory, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${app.address().port}`;
  const getA = async () => (await (await fetch(`${base}/api/servers`)).json()).servers.find((s) => s.id === idA);

  // 1. Adoption is blocked (409) while port 34197/udp conflicts with srv-b
  const blockedAdopt = await fetch(`${base}/api/servers/${idA}/adopt`, { method: 'POST' });
  assert.equal(blockedAdopt.status, 409);
  assert.match((await blockedAdopt.json()).error, /Port conflict/);

  // 2. Resolve port conflict on srv-b -> adoption succeeds
  portB = '34198';
  assert.equal((await fetch(`${base}/api/servers/${idA}/adopt`, { method: 'POST' })).status, 201);

  // 3. Re-introduce conflict via host-network srv-b using PORT=34197
  modeB = 'host';
  portB = '34197';
  let srvA = await getA();
  assert.equal(srvA.networking.conflicts.length, 1);
  assert.equal(srvA.networking.conflicts[0].scope, 'host-network');
  assert.equal(srvA.managementBlocked, true);
  assert.equal(srvA.lifecycle.actions.start.available, false);
  assert.match(srvA.lifecycle.actions.start.reason, /Port conflict/);

  // 4. While running with a port conflict, restart is blocked but stop remains available
  statusA = 'running';
  srvA = await getA();
  assert.equal(srvA.lifecycle.actions.restart.available, false);
  assert.equal(srvA.lifecycle.actions.stop.available, true);
  const stopRes = await fetch(`${base}/api/servers/${idA}/operations/stop`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: srvA.lifecycle.actions.stop.token, confirm: true }),
  });
  assert.equal(stopRes.status, 202);
  while ((await getA()).operation?.status === 'running') await new Promise((r) => setTimeout(r, 10));
  assert.equal((await getA()).state, 'exited');

  // 5. Drift review is blocked when a port conflict exists (reviewToken is null)
  portA = '34199';
  extraContainers = [{
    Id: '3'.repeat(64),
    Names: ['/other-udp'],
    Image: 'unrelated:latest',
    State: 'running',
    HostConfig: { NetworkMode: 'bridge' },
    Ports: [{ IP: '0.0.0.0', PublicPort: 34199, PrivatePort: 34199, Type: 'udp' }],
    Mounts: [],
  }];
  srvA = await getA();
  assert.ok(srvA.drift.some((d) => d.field === 'portBindings'));
  assert.equal(srvA.networking.conflicts.length, 1);
  assert.equal(srvA.reviewToken, null);

  // 6. Remove conflicting non-Factorio container -> review and start succeed, and no RCON password leaks
  extraContainers = [];
  srvA = await getA();
  assert.equal(srvA.networking.conflicts.length, 0);
  assert.ok(srvA.reviewToken);
  assert.equal((await fetch(`${base}/api/servers/${idA}/review/${srvA.reviewToken}`, { method: 'POST' })).status, 200);
  srvA = await getA();
  assert.doesNotMatch(JSON.stringify(srvA), /hidden-rcon-pw/);
  assert.equal(srvA.lifecycle.actions.start.available, true);
  const startRes = await fetch(`${base}/api/servers/${idA}/operations/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: srvA.lifecycle.actions.start.token }),
  });
  assert.equal(startRes.status, 202);
  while ((await getA()).operation?.status === 'running') await new Promise((r) => setTimeout(r, 10));
  assert.equal((await getA()).state, 'running');
});

test('unit: advertised-endpoint accepts SRV FQDN and direct host:port, rejects invalid, and builds localEndpoints from dockerHost', () => {
  const id = '2'.repeat(64);
  const srvDetails = {
    Id: id,
    Name: '/factorio-1',
    State: { Status: 'running', Running: true },
    Config: {
      Env: [],
      Cmd: null,
      Labels: {
        'factorio-docker-manager.advertised-endpoint': 'factorio-1.kriegelfam.dynv6.net',
      },
    },
    HostConfig: {
      NetworkMode: 'bridge',
      PortBindings: { '34197/udp': [{ HostIp: '0.0.0.0', HostPort: '34198' }] },
    },
    NetworkSettings: {
      Ports: { '34197/udp': [{ HostIp: '0.0.0.0', HostPort: '34198' }] },
    },
  };
  const srvNet = buildServerNetworking(
    { id, name: 'factorio-1', state: 'running' },
    [],
    new Map([[id, extractContainerNetworking(srvDetails)]]),
    { dockerHost: { hostname: 'josef-rp4', ip: '192.168.50.24' } },
  );
  assert.equal(srvNet.advertised.status, 'declared');
  assert.equal(srvNet.advertised.endpoints[0].address, 'factorio-1.kriegelfam.dynv6.net');
  assert.equal(srvNet.advertised.endpoints[0].hasPort, false);
  assert.equal(srvNet.advertised.endpoints[0].usesSrv, true);
  assert.deepEqual(
    srvNet.localEndpoints.map((ep) => ep.address),
    ['192.168.50.24:34198', 'josef-rp4:34198'],
  );

  const directDetails = {
    ...srvDetails,
    Config: {
      ...srvDetails.Config,
      Labels: { 'factorio-docker-manager.advertised-endpoint': 'kriegelfam.dynv6.net:34197' },
    },
    HostConfig: {
      NetworkMode: 'bridge',
      PortBindings: { '34197/udp': [{ HostIp: '192.168.50.24', HostPort: '34197' }] },
    },
    NetworkSettings: {
      Ports: { '34197/udp': [{ HostIp: '192.168.50.24', HostPort: '34197' }] },
    },
  };
  const directNet = buildServerNetworking(
    { id, name: 'factorio-1', state: 'running' },
    [],
    new Map([[id, extractContainerNetworking(directDetails)]]),
    { dockerHost: { hostname: 'josef-rp4', ip: '192.168.50.24' } },
  );
  assert.equal(directNet.advertised.endpoints[0].address, 'kriegelfam.dynv6.net:34197');
  assert.equal(directNet.advertised.endpoints[0].hasPort, true);
  assert.equal(directNet.advertised.endpoints[0].usesSrv, false);
  assert.deepEqual(directNet.localEndpoints.map((ep) => ep.address), ['192.168.50.24:34197']);

  for (const invalid of ['http://bad', 'host:99999', 'bad host', 'a/b']) {
    const invalidNet = extractContainerNetworking({
      ...srvDetails,
      Config: { ...srvDetails.Config, Labels: { 'factorio-docker-manager.advertised-endpoint': invalid } },
    });
    assert.equal(invalidNet.advertised.status, 'unknown');
    assert.deepEqual(invalidNet.advertised.endpoints, []);
  }
});
