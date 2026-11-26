import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { hashPassword } from '../src/security.js';
import {
  assertPrivateRconHost,
  decodeRconPackets,
  encodeRconPacket,
  isPrivateRconHost,
  parsePlayersOnlineResponse,
  resolveRconTargetsFromDetails,
  runRconCommand,
  runRconStatus,
  sanitizeRconAnnouncement,
} from '../src/rcon.js';

const serverId = 'a'.repeat(64);
const selfId = 'b'.repeat(12);
const managerId = 'b'.repeat(64);

const listen = (server, ...args) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(...args, resolve);
});
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });

function startMockRconServer({ password = 'super-secret-rcon-password', onCommand = null, hang = false } = {}) {
  const receivedCommands = [];
  const tcpServer = createTcpServer((socket) => {
    let buffer = Buffer.alloc(0);
    let authenticated = false;
    socket.on('data', (chunk) => {
      if (hang) return;
      buffer = Buffer.concat([buffer, chunk]);
      const { packets, remaining } = decodeRconPackets(buffer);
      buffer = remaining;
      for (const pkt of packets) {
        if (pkt.type === 3) {
          // SERVERDATA_AUTH
          if (pkt.body === password) {
            authenticated = true;
            // Mimic Source RCON sending empty RESPONSE_VALUE then AUTH_RESPONSE
            socket.write(encodeRconPacket(pkt.id, 0, ''));
            socket.write(encodeRconPacket(pkt.id, 2, ''));
          } else {
            authenticated = false;
            socket.write(encodeRconPacket(pkt.id, 0, ''));
            socket.write(encodeRconPacket(-1, 2, ''));
          }
        } else if (pkt.type === 2) {
          // SERVERDATA_EXECCOMMAND
          if (!authenticated) {
            socket.destroy();
            return;
          }
          receivedCommands.push(pkt.body);
          const reply = onCommand ? onCommand(pkt.body) : '';
          socket.write(encodeRconPacket(pkt.id, 0, reply));
        }
      }
    });
  });
  return { tcpServer, receivedCommands };
}

test('RCON private-address enforcement and packet/parser helpers', () => {
  assert.equal(isPrivateRconHost('127.0.0.1'), true);
  assert.equal(isPrivateRconHost('127.0.1.1'), true);
  assert.equal(isPrivateRconHost('::1'), true);
  assert.equal(isPrivateRconHost('[::1]'), true);
  assert.equal(isPrivateRconHost('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateRconHost('10.1.2.3'), true);
  assert.equal(isPrivateRconHost('172.17.0.2'), true);
  assert.equal(isPrivateRconHost('172.31.255.254'), true);
  assert.equal(isPrivateRconHost('192.168.10.20'), true);
  assert.equal(isPrivateRconHost('fd00::10'), true);

  for (const disallowed of [
    '8.8.8.8',
    '1.1.1.1',
    '203.0.113.5',
    '172.15.0.1',
    '172.32.0.1',
    '169.254.169.254',
    '0.0.0.0',
    '::',
    '2606:4700:4700::1111',
    'example.com',
    'localhost',
    '',
    null,
  ]) {
    assert.equal(isPrivateRconHost(disallowed), false, `Expected ${disallowed} to be rejected`);
    assert.throws(() => assertPrivateRconHost(disallowed), /not a permitted loopback or private/);
  }

  assert.deepEqual(parsePlayersOnlineResponse('Online players (0):\n'), { onlineCount: 0, players: [] });
  assert.deepEqual(
    parsePlayersOnlineResponse('Online players (2):\n  Alice (online)\n  Bob (online)\n'),
    { onlineCount: 2, players: ['Alice', 'Bob'] },
  );

  assert.deepEqual(sanitizeRconAnnouncement('  Restarting in 5 minutes  '), {
    displayMessage: 'Restarting in 5 minutes',
    wireMessage: '[Manager] Restarting in 5 minutes',
  });
  assert.throws(() => sanitizeRconAnnouncement(''), /between 1 and 200/);
  assert.throws(() => sanitizeRconAnnouncement('a'.repeat(201)), /between 1 and 200/);
  assert.throws(() => sanitizeRconAnnouncement('hello\n/c game.quit()'), /control characters/);
  assert.throws(() => sanitizeRconAnnouncement('hello\rworld'), /control characters/);
  assert.throws(() => sanitizeRconAnnouncement('hello\x00world'), /control characters/);
  assert.throws(() => sanitizeRconAnnouncement('/c game.print("pwn")'), /cannot start with "\/"/);
  assert.throws(() => sanitizeRconAnnouncement('  /server-save'), /cannot start with "\/"/);

  // resolveRconTargetsFromDetails ignores public HostIp and only includes loopback/private targets
  const targets = resolveRconTargetsFromDetails({
    State: { Running: true },
    Config: { Env: ['RCON_PORT=27020'], Cmd: null, Labels: {} },
    HostConfig: { NetworkMode: 'bridge', PortBindings: {} },
    NetworkSettings: {
      Ports: {
        '27020/tcp': [
          { HostIp: '203.0.113.10', HostPort: '27020' },
          { HostIp: '127.0.0.1', HostPort: '27021' },
        ],
      },
      Networks: {
        publicish: { IPAddress: '8.8.8.8' },
        internal_net: { IPAddress: '172.18.0.4' },
      },
    },
  });
  assert.deepEqual(targets, [
    { host: '127.0.0.1', port: 27021, source: 'loopback-published' },
    { host: '172.18.0.4', port: 27020, source: 'docker-network' },
  ]);
});

test('RCON client enforces auth, timeouts, and private targets without leaking passwords', async (t) => {
  const password = 'my-private-rcon-secret-123';
  const mock = startMockRconServer({
    password,
    onCommand: (cmd) => {
      if (cmd === '/players online') return 'Online players (2):\n  Alice (online)\n  Bob (online)\n';
      if (cmd === '/time') return '1 hour, 20 minutes and 5 seconds\n';
      if (cmd === '/server-save') return 'Saving map to /factorio/saves/world.zip...\n';
      return '';
    },
  });
  await listen(mock.tcpServer, 0, '127.0.0.1');
  const rconPort = mock.tcpServer.address().port;

  const hanging = startMockRconServer({ password, hang: true });
  await listen(hanging.tcpServer, 0, '127.0.0.1');
  const hangPort = hanging.tcpServer.address().port;

  t.after(async () => {
    await close(mock.tcpServer);
    await close(hanging.tcpServer);
  });

  const status = await runRconStatus({
    targets: [{ host: '127.0.0.1', port: rconPort }],
    password,
    timeoutMs: 1500,
  });
  assert.deepEqual(status, {
    onlineCount: 2,
    players: ['Alice', 'Bob'],
    uptimeText: '1 hour, 20 minutes and 5 seconds',
  });

  const saveReply = await runRconCommand({
    targets: [{ host: '127.0.0.1', port: rconPort }],
    password,
    command: '/server-save',
    timeoutMs: 1500,
  });
  assert.match(saveReply, /Saving map/);

  await assert.rejects(
    runRconStatus({ targets: [{ host: '127.0.0.1', port: rconPort }], password: 'wrong-password', timeoutMs: 1500 }),
    (err) => {
      assert.match(err.message, /authentication failed/i);
      assert.doesNotMatch(err.message, /wrong-password|my-private-rcon-secret-123/);
      return true;
    },
  );

  await assert.rejects(
    runRconStatus({ targets: [{ host: '127.0.0.1', port: hangPort }], password, timeoutMs: 120 }),
    /timed out/i,
  );

  await assert.rejects(
    runRconCommand({ targets: [{ host: '8.8.8.8', port: 27015 }], password, command: '/players online', timeoutMs: 500 }),
    /not a permitted loopback or private/i,
  );
});

test('RCON HTTP endpoints respect opt-in, auth/CSRF, audit logging, and never leak rconpw', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factorio-rcon-api-'));
  const view = join(dir, 'view');
  await mkdir(view, { mode: 0o700 });
  const world = join(view, 'world');
  await mkdir(join(world, 'saves'), { recursive: true });
  await mkdir(join(world, 'config'), { recursive: true });
  const rconSecret = 'ULTRA_SECRET_RCON_PW_98765';
  await writeFile(join(world, 'config', 'rconpw'), `${rconSecret}\n`, { mode: 0o600 });

  let onlineText = 'Online players (0):\n';
  const mock = startMockRconServer({
    password: rconSecret,
    onCommand: (cmd) => {
      if (cmd === '/players online') return onlineText;
      if (cmd === '/time') return '42 minutes and 10 seconds\n';
      if (cmd === '/server-save') return 'Saving map...\n';
      return '';
    },
  });
  await listen(mock.tcpServer, 0, '127.0.0.1');
  const rconPort = mock.tcpServer.address().port;

  let running = true;
  const socketPath = join(dir, 'docker.sock');
  const bindMount = { Type: 'bind', Source: '/host-data/world', Destination: '/factorio', RW: true };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };

  const docker = createHttpServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/info') {
      response.end(JSON.stringify({ OSType: 'linux', SecurityOptions: [] }));
    } else if (request.url === '/containers/json?all=1') {
      response.end(JSON.stringify([
        { Id: serverId, Image: 'factoriotools/factorio:2.1.24', Ports: [], Mounts: [bindMount] },
        { Id: managerId, Image: 'manager', Mounts: [managerMount] },
      ]));
    } else if (request.url === `/containers/${serverId}/json`) {
      response.end(JSON.stringify({
        Id: serverId,
        Name: '/world',
        Image: 'sha256:' + '1'.repeat(64),
        State: {
          Status: running ? 'running' : 'exited',
          Running: running,
          ExitCode: running ? 0 : 0,
          StartedAt: 'start-1',
          FinishedAt: running ? '' : 'finish-1',
        },
        Config: {
          Image: 'factoriotools/factorio:2.1.24',
          Env: [`RCON_PORT=${rconPort}`],
          Entrypoint: ['/docker-entrypoint.sh'],
          Cmd: null,
        },
        HostConfig: {
          RestartPolicy: { Name: 'no' },
          NetworkMode: 'bridge',
          PortBindings: { [`${rconPort}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(rconPort) }] },
        },
        NetworkSettings: {
          Ports: running ? { [`${rconPort}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(rconPort) }] } : {},
          Networks: {},
        },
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

  const authHash = hashPassword('operator-pass-123');
  const readMountInfo = async () => `1 0 0:1 / ${view} rw - ext4 /dev/test rw\n`;

  const disabledApp = createApp({
    dockerSocketPath: socketPath,
    stateFilePath: join(dir, 'disabled-reg.json'),
    dataView: view,
    selfId,
    readMountInfo,
    rconEnabled: false,
  });
  await listen(disabledApp, 0, '127.0.0.1');

  const app = createApp({
    dockerSocketPath: socketPath,
    stateFilePath: join(dir, 'reg.json'),
    dataView: view,
    selfId,
    readMountInfo,
    rconEnabled: true,
    rconTimeoutMs: 2000,
    auth: { required: true, passwordHash: authHash },
  });
  await listen(app, 0, '127.0.0.1');

  t.after(async () => {
    await close(disabledApp);
    await close(app);
    await close(docker);
    await close(mock.tcpServer);
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Disabled by default when rconEnabled is false
  const disabledBase = `http://127.0.0.1:${disabledApp.address().port}`;
  assert.equal((await fetch(`${disabledBase}/api/servers/${serverId}/adopt`, { method: 'POST' })).status, 201);
  const disabledStatus = await (await fetch(`${disabledBase}/api/servers/${serverId}/rcon/status`)).json();
  assert.equal(disabledStatus.available, false);
  assert.match(disabledStatus.reason, /disabled/i);
  assert.equal((await fetch(`${disabledBase}/api/servers/${serverId}/rcon/save`, { method: 'POST' })).status, 409);

  // 2. Authenticated + CSRF-protected enabled app
  const base = `http://127.0.0.1:${app.address().port}`;
  assert.equal((await fetch(`${base}/api/servers/${serverId}/rcon/status`)).status, 401);

  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'operator-pass-123' }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const { csrfToken } = await loginRes.json();

  const headers = { Cookie: cookie, 'X-CSRF-Token': csrfToken };
  assert.equal((await fetch(`${base}/api/servers/${serverId}/adopt`, { method: 'POST', headers })).status, 201);

  // 0 players online
  let rconRes = await fetch(`${base}/api/servers/${serverId}/rcon/status`, { headers: { Cookie: cookie } });
  assert.equal(rconRes.status, 200);
  let rconData = await rconRes.json();
  assert.equal(rconData.available, true);
  assert.equal(rconData.onlineCount, 0);
  assert.deepEqual(rconData.players, []);
  assert.equal(rconData.uptimeText, '42 minutes and 10 seconds');

  // Multiple players online
  onlineText = 'Online players (2):\n  Alice (online)\n  Bob (online)\n';
  rconData = await (await fetch(`${base}/api/servers/${serverId}/rcon/status`, { headers: { Cookie: cookie } })).json();
  assert.equal(rconData.available, true);
  assert.equal(rconData.onlineCount, 2);
  assert.deepEqual(rconData.players, ['Alice', 'Bob']);

  // CSRF required on RCON mutations
  assert.equal(
    (await fetch(`${base}/api/servers/${serverId}/rcon/save`, { method: 'POST', headers: { Cookie: cookie } })).status,
    403,
  );

  // /server-save
  const saveRes = await fetch(`${base}/api/servers/${serverId}/rcon/save`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(saveRes.status, 200);
  assert.deepEqual(await saveRes.json(), { ok: true, response: 'Saving map...' });
  assert.ok(mock.receivedCommands.includes('/server-save'));

  // Announce sanitization & command injection rejection
  for (const badMsg of ['', 'x'.repeat(201), 'hi\n/c game.quit()', '/c game.print(1)', '  /quit']) {
    const badRes = await fetch(`${base}/api/servers/${serverId}/rcon/announce`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: badMsg }),
    });
    assert.equal(badRes.status, 400);
  }

  const announceRes = await fetch(`${base}/api/servers/${serverId}/rcon/announce`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Restarting in 2 minutes!' }),
  });
  assert.equal(announceRes.status, 200);
  assert.equal((await announceRes.json()).announced, 'Restarting in 2 minutes!');
  assert.ok(mock.receivedCommands.includes('[Manager] Restarting in 2 minutes!'));

  // Stopped server returns available: false cleanly
  running = false;
  const stoppedStatus = await (await fetch(`${base}/api/servers/${serverId}/rcon/status`, {
    headers: { Cookie: cookie },
  })).json();
  assert.equal(stoppedStatus.available, false);
  assert.match(stoppedStatus.reason, /exited/i);

  // Verify audit log entries and zero password leakage anywhere
  const auditData = await (await fetch(`${base}/api/audit`, { headers: { Cookie: cookie } })).json();
  const events = auditData.entries.map((entry) => entry.event);
  assert.ok(events.includes('server.rcon_save'));
  assert.ok(events.includes('server.rcon_announce'));
  const rawAudit = await readFile(join(dir, 'audit.jsonl'), 'utf8');
  assert.doesNotMatch(rawAudit, new RegExp(rconSecret));
  assert.doesNotMatch(JSON.stringify(auditData), new RegExp(rconSecret));
  // Keep permission check quiet in case rconpw mode is inspected
  await chmod(join(world, 'config', 'rconpw'), 0o600);
});
