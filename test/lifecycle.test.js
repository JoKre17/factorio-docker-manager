import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, copyFile, open, readdir, readFile, rename, rm, stat, statfs as readStatfs, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { chmodSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import vm from 'node:vm';
import { createApp } from '../src/server.js';
import { stageUpload } from '../src/uploads.js';

const id = 'a'.repeat(64);
const selfId = 'b'.repeat(12);
const managerId = 'b'.repeat(64);
const secondId = 'c'.repeat(64);

const listen = (server, ...args) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(...args, resolve);
});
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Simulated Docker daemon with one adopted-looking Factorio candidate and verified bind-mount ownership.
async function lab(t, appOptions = {}, { second = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-lifecycle-'));
  const view = join(directory, 'view');
  await mkdir(view, { mode: 0o700 });
  await mkdir(join(view, 'world'));
  if (second) await mkdir(join(view, 'second'));
  const socketPath = join(directory, 'docker.sock');
  const mount = { Type: 'bind', Source: '/host-data/world', Destination: '/factorio', RW: true };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };
  const docker = {
    status: 'exited', exitCode: 0, startedAt: 'start-0', restart: 'no', imageId: 'image-id', starts: 0, calls: [],
    stop: 'ok', start: 'ok', otherMounts: [], gate: null, inspections: 0, archiveFiles: null,
  };
  const buildTar = (filePath, text) => {
    const payload = Buffer.from(text, 'utf8');
    const header = Buffer.alloc(512);
    Buffer.from(filePath.replace(/^\/+/, '').slice(0, 99), 'utf8').copy(header, 0);
    Buffer.from('0000644\0', 'ascii').copy(header, 100);
    Buffer.from('0000000\0', 'ascii').copy(header, 108);
    Buffer.from('0000000\0', 'ascii').copy(header, 116);
    Buffer.from(`${payload.length.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124);
    Buffer.from('00000000000\0', 'ascii').copy(header, 136);
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);
    const padLen = (512 - (payload.length % 512)) % 512;
    return Buffer.concat([header, payload, Buffer.alloc(padLen), Buffer.alloc(1024)]);
  };
  const hooks = {};
  // An optional second adopted server with its own state, started and stopped without any gate.
  const secondMount = { Type: 'bind', Source: '/host-data/second', Destination: '/factorio', RW: true };
  const other = { status: 'exited', startedAt: 'second-0', starts: 0, start: 'ok', calls: [] };
  docker.second = other;
  const daemon = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const { url, method } = request;
    if (docker.archiveFiles && url.startsWith(`/containers/${id}/archive?`)) {
      const requestedPath = new URL(url, 'http://localhost').searchParams.get('path');
      if (requestedPath && Object.hasOwn(docker.archiveFiles, requestedPath)) {
        response.setHeader('Content-Type', 'application/x-tar');
        return response.end(buildTar(requestedPath, docker.archiveFiles[requestedPath]));
      }
    }
    if (second && url.includes(secondId)) {
      if (method === 'POST') {
        other.calls.push(url);
        const action = /^\/containers\/[a-f0-9]{64}\/(start|stop)/.exec(url)?.[1];
        if (!action || (action === 'start' && other.start === 'refuse')) { response.writeHead(action ? 409 : 404); return response.end(); }
        other.status = action === 'start' ? 'running' : 'exited';
        if (action === 'start') other.startedAt = `second-${++other.starts}`;
        response.writeHead(204);
        return response.end();
      }
      return response.end(JSON.stringify({
        Id: secondId, Image: 'image-id', Name: '/second',
        State: { Status: other.status, Running: other.status === 'running', ExitCode: 0, StartedAt: other.startedAt, FinishedAt: 'f' },
        Config: { Image: 'factoriotools/factorio:stable', Entrypoint: ['/docker-entrypoint.sh'], Cmd: null, Env: [] },
        HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null }, Mounts: [secondMount],
      }));
    }
    if (method === 'POST') {
      docker.calls.push(`${url}`);
      const action = /^\/containers\/[a-f0-9]{64}\/(start|stop|restart)/.exec(url)?.[1];
      if (!action) { response.writeHead(404); return response.end(); }
      if (docker.gate) await docker.gate;
      if (docker.stop === 'hang' && action === 'stop') return;
      if (docker.start === 'refuse' && action === 'start') { response.writeHead(409); return response.end(); }
      if (docker.start === 'crash' && action === 'start') {
        docker.status = 'exited';
        docker.exitCode = 1;
        response.writeHead(204);
        return response.end();
      }
      const running = docker.status === 'running';
      if ((action === 'start' && running) || (action === 'stop' && !running)) { response.writeHead(304); return response.end(); }
      if (action === 'stop') {
        docker.onStop?.();
        docker.status = 'exited';
        docker.exitCode = docker.stop === 'kill' ? 137 : 0;
        docker.afterStop?.();
      } else {
        docker.status = 'running';
        docker.startedAt = `start-${++docker.starts}`;
      }
      response.writeHead(204);
      return response.end();
    }
    if (url === '/info') return response.end(JSON.stringify({ OSType: 'linux', SecurityOptions: [] }));
    if (url === '/containers/json?all=1') {
      return response.end(JSON.stringify([
        { Id: id, Image: 'factoriotools/factorio:stable', Ports: [], Mounts: [mount] },
        ...(second ? [{ Id: secondId, Image: 'factoriotools/factorio:stable', Ports: [], Mounts: [secondMount] }] : []),
        { Id: managerId, Image: 'manager', Mounts: [managerMount] }, ...docker.otherMounts,
      ]));
    }
    if (url === `/containers/${id}/json`) {
      docker.onInspect?.(++docker.inspections);
      if (docker.failInspect) { response.writeHead(500); return response.end(); }
      return response.end(JSON.stringify({
        Id: id, Image: docker.imageId, Name: '/world',
        State: { Status: docker.status, Running: docker.status === 'running', ExitCode: docker.exitCode, StartedAt: docker.startedAt, FinishedAt: docker.finishedAt ?? 'f' },
        Config: { Image: 'factoriotools/factorio:stable', Entrypoint: ['/docker-entrypoint.sh'], Cmd: null,
          Env: ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'SAVES=/factorio/saves', 'CONFIG=/factorio/config',
            'MODS=/factorio/mods', 'SCENARIOS=/factorio/scenarios', 'SCRIPTOUTPUT=/factorio/script-output', 'TOKEN=hidden-token', ...(docker.extraEnv ?? [])] },
        HostConfig: { RestartPolicy: { Name: docker.restart }, NetworkMode: 'bridge', PortBindings: null }, Mounts: [mount],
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
    dockerSocketPath: socketPath, stateFilePath: join(directory, 'state.json'), dataView: view, selfId,
    readMountInfo: async () => `1 0 0:1 / ${view} rw - ext4 /dev/test rw\n`,
    settleMs: 0, stopTimeoutSeconds: 1, requestMarginMs: 1000, backupHooks: hooks, ...appOptions,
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
      post: (action, body, headers = {}) => fetch(`${base}/api/servers/${id}/operations/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
      }),
      backup: async function backup() {
        const server = await this.server();
        return this.post('backup', { token: server.lifecycle.backup.token });
      },
      backups: async () => (await fetch(base + '/api/servers/' + id + '/backups')).json(),
      attempt: (action) => fetch(`${base}/api/servers/${id}/operations/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'f'.repeat(64), confirm: true }),
      }),
      async run(action, extra = {}) {
        const server = await this.server();
        const response = await this.post(action, { token: server.lifecycle.actions[action].token, confirm: true, ...extra });
        return { response, body: await response.json() };
      },
      async finished() {
        for (let i = 0; i < 600; i++) {
          const { operation } = await (await fetch(`${base}/api/servers/${id}/operation`)).json();
          if (operation && operation.status !== 'running') return operation;
          await sleep(25);
        }
        throw new Error('operation did not finish');
      },
    };
  };
  t.after(async () => {
    docker.gate = null;
    for (const app of apps) await close(app);
    await close(daemon);
    await sleep(200);
    await rm(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });
  });
  const manager = await launch();
  assert.equal((await fetch(`${manager.base}/api/servers/${id}/adopt`, { method: 'POST' })).status, 201);
  if (second) assert.equal((await fetch(`${manager.base}/api/servers/${secondId}/adopt`, { method: 'POST' })).status, 201);
  return { docker, directory, view, manager, launch, options, hooks };
}

const skip = { skip: process.getuid() === 0 };

test('starts, stops and restarts only an adopted verified container, with confirmation and warnings', skip, async (t) => {
  const { docker, manager } = await lab(t);
  let server = await manager.server();
  assert.equal(server.managementBlocked, false);
  assert.deepEqual(Object.entries(server.lifecycle.actions).map(([name, a]) => [name, a.available]),
    [['start', true], ['stop', false], ['restart', false]]);
  assert.match(server.lifecycle.actions.stop.reason, /running|container is exited/);

  let result = await manager.run('start');
  assert.equal(result.response.status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  assert.deepEqual(docker.calls, [`/containers/${id}/start`]);

  server = await manager.server();
  assert.equal(server.state, 'running');
  assert.equal(server.lifecycle.actions.start.available, false);
  const stopToken = server.lifecycle.actions.stop.token;
  assert.equal((await manager.post('stop', { token: stopToken })).status, 400);
  assert.equal(docker.status, 'running');

  docker.restart = 'unless-stopped';
  server = await manager.server();
  assert.match(server.lifecycle.restartPolicyWarning, /unless-stopped/);
  assert.equal(server.lifecycle.blockedReason, 'The container changed since registration; review the changes before controlling it.');
  docker.restart = 'no';

  result = await manager.run('restart');
  assert.equal(result.response.status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  assert.deepEqual(docker.calls.slice(-2), [`/containers/${id}/stop?t=1`, `/containers/${id}/start`]);
  assert.equal(docker.calls.some((call) => call.includes('/restart')), false);

  await manager.run('stop');
  const operation = await manager.finished();
  assert.equal(operation.status, 'succeeded');
  assert.equal(docker.status, 'exited');
  assert.equal(docker.calls.at(-1), `/containers/${id}/stop?t=1`);
  assert.equal((await manager.server()).operation.status, 'succeeded');
});

test('warns about a restart policy without changing it and rejects unadopted, foreign-origin and malformed requests', skip, async (t) => {
  const { docker, manager } = await lab(t);
  const { token } = (await manager.server()).lifecycle.actions.start;
  assert.equal((await manager.post('start', { token }, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await manager.post('start', { token }, { 'Content-Type': 'text/plain' })).status, 400);
  assert.equal((await manager.post('start', { token: 'nope' })).status, 400);
  const other = await fetch(`${manager.base}/api/servers/${'c'.repeat(64)}/operations/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  });
  assert.equal(other.status, 404);
  assert.equal((await fetch(`${manager.base}/api/servers/${id}/operations/remove`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${manager.base}/api/servers/${id}/operations/start`)).headers.get('allow'), 'POST');
  assert.deepEqual(docker.calls, []);
});

test('serializes operations per server and rejects duplicate or conflicting requests', skip, async (t) => {
  const { docker, manager } = await lab(t, { stopTimeoutSeconds: 5 });
  await manager.run('start');
  await manager.finished();
  let release;
  docker.gate = new Promise((resolve) => { release = resolve; });
  const server = await manager.server();
  const stop = { token: server.lifecycle.actions.stop.token, confirm: true };
  const [first, second] = await Promise.all([manager.post('stop', stop), manager.post('stop', stop)]);
  assert.deepEqual([first.status, second.status].sort(), [202, 409]);
  const restart = await manager.post('restart', { token: server.lifecycle.actions.restart.token, confirm: true });
  assert.equal(restart.status, 409);
  const busy = await manager.server();
  assert.equal(busy.operation.status, 'running');
  assert.equal(busy.managementBlocked, true);
  assert.equal(docker.calls.length, 2);
  release();
  assert.equal((await manager.finished()).status, 'succeeded');
  assert.equal(docker.calls.filter((call) => call.includes('/stop')).length, 1);
});

test('blocks stale, drifted, conflicting and externally changed requests without calling Docker', skip, async (t) => {
  const { docker, manager } = await lab(t);
  const before = await manager.server();
  const token = before.lifecycle.actions.start.token;

  docker.status = 'running';
  docker.startedAt = 'external';
  assert.equal((await manager.post('start', { token })).status, 409);
  docker.status = 'exited';
  docker.startedAt = 'start-0';
  docker.otherMounts = [{ Id: 'c'.repeat(64), Image: 'other', Mounts: [{ Type: 'bind', Source: '/host-data/world', Destination: '/x', RW: true }] }];
  let blocked = await manager.attempt('start');
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).error, /Mount conflict/);
  docker.otherMounts = [];
  docker.restart = 'always';
  blocked = await manager.attempt('start');
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).error, /changed since registration/);
  docker.restart = 'no';
  assert.deepEqual(docker.calls, []);
  assert.equal((await manager.server()).operation, null);

  // The container is started externally after the manager's check: Docker reports no change.
  const { token: fresh } = (await manager.server()).lifecycle.actions.start;
  docker.status = 'exited';
  docker.start = 'ok';
  const delayed = new Promise((resolve) => { docker.gate = new Promise((go) => { docker.release = () => { go(); resolve(); }; }); });
  const response = await manager.post('start', { token: fresh });
  assert.equal(response.status, 202);
  docker.status = 'running';
  docker.release();
  await delayed;
  const operation = await manager.finished();
  assert.equal(operation.status, 'failed');
  assert.match(operation.message, /already running|changed externally/);
});

test('reports forced kills after the stop grace period as failures and uncertain timeouts until acknowledged', skip, async (t) => {
  const { docker, manager } = await lab(t);
  await manager.run('start');
  await manager.finished();

  docker.stop = 'kill';
  await manager.run('stop');
  let operation = await manager.finished();
  assert.equal(operation.status, 'failed');
  assert.match(operation.message, /force-killed/);
  assert.equal((await manager.server()).managementBlocked, true);
  assert.equal((await manager.post('acknowledge', { operationId: operation.id })).status, 200);
  assert.equal((await manager.server()).managementBlocked, false);

  await manager.run('start');
  await manager.finished();
  docker.stop = 'hang';
  await manager.run('stop');
  operation = await manager.finished();
  assert.equal(operation.status, 'uncertain');
  assert.match(operation.message, /did not answer the stop request/);
  assert.match(operation.message, /Observed Docker state: running/);
  const server = await manager.server();
  assert.equal(server.managementBlocked, true);
  assert.match(server.managementBlockReason, /acknowledge/);
  assert.equal((await manager.attempt('stop')).status, 409);
  const wrong = await manager.post('acknowledge', { operationId: 'other' });
  assert.equal(wrong.status, 409);
  assert.equal((await manager.post('acknowledge', { operationId: operation.id })).status, 200);
  assert.equal((await manager.server()).managementBlocked, false);
});

test('reports a start that exits immediately and Docker refusals as failures', skip, async (t) => {
  const { docker, manager } = await lab(t);
  docker.start = 'refuse';
  await manager.run('start');
  const refused = await manager.finished();
  assert.equal(refused.status, 'failed');
  assert.match(refused.message, /HTTP 409/);
  docker.start = 'crash';
  await manager.run('start');
  const crashed = await manager.finished();
  assert.equal(crashed.status, 'failed');
  assert.match(crashed.message, /exited after the start \(exit code 1\)/);
  assert.equal((await manager.server()).managementBlocked, false);
});

test('marks an operation interrupted by a manager restart as uncertain and blocks until acknowledged', skip, async (t) => {
  const { docker, directory, manager, launch } = await lab(t, { stopTimeoutSeconds: 5 });
  await manager.run('start');
  await manager.finished();
  docker.stop = 'hang';
  await manager.run('stop');
  const journal = JSON.parse(await readFile(join(directory, 'operations.json'), 'utf8'));
  assert.equal(journal.operations[id].status, 'running');
  assert.equal(journal.operations[id].action, 'stop');

  const restarted = await launch();
  const server = await restarted.server();
  assert.equal(server.operation.status, 'interrupted');
  assert.equal(server.managementBlocked, true);
  assert.equal((await restarted.attempt('start')).status, 409);
  const ack = await restarted.post('acknowledge', { operationId: server.operation.id });
  assert.equal(ack.status, 200, JSON.stringify(await ack.json()));
  const after = await restarted.server();
  assert.equal(after.managementBlocked, false);
  assert.equal(after.state, 'running');
  assert.equal(after.lifecycle.actions.stop.available, true);
});

test('fails closed when the operation journal cannot be read or written', skip, async (t) => {
  const { docker, directory, manager, launch } = await lab(t);
  const unwritable = await launch({ operationsFilePath: join(directory, 'state.json', 'operations.json') });
  let server = await unwritable.server();
  assert.equal(server.managementBlocked, true);
  const response = await unwritable.post('start', { token: server.lifecycle.actions.start.token ?? 'f'.repeat(64) });
  assert.equal(response.status, 503);
  assert.deepEqual(docker.calls, []);

  await writeFile(join(directory, 'operations.json'), '{"version":9}');
  server = await manager.server();
  assert.equal(server.managementBlocked, true);
  assert.match(server.managementBlockReason, /journal is invalid/);
  assert.equal((await manager.run('start')).response.status, 400);
  assert.deepEqual(docker.calls, []);
});

test('restart is a verified stop then start and never starts after a force-kill, failure or change', skip, async (t) => {
  const { docker, manager } = await lab(t);
  await manager.run('start');
  await manager.finished();

  docker.stop = 'kill';
  await manager.run('restart');
  let operation = await manager.finished();
  assert.equal(operation.status, 'failed');
  assert.match(operation.message, /Restart aborted; the container was not started.*force-killed/);
  assert.equal(docker.calls.filter((call) => call.endsWith('/start')).length, 1);
  assert.equal(docker.status, 'exited');
  // A force-killed stop needs acknowledgement before anything can start the container.
  let server = await manager.server();
  assert.equal(server.managementBlocked, true);
  assert.equal((await manager.attempt('start')).status, 409);
  assert.equal((await manager.post('acknowledge', { operationId: operation.id })).status, 200);
  assert.equal((await manager.server()).lifecycle.actions.start.available, true);

  docker.stop = 'ok';
  await manager.run('start');
  await manager.finished();
  docker.onStop = () => { docker.restart = 'always'; };
  const before = docker.calls.length;
  await manager.run('restart');
  operation = await manager.finished();
  assert.equal(operation.status, 'failed');
  assert.match(operation.message, /not started.*changed since registration/);
  assert.equal(docker.calls.length - before, 1);
  docker.onStop = null;
  docker.restart = 'no';

  docker.status = 'running';
  docker.onStop = () => { docker.otherMounts = [{ Id: 'c'.repeat(64), Image: 'other', Mounts: [{ Type: 'bind', Source: '/host-data/world', Destination: '/x', RW: true }] }]; };
  await manager.run('restart');
  operation = await manager.finished();
  assert.equal(operation.status, 'failed');
  assert.match(operation.message, /not started.*Mount conflict/);
  docker.onStop = null;
  docker.otherMounts = [];

  docker.status = 'running';
  docker.stop = 'hang';
  await manager.run('restart');
  operation = await manager.finished();
  assert.equal(operation.status, 'uncertain');
  assert.match(operation.message, /not started/);
  assert.equal(docker.calls.filter((call) => call.endsWith('/start')).length, 2);
});

test('restart does not start a container that an external actor started during the stop', skip, async (t) => {
  const { docker, manager } = await lab(t);
  await manager.run('start');
  await manager.finished();
  docker.afterStop = () => { docker.status = 'running'; docker.startedAt = 'external'; };
  await manager.run('restart');
  const operation = await manager.finished();
  assert.equal(operation.status, 'failed');
  assert.match(operation.message, /not started.*running again/);
  assert.equal(docker.calls.filter((call) => call.endsWith('/start')).length, 1);
});

test('keeps controls blocked when the final journal result cannot be saved, until it is acknowledged', skip, async (t) => {
  const { docker, directory, manager, launch } = await lab(t, { stopTimeoutSeconds: 5 });
  await manager.run('start');
  await manager.finished();
  let release;
  docker.gate = new Promise((resolve) => { release = resolve; });
  const stop = await manager.run('stop');
  assert.equal(stop.response.status, 202);
  await chmod(directory, 0o500);
  try {
  release();
  for (let i = 0; i < 100 && (await manager.server()).operation.status === 'running'; i++) await sleep(25);
  let server = await manager.server();
  assert.equal(server.operation.status, 'succeeded');
  assert.match(server.operation.warnings.join(' '), /not be saved durably/);
  assert.equal(server.managementBlocked, true);
  assert.equal((await manager.attempt('start')).status, 409);
  assert.equal(JSON.parse(await readFile(join(directory, 'operations.json'), 'utf8')).operations[id].status, 'running');

  const blockedAck = await manager.post('acknowledge', { operationId: server.operation.id });
  assert.equal(blockedAck.status, 503);
  assert.doesNotMatch((await blockedAck.json()).error, /No Docker operation was started/);
  assert.equal((await manager.server()).managementBlocked, true);

  // After a manager restart the durable "running" record is an interrupted operation.
  const restarted = await launch();
  server = await restarted.server();
  assert.equal(server.operation.status, 'interrupted');
  assert.equal(server.managementBlocked, true);

  } finally {
    await chmod(directory, 0o700);
  }
  const ack = await manager.post('acknowledge', { operationId: (await manager.server()).operation.id });
  assert.equal(ack.status, 200);
  const saved = JSON.parse(await readFile(join(directory, 'operations.json'), 'utf8')).operations[id];
  assert.equal(saved.status, 'succeeded');
  assert.equal(saved.acknowledged, true);
  assert.equal((await manager.server()).managementBlocked, false);
});

test('restart rejects changes between the stop and the start check', skip, async (t) => {
  const { docker, directory, manager } = await lab(t);
  const stateFile = join(directory, 'state.json');
  const starts = () => docker.calls.filter((call) => call.endsWith('/start')).length;
  const restart = async (expected = 'failed') => {
    docker.status = 'running';
    docker.startedAt = 'baseline';
    const before = starts();
    await manager.run('restart');
    const operation = await manager.finished();
    assert.equal(starts(), before, 'no start may follow a changed state');
    assert.equal(operation.status, expected, operation.message);
    assert.match(operation.message, /not started/);
    return operation;
  };

  // Start-stop cycle during the stop: the start time differs from the pre-operation value.
  docker.afterStop = () => { docker.startedAt = 'cycled'; };
  assert.match((await restart()).message, /start time changed/);
  docker.afterStop = null;

  // Timestamps change between the post-stop observation and the final check.
  docker.afterStop = () => { docker.post = 0; };
  docker.onInspect = () => { if (docker.post !== undefined && ++docker.post >= 2) docker.finishedAt = 'changed'; };
  assert.match((await restart()).message, /changed during the stop/);
  docker.afterStop = null;
  docker.onInspect = null;
  docker.post = undefined;
  docker.finishedAt = undefined;

  // The container becomes "created" (for example, recreated state) after the stop.
  docker.afterStop = () => { docker.status = 'created'; };
  assert.match((await restart('uncertain')).message, /Restart aborted/);
  docker.afterStop = null;
  const created = await manager.server();
  assert.equal(created.operation.needsAcknowledgement, true);
  await manager.post('acknowledge', { operationId: created.operation.id });

  // A registration review accepted during the stop (config and registration both change).
  docker.afterStop = () => {
    docker.restart = 'always';
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    state.registrations[0].restartPolicy = 'always';
    writeFileSync(stateFile, JSON.stringify(state));
  };
  assert.match((await restart()).message, /changed during the stop/);
  docker.afterStop = null;
  docker.restart = 'no';

  // Only the registration changes while the container is unchanged.
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  state.registrations[0].restartPolicy = 'no';
  writeFileSync(stateFile, JSON.stringify(state));
  docker.afterStop = () => {
    const current = JSON.parse(readFileSync(stateFile, 'utf8'));
    current.registrations[0].registeredAt = '2000-01-01T00:00:00.000Z';
    writeFileSync(stateFile, JSON.stringify(current));
  };
  assert.match((await restart()).message, /changed during the stop/);
});

test('fails closed when a rejected request cannot restore the journal', skip, async (t) => {
  const { docker, directory, manager } = await lab(t);
  await manager.run('start');
  await manager.finished();
  const { token } = (await manager.server()).lifecycle.actions.stop;
  docker.inspections = 0;
  try {
    docker.onInspect = () => {
      docker.onInspect = null;
      docker.status = 'exited';
      chmodSync(directory, 0o500);
    };
    const rejected = await manager.post('stop', { token, confirm: true });
    assert.equal(rejected.status, 409);
    const server = await manager.server();
    assert.equal(server.operation.needsAcknowledgement, true);
    assert.equal(server.managementBlocked, true, 'the earlier succeeded result must not mask the durable running record');
    assert.equal((await manager.attempt('start')).status, 409);
  } finally {
    chmodSync(directory, 0o700);
  }
  const operation = (await manager.server()).operation;
  assert.equal((await manager.post('acknowledge', { operationId: operation.id })).status, 200);
  assert.equal(JSON.parse(readFileSync(join(directory, 'operations.json'), 'utf8')).operations[id].status, 'failed');
  assert.equal((await manager.server()).managementBlocked, false);
});

test('SPA helpers evaluate acknowledgements, retained rollbacks, formatting, and settings sync', async () => {
  const helpers = await import('../web/src/utils/format.js');
  const operation = (extra) => ({ id: 'o1', action: 'stop', status: 'failed', phase: 'finished', message: 'x', warnings: [], acknowledged: false, ...extra });
  for (const status of ['failed', 'succeeded', 'uncertain', 'interrupted']) {
    assert.equal(helpers.needsAcknowledgement(operation({ status, needsAcknowledgement: true })), true, status);
  }
  assert.equal(helpers.needsAcknowledgement(operation({ status: 'succeeded', needsAcknowledgement: false })), false);

  const server = {
    id: 'a'.repeat(64),
    state: 'exited',
    ownership: { status: 'verified', conflicts: [], issues: [] },
    drift: [],
    operation: operation({ status: 'succeeded', needsAcknowledgement: false, rollbackRestoreIds: ['12345678-abcd'] }),
  };
  assert.deepEqual(helpers.rollbackRestoreIdsFor(server), ['12345678-abcd']);
  assert.deepEqual(helpers.rollbackRestoreIdsFor({ ...server, state: 'running' }), []);
  assert.deepEqual(helpers.rollbackRestoreIdsFor({ ...server, drift: [{ field: 'image' }] }), []);

  assert.equal(helpers.formatBytes(1536), '1.5 KB');
  assert.deepEqual(helpers.parsePlayerListLines(' alice \n\n bob \r\n'), ['alice', 'bob']);

  const updated = helpers.applyServerSettingsFieldToOverrides({ name: 'Old' }, 'publicVisible', false);
  assert.deepEqual(updated, { name: 'Old', visibility: { public: false } });
  const form = helpers.extractServerSettingsForm(updated, { max_players: 12, visibility: { lan: true } });
  assert.equal(form.name, 'Old');
  assert.equal(form.max_players, 12);
  assert.equal(form.publicVisible, false);
  assert.equal(form.lanVisible, true);

  const router = await import('../web/src/utils/router.js');
  const sid = 'A'.repeat(64);
  const sidLower = sid.toLowerCase();
  assert.deepEqual(router.parseRoute('/'), { nav: 'servers', selectedServerId: null, detailTab: 'overview' });
  assert.deepEqual(router.parseRoute('/mods/'), { nav: 'mods', selectedServerId: null, detailTab: 'overview' });
  assert.deepEqual(router.parseRoute('/templates'), { nav: 'templates', selectedServerId: null, detailTab: 'overview' });
  assert.deepEqual(router.parseRoute(`/servers/${sid}`), { nav: 'detail', selectedServerId: sidLower, detailTab: 'overview' });
  assert.deepEqual(router.parseRoute(`/servers/${sid}/mods/`), { nav: 'detail', selectedServerId: sidLower, detailTab: 'mods' });
  assert.deepEqual(router.parseRoute(`/servers/${sid}/badtab`), { nav: 'detail', selectedServerId: sidLower, detailTab: 'overview' });
  assert.deepEqual(router.parseRoute('/unknown/route'), { nav: 'servers', selectedServerId: null, detailTab: 'overview' });

  assert.equal(router.buildRoutePath({ nav: 'servers' }), '/');
  assert.equal(router.buildRoutePath({ nav: 'create' }), '/create');
  assert.equal(router.buildRoutePath({ nav: 'detail', selectedServerId: sid, detailTab: 'overview' }), `/servers/${sidLower}`);
  assert.equal(router.buildRoutePath({ nav: 'detail', selectedServerId: sid, detailTab: 'backups' }), `/servers/${sidLower}/backups`);
  assert.equal(router.buildRoutePath({ nav: 'detail', selectedServerId: 'invalid', detailTab: 'mods' }), '/');
});

// ---- Offline backups ----

function zipBytes(names = ['level.dat0']) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const name of names) {
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(name.length, 26);
    const local = Buffer.concat([header, Buffer.from(name)]);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local);
    central.push(Buffer.concat([entry, Buffer.from(name)]));
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

async function seedWorld(view) {
  const world = join(view, 'world');
  await mkdir(join(world, 'saves'), { recursive: true });
  await mkdir(join(world, 'config'), { recursive: true });
  await mkdir(join(world, 'mods'), { recursive: true });
  await writeFile(join(world, 'saves', 'world.zip'), zipBytes(['level.dat0', 'level-init.dat']));
  await writeFile(join(world, 'saves', '_autosave1.zip'), zipBytes());
  await utimes(join(world, 'saves', '_autosave1.zip'), 1_700_000_000, 1_700_000_000);
  await utimes(join(world, 'saves', 'world.zip'), 1_700_000_010, 1_700_000_010);
  await writeFile(join(world, 'saves', 'notes.txt'), 'note');
  await writeFile(join(world, 'config', 'server-settings.json'), '{"game_password":"s3cret-password","token":"s3cret-token"}');
  await writeFile(join(world, 'mods', 'mod-list.json'), JSON.stringify({ mods: [{ name: 'base', enabled: true }, { name: 'off', enabled: false }] }));
  await writeFile(join(world, 'mods', 'big-mod_1.0.0.zip'), 'not copied');
  return world;
}

const backupFiles = async (view) => {
  const root = join(view, '.manager', 'backups', id);
  try { return (await readdir(root)).sort(); } catch { return []; }
};

test('stages bounded validated uploads without changing live saves', skip, async (t) => {
  const { docker, view, manager } = await lab(t);
  const world = await seedWorld(view);
  const before = await readFile(join(world, 'saves', 'world.zip'));
  const bytes = zipBytes(['test-world/level.dat0', 'test-world/level-init.dat']);
  const send = (body, name = 'new-world.zip', extra = {}) => fetch(`${manager.base}/api/servers/${id}/uploads`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Save-Name': name, ...extra }, body,
  });
  let response = await send(bytes);
  assert.equal(response.status, 201);
  const { upload, message } = await response.json();
  assert.match(message, /staged only/);
  assert.equal(upload.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(await readFile(join(view, '.manager', 'uploads', id, upload.id, 'archive.zip')), bytes);
  const listed = await (await fetch(`${manager.base}/api/servers/${id}/uploads`)).json();
  assert.ok(listed.uploads.some((item) => item.id === upload.id && item.status === 'staged-unverified'));
  response = await fetch(`${manager.base}/api/servers/${id}/uploads/${upload.id}/selection-preview`);
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /fixed SAVE_NAME/);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), before);
  assert.deepEqual(docker.calls, []);

  for (const [body, name] of [
    [bytes, '../unsafe.zip'], [bytes, 'unsafe\\name.zip'], [Buffer.from('bad'), 'bad.zip'],
    [zipBytes(['../escape']), 'unsafe.zip'], [zipBytes(['/absolute']), 'unsafe.zip'],
    [zipBytes(['a\\b']), 'unsafe.zip'], [zipBytes(['A', 'a']), 'unsafe.zip'],
    [zipBytes(['file', 'file/child']), 'unsafe.zip'], [zipBytes(['x:stream']), 'unsafe.zip'],
  ]) {
    response = await send(body, name);
    assert.ok([400, 409].includes(response.status), `unexpected status ${response.status}`);
  }
  response = await send(bytes, 'good.zip', { Origin: 'http://untrusted.example' });
  assert.equal(response.status, 403);
  docker.status = 'running';
  response = await send(bytes);
  assert.equal(response.status, 409);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), before);

  docker.status = 'exited';
  const rejected = await new Promise((resolve, reject) => {
    const req = httpRequest(`${manager.base}/api/servers/${id}/uploads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Save-Name': 'too-big.zip',
        'Content-Length': String(256 * 1024 * 1024 + 1),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        connection: res.headers.connection,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }));
    });
    req.on('error', (error) => { if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') reject(error); });
    req.flushHeaders();
  });
  assert.equal(rejected.status, 413);
  assert.equal(rejected.connection, 'close');
  assert.match(rejected.body.error, /size limit/);
});

test('upload bounds, archive entry types and final rechecks fail closed', skip, async (t) => {
  const { view } = await lab(t);
  const bytes = zipBytes(['world/level.dat']);
  const upload = (data, options = {}) => stageUpload({
    view, serverId: id, name: 'world.zip', stream: Readable.from([data]), recheck: async () => {}, ...options,
  });
  await assert.rejects(upload(bytes, { maxBytes: 1 }), { statusCode: 413 });
  await assert.rejects(upload(bytes, { recheck: async () => { throw new Error('changed'); } }), { statusCode: 503 });
  const central = bytes.readUInt32LE(bytes.length - 6);
  const link = Buffer.from(bytes);
  link.writeUInt16LE(0, central + 4);
  link.writeUInt32LE(0o120777 * 65536, central + 38);
  await assert.rejects(upload(link), /symlink or special/);
  const truncated = bytes.subarray(0, bytes.length - 1);
  await assert.rejects(upload(truncated), /end record/);
  const name = Buffer.from('world/level.dat');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 6);
  local.writeUInt16LE(name.length, 26);
  const descriptor = Buffer.alloc(24);
  descriptor.writeUInt32LE(0x08074b50, 0);
  descriptor.writeUInt32LE(1234, 4);
  descriptor.writeUInt32LE(3, 8);
  descriptor.writeUInt32LE(3, 16);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(8, 8);
  cd.writeUInt32LE(1234, 16);
  cd.writeUInt32LE(3, 20);
  cd.writeUInt32LE(3, 24);
  cd.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(cd.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + 3 + descriptor.length, 16);
  const factorioStyle = Buffer.concat([local, name, Buffer.from('abc'), descriptor, cd, name, end]);
  const valid = await upload(factorioStyle);
  assert.equal(valid.size, factorioStyle.length);
  // Save archive with Windows NTFS (0x000a) extra field in central directory is accepted, while encrypted 0x9901 is rejected.
  const ntfsPayload = Buffer.alloc(36);
  ntfsPayload.writeUInt16LE(0x000a, 0);
  ntfsPayload.writeUInt16LE(32, 2);
  ntfsPayload.writeUInt16LE(0x0001, 8);
  ntfsPayload.writeUInt16LE(24, 10);
  const ntfsLocal = Buffer.alloc(30);
  ntfsLocal.writeUInt32LE(0x04034b50, 0);
  ntfsLocal.writeUInt16LE(name.length, 26);
  const ntfsCd = Buffer.alloc(46);
  ntfsCd.writeUInt32LE(0x02014b50, 0);
  ntfsCd.writeUInt16LE(name.length, 28);
  ntfsCd.writeUInt16LE(ntfsPayload.length, 30);
  const ntfsEnd = Buffer.alloc(22);
  ntfsEnd.writeUInt32LE(0x06054b50, 0);
  ntfsEnd.writeUInt16LE(1, 8);
  ntfsEnd.writeUInt16LE(1, 10);
  ntfsEnd.writeUInt32LE(ntfsCd.length + name.length + ntfsPayload.length, 12);
  ntfsEnd.writeUInt32LE(ntfsLocal.length + name.length, 16);
  const ntfsSave = Buffer.concat([ntfsLocal, name, ntfsCd, name, ntfsPayload, ntfsEnd]);
  const validNtfs = await upload(ntfsSave);
  assert.equal(validNtfs.size, ntfsSave.length);
  const aesPayload = Buffer.alloc(11);
  aesPayload.writeUInt16LE(0x9901, 0);
  aesPayload.writeUInt16LE(7, 2);
  const aesCd = Buffer.from(ntfsCd);
  aesCd.writeUInt16LE(aesPayload.length, 30);
  const aesEnd = Buffer.from(ntfsEnd);
  aesEnd.writeUInt32LE(aesCd.length + name.length + aesPayload.length, 12);
  await assert.rejects(upload(Buffer.concat([ntfsLocal, name, aesCd, name, aesPayload, aesEnd])), /encrypted extra field/);
  const completed = await readdir(join(view, '.manager', 'uploads', id));
  assert.ok(completed.filter((item) => item !== valid.id && item !== validNtfs.id).every((item) => item.startsWith('incomplete-')));
});

test('activates a fixed-name upload with recovery, protects before first start, clears lock after start & rollback, and deletes inactive uploads', skip, async (t) => {
  const { docker, view, manager, launch } = await lab(t);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  const world = await seedWorld(view);
  const old = await readFile(join(world, 'saves', 'world.zip'));
  const autosave = await readFile(join(world, 'saves', '_autosave1.zip'));
  const bytes = zipBytes(['uploaded/level.dat']);
  const uploaded = await fetch(`${manager.base}/api/servers/${id}/uploads`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Save-Name': 'upload.zip' }, body: bytes,
  });
  assert.equal(uploaded.status, 201);
  const { upload } = await uploaded.json();
  const previewResponse = await fetch(`${manager.base}/api/servers/${id}/uploads/${upload.id}/selection-preview`);
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.target, 'world.zip');
  assert.match(preview.warning, /autosave/);
  let response = await manager.post('select', {
    token: preview.token, previewToken: preview.fingerprint, uploadId: upload.id, confirm: true,
  });
  assert.equal(response.status, 202);
  const selected = await manager.finished();
  assert.equal(selected.status, 'succeeded', selected.message);
  assert.equal(selected.selection.target, 'world.zip');
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), bytes);
  assert.deepEqual(await readFile(join(world, 'saves', '_autosave1.zip')), autosave);
  assert.deepEqual(await readFile(join(view, '.manager', 'backups', id, selected.preChangeBackupId, 'saves', 'world.zip')), old);
  assert.ok(selected.rollbackRestoreIds.includes(selected.id));

  // Pending active upload cannot be deleted before first start
  const blockedDelete = await fetch(`${manager.base}/api/servers/${id}/uploads/${upload.id}`, { method: 'DELETE' });
  assert.equal(blockedDelete.status, 409);

  const restartedManager = await launch();
  assert.equal((await restartedManager.server()).operation.selection.target, 'world.zip');
  // Pre-start tampering detection catches live save edits before first start
  await writeFile(join(world, 'saves', 'world.zip'), zipBytes(['unexpected-before-start']));
  await restartedManager.run('start');
  assert.match((await restartedManager.finished()).message, /since activation/);
  assert.equal(docker.status, 'exited');
  // Selection review accepts pre-start update after rejecting unsafe zip
  await writeFile(join(world, 'saves', 'world.zip'), zipBytes(['../escape']));
  assert.equal((await fetch(`${restartedManager.base}/api/servers/${id}/selection-review`)).status, 409);
  const reviewedSave = zipBytes(['prestart-reviewed/level.dat']);
  await writeFile(join(world, 'saves', 'world.zip'), reviewedSave);
  let review = await (await fetch(`${restartedManager.base}/api/servers/${id}/selection-review`)).json();
  assert.notEqual(review.currentSha256, review.previouslyAcceptedSha256);
  const staleChange = zipBytes(['changed-after-review/level.dat']);
  await writeFile(join(world, 'saves', 'world.zip'), staleChange);
  response = await fetch(`${restartedManager.base}/api/servers/${id}/selection-review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: review.token, previewToken: review.fingerprint, confirm: true }),
  });
  assert.equal(response.status, 409);
  await writeFile(join(world, 'saves', 'world.zip'), bytes);
  review = await (await fetch(`${restartedManager.base}/api/servers/${id}/selection-review`)).json();
  response = await fetch(`${restartedManager.base}/api/servers/${id}/selection-review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: review.token, previewToken: review.fingerprint, confirm: true }),
  });
  assert.equal(response.status, 200);

  // Tampered staged upload still blocks pre-start
  const uploadedPath = join(view, '.manager', 'uploads', id, upload.id, 'archive.zip');
  await appendFile(uploadedPath, 'tampered');
  await restartedManager.run('start');
  assert.equal((await restartedManager.finished()).status, 'failed');
  assert.equal(docker.status, 'exited');
  await writeFile(uploadedPath, bytes);

  // First start succeeds and clears the one-time pre-start selection lock
  await restartedManager.run('start');
  const firstStart = await restartedManager.finished();
  assert.equal(firstStart.status, 'succeeded');
  assert.equal(firstStart.selection, undefined);
  await restartedManager.run('stop');
  assert.equal((await restartedManager.finished()).status, 'succeeded');

  // Subsequent Factorio saves modifying world.zip start cleanly without blocking
  const changed = zipBytes(['saved-after-playing/level.dat']);
  await writeFile(join(world, 'saves', 'world.zip'), changed);
  await restartedManager.run('start');
  const secondStart = await restartedManager.finished();
  assert.equal(secondStart.status, 'succeeded', secondStart.message);
  await restartedManager.run('stop');
  assert.equal((await restartedManager.finished()).status, 'succeeded');

  // Rollback restores pre-change world.zip and starts cleanly without blocking
  const rollbackResponse = await fetch(`${restartedManager.base}/api/servers/${id}/operations/${selected.id}/rollback-preview`);
  assert.equal(rollbackResponse.status, 200);
  const rollback = await rollbackResponse.json();
  response = await restartedManager.post('rollback', {
    token: rollback.token, previewToken: rollback.fingerprint, restoreOperationId: selected.id, confirm: true,
  });
  assert.equal(response.status, 202);
  const rolledBack = await restartedManager.finished();
  assert.equal(rolledBack.status, 'succeeded', rolledBack.message);
  assert.equal(rolledBack.selection, undefined);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), old);
  assert.deepEqual(await readFile(join(view, '.manager', 'restores', id, selected.id, 'replaced', rolledBack.id, 'saves', 'world.zip')), changed);

  await restartedManager.run('start');
  assert.equal((await restartedManager.finished()).status, 'succeeded');
  await restartedManager.run('stop');
  assert.equal((await restartedManager.finished()).status, 'succeeded');

  // Once the selection lock has cleared, the staged upload can be deleted safely
  const delRes = await fetch(`${restartedManager.base}/api/servers/${id}/uploads/${upload.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal((await delRes.json()).deleted.id, upload.id);
  const afterList = await (await fetch(`${restartedManager.base}/api/servers/${id}/uploads`)).json();
  assert.deepEqual(afterList.uploads, []);
  assert.equal((await fetch(`${restartedManager.base}/api/servers/${id}/uploads/${upload.id}`, { method: 'DELETE' })).status, 404);
});

test('a later restore invalidates selection until explicit review', skip, async (t) => {
  const { docker, view, manager } = await lab(t);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  const world = await seedWorld(view);
  const original = await readFile(join(world, 'saves', 'world.zip'));
  const uploaded = await fetch(`${manager.base}/api/servers/${id}/uploads`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Save-Name': 'world.zip' },
    body: zipBytes(['new/level.dat']),
  });
  const { upload } = await uploaded.json();
  const preview = await (await fetch(`${manager.base}/api/servers/${id}/uploads/${upload.id}/selection-preview`)).json();
  await manager.post('select', { token: preview.token, previewToken: preview.fingerprint, uploadId: upload.id, confirm: true });
  const selected = await manager.finished();
  assert.equal(selected.status, 'succeeded', selected.message);
  const restore = await (await fetch(`${manager.base}/api/servers/${id}/backups/${selected.preChangeBackupId}/restore-preview`)).json();
  await manager.post('restore', { token: restore.token, previewToken: restore.fingerprint, backupId: selected.preChangeBackupId, confirm: true });
  const restored = await manager.finished();
  assert.equal(restored.status, 'succeeded', restored.message);
  assert.equal(restored.selection.invalidated, true);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), original);
  await manager.run('start');
  assert.match((await manager.finished()).message, /explicitly review/);
  assert.equal(docker.status, 'exited');
  const review = await (await fetch(`${manager.base}/api/servers/${id}/selection-review`)).json();
  const response = await fetch(`${manager.base}/api/servers/${id}/selection-review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: review.token, previewToken: review.fingerprint, confirm: true }),
  });
  assert.equal(response.status, 200);
  await manager.run('start');
  assert.equal((await manager.finished()).status, 'succeeded');
});

test('a selected start records intent durably before contacting Docker', skip, async (t) => {
  const { docker, view, manager, launch } = await lab(t);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  await seedWorld(view);
  const response = await fetch(`${manager.base}/api/servers/${id}/uploads`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Save-Name': 'world.zip' },
    body: zipBytes(['new/level.dat']),
  });
  const { upload } = await response.json();
  const preview = await (await fetch(`${manager.base}/api/servers/${id}/uploads/${upload.id}/selection-preview`)).json();
  await manager.post('select', { token: preview.token, previewToken: preview.fingerprint, uploadId: upload.id, confirm: true });
  assert.equal((await manager.finished()).status, 'succeeded');
  let release;
  docker.gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release?.());
  await manager.run('start');
  for (let attempt = 0; attempt < 400 && !docker.calls.some((call) => call.endsWith('/start')); attempt++) await sleep(25);
  assert.ok(docker.calls.some((call) => call.endsWith('/start')));
  const restarted = await launch();
  const operation = (await restarted.server()).operation;
  assert.equal(operation.status, 'interrupted');
  assert.equal(operation.selection.startAttempted, true);
  release();
  docker.gate = null;
  assert.equal((await manager.finished()).status, 'succeeded');
});

test('selection rejects stale data and recovers interrupted directory replacement', skip, async (t) => {
  const { docker, view, manager, launch, hooks } = await lab(t);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  const world = await seedWorld(view);
  const original = await readFile(join(world, 'saves', 'world.zip'));
  const uploaded = await fetch(`${manager.base}/api/servers/${id}/uploads`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Save-Name': 'world.zip' },
    body: zipBytes(['new/level.dat']),
  });
  const { upload } = await uploaded.json();
  const getPreview = async () => (await fetch(`${manager.base}/api/servers/${id}/uploads/${upload.id}/selection-preview`)).json();
  let preview = await getPreview();
  await writeFile(join(world, 'saves', '_autosave1.zip'), zipBytes(['changed']));
  let response = await manager.post('select', {
    token: preview.token, previewToken: preview.fingerprint, uploadId: upload.id, confirm: true,
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), original);
  preview = await getPreview();
  hooks.afterRestoreRename = async (group, phase) => {
    if (group === 'saves' && phase === 'original-moved') throw new Error('simulated interruption');
  };
  response = await manager.post('select', {
    token: preview.token, previewToken: preview.fingerprint, uploadId: upload.id, confirm: true,
  });
  assert.equal(response.status, 202);
  const interrupted = await manager.finished();
  assert.equal(interrupted.status, 'uncertain', interrupted.message);
  assert.ok(interrupted.recovery);
  const restarted = await launch();
  assert.equal((await restarted.server()).lifecycle.actions.start.available, false);
  const rollbackResponse = await fetch(`${restarted.base}/api/servers/${id}/operations/${interrupted.id}/rollback-preview`);
  assert.equal(rollbackResponse.status, 200);
  const rollback = await rollbackResponse.json();
  response = await restarted.post('rollback', {
    token: rollback.token, previewToken: rollback.fingerprint, restoreOperationId: interrupted.id, confirm: true,
  });
  assert.equal(response.status, 202);
  const rolledBack = await restarted.finished();
  assert.equal(rolledBack.status, 'succeeded', rolledBack.message);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), original);
  assert.deepEqual(await readFile(join(world, 'saves', '_autosave1.zip')), zipBytes(['changed']));
});

test('an external start during selection prevents success and requires stopped rollback', skip, async (t) => {
  const { docker, view, manager, hooks } = await lab(t);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  const world = await seedWorld(view);
  const original = await readFile(join(world, 'saves', 'world.zip'));
  const response = await fetch(`${manager.base}/api/servers/${id}/uploads`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Save-Name': 'world.zip' },
    body: zipBytes(['new/level.dat']),
  });
  const { upload } = await response.json();
  const preview = await (await fetch(`${manager.base}/api/servers/${id}/uploads/${upload.id}/selection-preview`)).json();
  hooks.afterRestoreRename = async (group, phase) => {
    if (group === 'saves' && phase === 'original-moved') {
      docker.status = 'running';
      docker.startedAt = 'external-start';
    }
  };
  await manager.post('select', { token: preview.token, previewToken: preview.fingerprint, uploadId: upload.id, confirm: true });
  const interrupted = await manager.finished();
  assert.equal(interrupted.status, 'uncertain', interrupted.message);
  assert.ok(interrupted.recovery);
  const blocked = await fetch(`${manager.base}/api/servers/${id}/operations/${interrupted.id}/rollback-preview`);
  assert.equal(blocked.status, 409);
  docker.status = 'exited';
  const ready = await (await fetch(`${manager.base}/api/servers/${id}/operations/${interrupted.id}/rollback-preview`)).json();
  await manager.post('rollback', { token: ready.token, previewToken: ready.fingerprint, restoreOperationId: interrupted.id, confirm: true });
  const rollback = await manager.finished();
  assert.equal(rollback.status, 'succeeded', rollback.message);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), original);
});

test('selection does not report success when its final journal write fails', skip, async (t) => {
  const { docker, directory, view, manager } = await lab(t);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  const world = await seedWorld(view);
  const original = await readFile(join(world, 'saves', 'world.zip'));
  const response = await fetch(`${manager.base}/api/servers/${id}/uploads`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Save-Name': 'world.zip' },
    body: zipBytes(['new/level.dat']),
  });
  const { upload } = await response.json();
  const preview = await (await fetch(`${manager.base}/api/servers/${id}/uploads/${upload.id}/selection-preview`)).json();
  let blockedWrite = false;
  docker.onInspect = () => {
    try {
      const state = JSON.parse(readFileSync(join(directory, 'operations.json'), 'utf8'));
      if (!blockedWrite && state.operations[id]?.phase === 'restore-applied') {
        blockedWrite = true;
        chmodSync(directory, 0o500);
      }
    } catch { /* The journal may not yet exist. */ }
  };
  let operation;
  try {
    await manager.post('select', { token: preview.token, previewToken: preview.fingerprint, uploadId: upload.id, confirm: true });
    operation = await manager.finished();
    assert.equal(blockedWrite, true);
    assert.equal(operation.status, 'uncertain');
    assert.equal(operation.journalUnresolved, true);
    assert.match(operation.message, /not saved durably/);
    assert.equal((await manager.server()).lifecycle.actions.start.available, false);
  } finally {
    docker.onInspect = null;
    await chmod(directory, 0o700);
  }
  const rollback = await (await fetch(`${manager.base}/api/servers/${id}/operations/${operation.id}/rollback-preview`)).json();
  await manager.post('rollback', { token: rollback.token, previewToken: rollback.fingerprint, restoreOperationId: operation.id, confirm: true });
  const result = await manager.finished();
  assert.equal(result.status, 'succeeded', result.message);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), original);
});

test('a retried rollback after a failed rollback restores the pre-operation selection', skip, async (t) => {
  const { docker, directory, view, manager } = await lab(t);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  const world = await seedWorld(view);
  const select = async (bytes) => {
    const response = await fetch(`${manager.base}/api/servers/${id}/uploads`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Save-Name': 'world.zip' }, body: bytes,
    });
    assert.equal(response.status, 201);
    const { upload } = await response.json();
    const preview = await (await fetch(`${manager.base}/api/servers/${id}/uploads/${upload.id}/selection-preview`)).json();
    assert.equal((await manager.post('select', {
      token: preview.token, previewToken: preview.fingerprint, uploadId: upload.id, confirm: true,
    })).status, 202);
    const operation = await manager.finished();
    assert.equal(operation.status, 'succeeded', operation.message);
    return operation;
  };
  const first = await select(zipBytes(['first/level.dat']));
  const firstBytes = await readFile(join(world, 'saves', 'world.zip'));
  const second = await select(zipBytes(['second/level.dat']));
  assert.deepEqual(second.previousSelection, first.selection);

  let interfered = false;
  docker.onInspect = () => {
    try {
      const state = JSON.parse(readFileSync(join(directory, 'operations.json'), 'utf8'));
      if (!interfered && state.operations[id]?.phase === 'rollback-verifying') {
        interfered = true;
        docker.status = 'running';
      }
    } catch { /* The journal may be mid-write. */ }
  };
  let preview = await (await fetch(`${manager.base}/api/servers/${id}/operations/${second.id}/rollback-preview`)).json();
  await manager.post('rollback', { token: preview.token, previewToken: preview.fingerprint, restoreOperationId: second.id, confirm: true });
  const failed = await manager.finished();
  docker.onInspect = null;
  assert.equal(interfered, true);
  assert.notEqual(failed.status, 'succeeded');
  assert.equal(failed.needsAcknowledgement, true);
  docker.status = 'exited';

  preview = await (await fetch(`${manager.base}/api/servers/${id}/operations/${second.id}/rollback-preview`)).json();
  assert.equal((await manager.post('rollback', {
    token: preview.token, previewToken: preview.fingerprint, restoreOperationId: second.id, confirm: true,
  })).status, 202);
  const retried = await manager.finished();
  assert.equal(retried.status, 'succeeded', retried.message);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), firstBytes);
  assert.deepEqual(retried.selection, first.selection);
  assert.deepEqual((await manager.server()).operation.selection, first.selection);
  await manager.run('start');
  assert.equal((await manager.finished()).status, 'succeeded');
});

test('creates a verified offline backup outside saves without starting the server or exposing secrets', skip, async (t) => {
  const { docker, view, manager } = await lab(t);
  const world = await seedWorld(view);
  const before = await readFile(join(world, 'saves', 'world.zip'));
  const server = await manager.server();
  assert.equal(server.lifecycle.backup.available, true);
  const response = await manager.backup();
  assert.equal(response.status, 202);
  const operation = await manager.finished();
  assert.equal(operation.status, 'succeeded', operation.message);
  assert.equal(operation.needsAcknowledgement, false);
  assert.deepEqual(docker.calls, [], 'a backup never starts or stops the container');
  const { backups, incomplete } = await manager.backups();
  assert.equal(backups.length, 1);
  assert.equal(incomplete.length, 0);
  const [backup] = backups;
  assert.deepEqual(backup.saves.map((file) => file.name), ['_autosave1.zip', 'notes.txt', 'world.zip']);
  assert.equal(backup.saves[2].archive, 'central-directory-ok');
  assert.deepEqual(backup.mods.enabled, ['base']);
  assert.deepEqual(backup.mods.files.map((file) => file.name), ['big-mod_1.0.0.zip', 'mod-list.json']);
  assert.deepEqual(backup.config.files.map((file) => file.name), ['server-settings.json']);
  assert.equal(backup.source.image, 'factoriotools/factorio:stable');
  const everything = JSON.stringify([backup, operation, await (await fetch(manager.base + '/api/servers')).json()]);
  assert.doesNotMatch(everything, /s3cret|hidden-token/);
  const stored = join(view, '.manager', 'backups', id, backup.id);
  assert.deepEqual(await readFile(join(stored, 'saves', 'world.zip')), before);
  assert.equal(await readFile(join(stored, 'config', 'server-settings.json'), 'utf8'), '{"game_password":"s3cret-password","token":"s3cret-token"}');
  assert.equal((await stat(stored)).mode & 0o077, 0);
  assert.deepEqual((await readdir(join(view, 'world', 'saves'))).sort(), ['_autosave1.zip', 'notes.txt', 'world.zip']);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), before);
  // A second backup is a new recovery point; the first is untouched.
  assert.equal((await manager.backup()).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  assert.equal((await manager.backups()).backups.length, 2);
  assert.deepEqual(await readFile(join(stored, 'saves', 'world.zip')), before);
});

test('backup requires a verified stopped container and a current token', skip, async (t) => {
  const { docker, view, manager } = await lab(t);
  await seedWorld(view);
  const stale = (await manager.server()).lifecycle.backup.token;
  await manager.run('start');
  await manager.finished();
  const running = await manager.server();
  assert.equal(running.lifecycle.backup.available, false);
  assert.match(running.lifecycle.backup.reason, /stopped container/);
  assert.equal((await manager.post('backup', { token: stale })).status, 409);
  docker.status = 'exited';
  assert.equal((await manager.post('backup', { token: stale })).status, 409, 'state changed since the token');
  assert.equal((await manager.post('backup', { token: 'bad' })).status, 400);
  docker.restart = 'always';
  const drifted = await manager.post('backup', { token: (await manager.server()).lifecycle.backup.token ?? stale });
  assert.equal(drifted.status, 409);
  assert.deepEqual(await backupFiles(view), []);
});

test('unsupported source entries and invalid archives fail the backup visibly and block starting until acknowledged', skip, async (t) => {
  const { docker, view, manager } = await lab(t);
  const world = await seedWorld(view);
  const attempt = async (pattern) => {
    assert.equal((await manager.backup()).status, 202);
    const operation = await manager.finished();
    assert.equal(operation.status, 'failed');
    assert.match(operation.message, pattern);
    assert.equal(operation.needsAcknowledgement, true);
    assert.equal((await manager.attempt('start')).status, 409);
    assert.equal((await manager.post('backup', { token: 'f'.repeat(64) })).status, 409, 'unacknowledged failure blocks another backup');
    assert.equal((await manager.post('acknowledge', { operationId: operation.id })).status, 200);
    assert.deepEqual(await backupFiles(view), [], 'a failed backup leaves no directory behind');
  };
  await mkdir(join(world, 'saves', 'nested'));
  await attempt(/unsupported/);
  await rm(join(world, 'saves', 'nested'), { recursive: true });
  await symlink('world.zip', join(world, 'saves', 'link.zip'));
  await attempt(/symlink/);
  await rm(join(world, 'saves', 'link.zip'));
  await writeFile(join(world, 'saves', 'bad.zip'), 'definitely not a zip file, but long enough');
  await attempt(/structurally invalid/);
  await rm(join(world, 'saves', 'bad.zip'));
  await mkdir(join(world, 'mods', 'unpacked'));
  await attempt(/mods directory/);
  await rm(join(world, 'mods', 'unpacked'), { recursive: true });
  await rm(join(world, 'saves'), { recursive: true });
  await mkdir(join(world, 'saves'));
  await writeFile(join(world, 'saves', 'notes.txt'), 'x');
  await attempt(/no save archive/);
  assert.deepEqual(docker.calls, []);
});

test('symlinked or permissive backup directories and exceeded limits are refused', skip, async (t) => {
  const { directory, view, manager } = await lab(t);
  await seedWorld(view);
  const fail = async (pattern) => {
    assert.equal((await manager.backup()).status, 202);
    const operation = await manager.finished();
    assert.equal(operation.status, 'failed');
    assert.match(operation.message, pattern);
    await manager.post('acknowledge', { operationId: operation.id });
  };
  await mkdir(join(directory, 'elsewhere'));
  await symlink(join(directory, 'elsewhere'), join(view, '.manager'));
  await fail(/symlink/);
  assert.deepEqual(await readdir(join(directory, 'elsewhere')), []);
  await rm(join(view, '.manager'));
  await mkdir(join(view, '.manager', 'backups'), { recursive: true, mode: 0o700 });
  await chmod(join(view, '.manager', 'backups'), 0o755);
  await fail(/mode 0700/);
  await chmod(join(view, '.manager', 'backups'), 0o700);
  assert.equal((await manager.backup()).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
});

test('insufficient space, size limits and write failures never replace or damage existing recovery points', skip, async (t) => {
  let free = 1e12;
  const { view, manager, launch } = await lab(t, { statfsFn: async () => ({ bavail: free, bsize: 1 }) });
  await seedWorld(view);
  assert.equal((await manager.backup()).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  const [good] = (await manager.backups()).backups;
  const goodBytes = await readFile(join(view, '.manager', 'backups', id, good.id, 'saves', 'world.zip'));
  const failed = async (pattern) => {
    assert.equal((await manager.backup()).status, 202);
    const operation = await manager.finished();
    assert.equal(operation.status, 'failed');
    assert.match(operation.message, pattern);
    assert.equal((await manager.post('acknowledge', { operationId: operation.id })).status, 200);
    const listing = await manager.backups();
    assert.deepEqual(listing.backups.map((backup) => backup.id), [good.id]);
    assert.deepEqual(listing.incomplete, [], 'staging was cleaned up');
    assert.deepEqual(await backupFiles(view), [good.id]);
    assert.deepEqual(await readFile(join(view, '.manager', 'backups', id, good.id, 'saves', 'world.zip')), goodBytes);
  };
  free = 1000;
  await failed(/Insufficient free space/);
  free = 1e12;

  const handle = await open(join(view, 'world', 'saves', 'notes.txt'));
  const proto = Object.getPrototypeOf(handle);
  await handle.close();
  const { write, sync } = proto;
  const staging = (fd) => { try { return readlinkSync('/proc/self/fd/' + fd).includes('/incomplete-'); } catch { return false; } };
  try {
    let writes = 0;
    proto.write = async function limited(...args) {
      if (staging(this.fd) && ++writes > 1) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      return write.apply(this, args);
    };
    await failed(/disk is full/);
    proto.write = write;
    let syncs = 0;
    proto.sync = async function broken(...args) {
      if (staging(this.fd) && ++syncs > 2) throw Object.assign(new Error('io'), { code: 'EIO' });
      return sync.apply(this, args);
    };
    await failed(/file operation failed \(EIO\)/);
  } finally {
    proto.write = write;
    proto.sync = sync;
  }
});

test('backup limits cap total size', skip, async (t) => {
  const { view, manager } = await lab(t, { backupLimitOverrides: { maxBytes: 10, reserveBytes: 0 } });
  await seedWorld(view);
  assert.equal((await manager.backup()).status, 202);
  const operation = await manager.finished();
  assert.equal(operation.status, 'failed');
  assert.match(operation.message, /exceeds the 10-byte backup limit/);
});

test('serializes backups with lifecycle operations and other backups', skip, async (t) => {
  const { docker, view, manager, hooks } = await lab(t);
  await seedWorld(view);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  hooks.afterChunk = () => gate;
  const token = (await manager.server()).lifecycle.backup.token;
  const [first, second] = await Promise.all([manager.post('backup', { token }), manager.post('backup', { token })]);
  assert.deepEqual([first.status, second.status].sort(), [202, 409]);
  assert.equal((await manager.attempt('start')).status, 409);
  const busy = await manager.server();
  assert.equal(busy.operation.status, 'running');
  assert.equal(busy.managementBlocked, true);
  assert.equal(busy.lifecycle.backup.available, false);
  release();
  assert.equal((await manager.finished()).status, 'succeeded');
  assert.deepEqual(docker.calls, []);

  // A running lifecycle operation also excludes backups.
  const start = await manager.run('start');
  assert.equal(start.response.status, 202);
  await manager.finished();
  docker.gate = new Promise((resolve) => { docker.release = resolve; });
  const stop = await manager.run('stop');
  assert.equal(stop.response.status, 202);
  assert.equal((await manager.post('backup', { token })).status, 409);
  docker.release();
  assert.equal((await manager.finished()).status, 'succeeded');
});

test('a container started or changed during the copy discards the backup and is never started by the manager', skip, async (t) => {
  const { docker, view, manager, hooks } = await lab(t);
  const world = await seedWorld(view);
  const original = await readFile(join(world, 'saves', 'world.zip'));
  const attempt = async (pattern, status = 'failed') => {
    assert.equal((await manager.backup()).status, 202);
    const operation = await manager.finished();
    assert.equal(operation.status, status);
    assert.match(operation.message, pattern);
    assert.equal(operation.needsAcknowledgement, true);
    assert.equal((await manager.attempt('start')).status, 409);
    await manager.post('acknowledge', { operationId: operation.id });
    assert.deepEqual(await backupFiles(view), []);
    assert.deepEqual(await manager.backups(), { backups: [], incomplete: [], unrecognized: 0 });
  };
  hooks.beforeCommit = () => { docker.status = 'running'; docker.startedAt = 'external'; };
  await attempt(/changed during the backup/);
  docker.status = 'exited';
  docker.startedAt = 'start-0';
  hooks.beforeCommit = () => { docker.startedAt = 'external-restart'; };
  await attempt(/changed during the backup/);
  docker.startedAt = 'start-0';
  hooks.beforeCommit = () => { docker.failInspect = true; };
  await attempt(/could not be reinspected/, 'uncertain');
  docker.failInspect = false;
  hooks.beforeCommit = null;
  hooks.afterChunk = async (name) => { if (name === 'world.zip') await appendFile(join(world, 'saves', 'world.zip'), 'x'); };
  await attempt(/changed while it was copied/);
  hooks.afterChunk = null;
  await writeFile(join(world, 'saves', 'world.zip'), original);
  hooks.beforeCommit = async () => { await writeFile(join(world, 'saves', 'new.zip'), zipBytes()); };
  await attempt(/changed during the backup/);
  hooks.beforeCommit = null;
  assert.deepEqual(docker.calls, []);
});

test('an interrupted backup is identified after a manager restart, blocks controls and keeps recovery points', skip, async (t) => {
  const { docker, view, manager, hooks, launch } = await lab(t);
  await seedWorld(view);
  assert.equal((await manager.backup()).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  const [good] = (await manager.backups()).backups;

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reached;
  const waiting = new Promise((resolve) => { reached = resolve; });
  hooks.afterChunk = () => { reached(); return gate; };
  assert.equal((await manager.backup()).status, 202);
  await waiting;
  // A new manager process shares only the durable journal and files.
  const restarted = await launch();
  const server = await restarted.server();
  assert.equal(server.operation.status, 'interrupted');
  assert.equal(server.operation.action, 'backup');
  assert.equal(server.operation.needsAcknowledgement, true);
  assert.match(server.operation.message, /not started/);
  assert.equal(server.lifecycle.backup.available, false);
  assert.equal((await restarted.attempt('start')).status, 409);
  const listing = await restarted.backups();
  assert.equal(listing.incomplete.length, 1);
  assert.equal(listing.incomplete[0].id, server.operation.backupId);
  assert.deepEqual(listing.backups.map((backup) => backup.id), [good.id]);
  assert.equal((await restarted.post('acknowledge', { operationId: server.operation.id })).status, 200);
  release();
  hooks.afterChunk = null;
  assert.deepEqual(docker.calls, []);
  assert.equal((await manager.finished()).status, 'succeeded');
  assert.equal((await manager.backups()).backups.length, 2);
});

test('leftover staging directories and unknown entries are reported but never deleted or replaced', skip, async (t) => {
  const { view, manager } = await lab(t);
  await seedWorld(view);
  const root = join(view, '.manager', 'backups', id);
  await mkdir(join(root, 'incomplete-20200101T000000Z-0123456789abcdef'), { recursive: true, mode: 0o700 });
  await mkdir(join(root, '20200101T000000Z-0123456789abcdef'), { mode: 0o700 });
  await writeFile(join(root, 'stray.txt'), 'x');
  assert.equal((await manager.backup()).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  const listing = await manager.backups();
  assert.equal(listing.incomplete.length, 1);
  assert.equal(listing.unrecognized, 1);
  assert.deepEqual(listing.backups.map((backup) => backup.status).sort(), ['complete', 'invalid']);
  assert.equal((await readdir(root)).length, 4);
});

test('SPA offers a backup only when the server reports it as available', async () => {
  const { canOfferBackup } = await import('../web/src/utils/format.js');
  assert.equal(canOfferBackup({ lifecycle: { backup: { available: true } } }), true);
  assert.equal(canOfferBackup({ lifecycle: { backup: { available: false } } }), false);
  assert.equal(canOfferBackup({}), false);
  const backupsTab = await readFile(new URL('../web/src/components/ServerDetailTabs/BackupsRetentionTab.jsx', import.meta.url), 'utf8');
  assert.match(backupsTab, /canOfferBackup/);
  assert.match(backupsTab, /\/backups/);
});

test('a backup lock held by one server is not cleared by other servers\' rejected or failed requests', skip, async (t) => {
  const { view, manager, hooks } = await lab(t);
  await seedWorld(view);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  hooks.afterChunk = () => gate;
  const token = (await manager.server()).lifecycle.backup.token;
  assert.equal((await manager.post('backup', { token })).status, 202);
  const other = 'b'.repeat(64);
  const send = (action, body) => fetch(`${manager.base}/api/servers/${other}/operations/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  for (const [action, body] of [['start', { token }], ['stop', { token, confirm: true }], ['restart', { token, confirm: true }]]) {
    const response = await send(action, body);
    assert.equal(response.status, 404, action);
    const blocked = await send('backup', { token });
    assert.equal(blocked.status, 409, `after rejected ${action}`);
    assert.match((await blocked.json()).error, /Another backup is already running/);
  }
  release();
  assert.equal((await manager.finished()).status, 'succeeded');
  assert.equal((await send('backup', { token })).status, 404, 'the lock is released by its owner');
});

test('replaced, created or removed data directories during the backup fail closed', skip, async (t) => {
  const { view, manager, hooks } = await lab(t);
  const world = await seedWorld(view);
  const attempt = async () => {
    assert.equal((await manager.backup()).status, 202);
    const operation = await manager.finished();
    assert.equal(operation.status, 'failed');
    assert.match(operation.message, /replaced, created or removed|changed during the backup/);
    await manager.post('acknowledge', { operationId: operation.id });
    assert.deepEqual(await backupFiles(view), []);
  };
  const replace = async (name) => {
    await rename(join(world, name), join(world, `${name}.old`));
    await mkdir(join(world, name));
    for (const file of await readdir(join(world, `${name}.old`))) await copyFile(join(world, `${name}.old`, file), join(world, name, file));
  };
  const undo = async (name) => {
    await rm(join(world, name), { recursive: true, force: true });
    await rename(join(world, `${name}.old`), join(world, name));
  };
  for (const name of ['saves', 'config', 'mods']) {
    hooks.beforeCommit = () => replace(name);
    await attempt();
    await undo(name);
  }
  hooks.beforeCommit = async () => { await rename(join(world, 'config'), join(world, 'config.old')); };
  await attempt();
  await rename(join(world, 'config.old'), join(world, 'config'));
  await rm(join(world, 'mods'), { recursive: true });
  hooks.beforeCommit = () => mkdir(join(world, 'mods'));
  await attempt();
  await rm(join(world, 'mods'), { recursive: true });
  await rm(join(world, 'config'), { recursive: true });
  await mkdir(join(world, 'config'));
  await rm(join(world, 'config'), { recursive: true });
  hooks.beforeCommit = async () => { await mkdir(join(world, 'config')); await writeFile(join(world, 'config', 'server-settings.json'), '{}'); };
  await attempt();
  await rm(join(world, 'config'), { recursive: true });
  hooks.beforeCommit = async () => { await rename(join(view, 'world'), join(view, 'world.old')); await mkdir(join(view, 'world')); };
  await attempt();
});

test('active settings files outside the default config directory block backups', skip, async (t) => {
  const { docker, view, manager } = await lab(t);
  await seedWorld(view);
  for (const value of ['/etc/settings.json', '/factorio/config/../x.json', '/factorio/config/sub/x.json', '/factorio/config/', '/factorio/config/.', 'config/x.json']) {
    docker.extraEnv = [`SERVER_SETTINGS_FILE=${value}`];
    const refused = await manager.backup();
    assert.equal(refused.status, 409, value);
    assert.match((await refused.json()).error, /save configuration/);
  }
  docker.extraEnv = ['SERVER_SETTINGS_FILE=/factorio/config/server-settings.json', 'SERVER_BANLIST_FILE=/factorio/config/server-banlist.json'];
  assert.equal((await manager.backup()).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
});

test('ZIP64 archives are rejected as unsupported and mod files are hashed without self-contained claims', skip, async (t) => {
  const { view, manager } = await lab(t);
  const world = await seedWorld(view);
  const good = zipBytes();
  const zip64 = Buffer.from(good);
  zip64.writeUInt16LE(0xffff, zip64.length - 12);
  zip64.writeUInt16LE(0xffff, zip64.length - 14);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  const withLocator = Buffer.concat([good.subarray(0, good.length - 22), locator, good.subarray(good.length - 22)]);
  for (const bytes of [zip64, withLocator]) {
    await writeFile(join(world, 'saves', 'world.zip'), bytes);
    assert.equal((await manager.backup()).status, 202);
    const operation = await manager.finished();
    assert.equal(operation.status, 'failed');
    assert.match(operation.message, /ZIP64/);
    await manager.post('acknowledge', { operationId: operation.id });
    assert.deepEqual(await backupFiles(view), []);
  }
  await writeFile(join(world, 'saves', 'world.zip'), good);
  assert.equal((await manager.backup()).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  const [backup] = (await manager.backups()).backups;
  assert.equal(backup.mods.selfContained, false);
  assert.equal(backup.mods.archivesIncluded, false);
  const mod = backup.mods.files.find((file) => file.name === 'big-mod_1.0.0.zip');
  assert.equal(mod.sha256, createHash('sha256').update('not copied').digest('hex'));
  assert.match(JSON.stringify(backup.notes), /not self-contained/);
});

test('previews and confirms a staged restore, verifies upstream fixed-name loading, then rolls back explicitly', skip, async (t) => {
  const { view, manager, docker } = await lab(t);
  const world = await seedWorld(view);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  const originalSave = await readFile(join(world, 'saves', 'world.zip'));
  const originalSettings = await readFile(join(world, 'config', 'server-settings.json'));
  assert.equal((await manager.backup()).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  const [{ id: backupId }] = (await manager.backups()).backups;

  await writeFile(join(world, 'saves', 'world.zip'), zipBytes(['replacement']));
  await writeFile(join(world, 'config', 'server-settings.json'), '{"name":"changed"}');
  await writeFile(join(world, 'mods', 'mod-list.json'), '{"mods":[{"name":"base","enabled":true}]}');
  const changedSave = await readFile(join(world, 'saves', 'world.zip'));
  const changedSettings = await readFile(join(world, 'config', 'server-settings.json'));

  const previewResponse = await fetch(`${manager.base}/api/servers/${id}/backups/${backupId}/restore-preview`);
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.loadingMode.selection, 'fixed-save-name');
  assert.equal(preview.target, 'world.zip');
  assert.deepEqual(preview.requiredModFiles, ['big-mod_1.0.0.zip']);

  const restore = await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId, confirm: true,
  });
  assert.equal(restore.status, 202);
  const operation = await manager.finished();
  assert.equal(operation.status, 'succeeded', operation.message);
  assert.equal(operation.action, 'restore');
  assert.ok(operation.recovery);
  assert.equal(operation.preChangeBackupId, operation.backupId);
  assert.equal(docker.status, 'exited');
  assert.deepEqual(docker.calls, []);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), originalSave);
  assert.deepEqual(await readFile(join(world, 'config', 'server-settings.json')), originalSettings);
  const backups = (await manager.backups()).backups;
  assert.equal(backups.find((backup) => backup.id === operation.preChangeBackupId).protected, true);

  const rollbackPreviewResponse = await fetch(`${manager.base}/api/servers/${id}/operations/${operation.id}/rollback-preview`);
  assert.equal(rollbackPreviewResponse.status, 200);
  const rollbackPreview = await rollbackPreviewResponse.json();
  const rollback = await manager.post('rollback', {
    token: rollbackPreview.token, previewToken: rollbackPreview.fingerprint,
    restoreOperationId: operation.id, confirm: true,
  });
  assert.equal(rollback.status, 202);
  const rolledBack = await manager.finished();
  assert.equal(rolledBack.status, 'succeeded', rolledBack.message);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), changedSave);
  assert.deepEqual(await readFile(join(world, 'config', 'server-settings.json')), changedSettings);
  assert.equal(docker.status, 'exited');
  assert.deepEqual(docker.calls, []);
});

test('external start during final restore verification leaves recovery blocked as uncertain', skip, async (t) => {
  const { view, manager, hooks, docker } = await lab(t);
  await seedWorld(view);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  assert.equal((await manager.backup()).status, 202);
  const backup = await manager.finished();
  assert.equal(backup.status, 'succeeded');
  const preview = await (await fetch(
    `${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`,
  )).json();

  hooks.afterInstalledDataVerification = () => { docker.status = 'running'; };
  assert.equal((await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId: backup.backupId, confirm: true,
  })).status, 202);
  const interrupted = await manager.finished();
  hooks.afterInstalledDataVerification = null;
  assert.equal(interrupted.status, 'uncertain');
  assert.equal(interrupted.needsAcknowledgement, true);
  assert.ok(interrupted.recovery);
  assert.equal(docker.status, 'running');
  assert.equal((await manager.server()).managementBlocked, true);
});

test('failed rollback preview closes each opened directory handle', skip, async (t) => {
  const { view, manager, docker } = await lab(t);
  await seedWorld(view);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  assert.equal((await manager.backup()).status, 202);
  const backup = await manager.finished();
  assert.equal(backup.status, 'succeeded');
  const preview = await (await fetch(
    `${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`,
  )).json();
  assert.equal((await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId: backup.backupId, confirm: true,
  })).status, 202);
  const restored = await manager.finished();
  assert.equal(restored.status, 'succeeded', restored.message);

  const restoreDirectory = join(view, '.manager', 'restores', id, restored.id);
  const original = join(restoreDirectory, 'original');
  const held = join(restoreDirectory, 'original-held');
  await rename(original, held);
  try {
    const fdCount = async () => (await readdir('/proc/self/fd')).length;
    const before = await fdCount();
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await fetch(
        `${manager.base}/api/servers/${id}/operations/${restored.id}/rollback-preview`,
      );
      assert.equal(response.status, 409);
      await response.text();
    }
    await sleep(50);
    assert.ok((await fdCount()) <= before + 2, 'repeated intermediate path failures must not leak descriptors');
  } finally {
    await rename(held, original);
  }
});

test('keeps a successful restore rollback path after startup changes and manager restart', skip, async (t) => {
  const { view, manager, launch } = await lab(t);
  const world = await seedWorld(view);
  const original = await readFile(join(world, 'saves', 'world.zip'));
  assert.equal((await manager.backup()).status, 202);
  const backup = await manager.finished();
  assert.equal(backup.status, 'succeeded');
  await writeFile(join(world, 'saves', 'world.zip'), zipBytes(['replacement']));
  const changed = await readFile(join(world, 'saves', 'world.zip'));

  const previewResponse = await fetch(`${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`);
  const preview = await previewResponse.json();
  assert.equal((await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId: backup.backupId, confirm: true,
  })).status, 202);
  const restored = await manager.finished();
  assert.equal(restored.status, 'succeeded', restored.message);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), original);

  assert.equal((await manager.run('start')).response.status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  assert.equal((await manager.run('stop')).response.status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  await writeFile(join(world, 'saves', 'world.zip'), zipBytes(['post-start mutation']));
  const postStart = await readFile(join(world, 'saves', 'world.zip'));
  assert.deepEqual((await manager.server()).operation.rollbackRestoreIds, [restored.id]);

  const restarted = await launch();
  assert.deepEqual((await restarted.server()).operation.rollbackRestoreIds, [restored.id]);
  const rollbackResponse = await fetch(`${restarted.base}/api/servers/${id}/operations/${restored.id}/rollback-preview`);
  assert.equal(rollbackResponse.status, 200);
  const rollbackPreview = await rollbackResponse.json();
  assert.equal(rollbackPreview.currentState.find((entry) => entry.name === 'saves').changedSinceRestore, true);
  assert.equal((await restarted.post('rollback', {
    token: rollbackPreview.token, previewToken: rollbackPreview.fingerprint,
    restoreOperationId: restored.id, confirm: true,
  })).status, 202);
  const rolledBack = await restarted.finished();
  assert.equal(rolledBack.status, 'succeeded', rolledBack.message);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), changed);
  assert.deepEqual(await readFile(join(view, '.manager', 'restores', id, restored.id, 'replaced',
    rolledBack.id, 'saves', 'world.zip')), postStart);
});

test('refuses latest-save restoration when staging space is insufficient', skip, async (t) => {
  let lowSpace = false;
  const { view, manager } = await lab(t, {
    statfsFn: async (path) => {
      const current = await readStatfs(path);
      return lowSpace ? { bavail: 0n, bsize: current.bsize } : current;
    },
  });
  const world = await seedWorld(view);
  await utimes(join(world, 'saves', '_autosave1.zip'), 1_700_000_000, 1_700_000_000);
  await utimes(join(world, 'saves', 'world.zip'), 1_700_000_001, 1_700_000_001);
  const original = await readFile(join(world, 'saves', 'world.zip'));
  assert.equal((await manager.backup()).status, 202);
  const backup = await manager.finished();
  assert.equal(backup.status, 'succeeded');
  lowSpace = true;
  const response = await fetch(`${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`);
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /Insufficient free space/);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), original);
});

test('refuses missing fixed-name saves and generation-on-start restore modes', skip, async (t) => {
  const { view, manager, docker } = await lab(t);
  const world = await seedWorld(view);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=missing'];
  assert.equal((await manager.backup()).status, 202);
  const backup = await manager.finished();
  assert.equal(backup.status, 'succeeded');
  const base = `${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`;
  const missing = await fetch(base);
  assert.equal(missing.status, 409);
  assert.match((await missing.json()).error, /fixed save "missing\.zip"/);

  docker.extraEnv = ['GENERATE_NEW_SAVE=true'];
  const generated = await fetch(base);
  assert.equal(generated.status, 409);
  assert.match((await generated.json()).error, /GENERATE_NEW_SAVE=true/);
  assert.deepEqual(docker.calls, []);
  assert.equal((await readdir(join(world, 'saves'))).includes('world.zip'), true);
});

test('rollback preserves changes made after restore but before confirmation', skip, async (t) => {
  const { view, manager, docker } = await lab(t);
  const world = await seedWorld(view);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  const original = await readFile(join(world, 'saves', 'world.zip'));
  assert.equal((await manager.backup()).status, 202);
  const backup = await manager.finished();
  assert.equal(backup.status, 'succeeded');
  const preview = await (await fetch(
    `${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`,
  )).json();
  assert.equal((await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId: backup.backupId, confirm: true,
  })).status, 202);
  const restored = await manager.finished();
  assert.equal(restored.status, 'succeeded', restored.message);

  const external = zipBytes(['external change']);
  await writeFile(join(world, 'saves', 'world.zip'), external);
  const rollback = await fetch(`${manager.base}/api/servers/${id}/operations/${restored.id}/rollback-preview`);
  assert.equal(rollback.status, 200);
  const rollbackPreview = await rollback.json();
  assert.equal(rollbackPreview.currentState.find((entry) => entry.name === 'saves').changedSinceRestore, true);
  assert.equal((await manager.post('rollback', {
    token: rollbackPreview.token, previewToken: rollbackPreview.fingerprint,
    restoreOperationId: restored.id, confirm: true,
  })).status, 202);
  const rolledBack = await manager.finished();
  assert.equal(rolledBack.status, 'succeeded', rolledBack.message);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), original);
  assert.deepEqual(await readFile(join(view, '.manager', 'restores', id, restored.id, 'replaced',
    rolledBack.id, 'saves', 'world.zip')), external);
  assert.deepEqual(docker.calls, []);
});

test('rollback rejects changes after preview and fails closed on changes during replacement', skip, async (t) => {
  const { view, manager, hooks, docker } = await lab(t);
  const world = await seedWorld(view);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  assert.equal((await manager.backup()).status, 202);
  const backup = await manager.finished();
  assert.equal(backup.status, 'succeeded');
  const preview = await (await fetch(
    `${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`,
  )).json();
  assert.equal((await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId: backup.backupId, confirm: true,
  })).status, 202);
  const restored = await manager.finished();
  assert.equal(restored.status, 'succeeded');
  const originalSettings = await readFile(join(world, 'config', 'server-settings.json'));

  const firstPreview = await (await fetch(
    `${manager.base}/api/servers/${id}/operations/${restored.id}/rollback-preview`,
  )).json();
  const externalSave = zipBytes(['change after preview']);
  await writeFile(join(world, 'saves', 'world.zip'), externalSave);
  const staleRollback = await manager.post('rollback', {
    token: firstPreview.token, previewToken: firstPreview.fingerprint,
    restoreOperationId: restored.id, confirm: true,
  });
  assert.equal(staleRollback.status, 409);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), externalSave);

  const confirmedPreview = await (await fetch(
    `${manager.base}/api/servers/${id}/operations/${restored.id}/rollback-preview`,
  )).json();
  hooks.afterRollbackRename = (name, stage) => {
    if (name === 'saves' && stage === 'current-preserved') {
      writeFileSync(join(world, 'config', 'server-settings.json'), '{"name":"changed during rollback"}');
    }
  };
  assert.equal((await manager.post('rollback', {
    token: confirmedPreview.token, previewToken: confirmedPreview.fingerprint,
    restoreOperationId: restored.id, confirm: true,
  })).status, 202);
  const interrupted = await manager.finished();
  hooks.afterRollbackRename = null;
  assert.equal(interrupted.status, 'uncertain');
  assert.equal(interrupted.needsAcknowledgement, true);
  assert.deepEqual(await readFile(join(world, 'config', 'server-settings.json')), Buffer.from('{"name":"changed during rollback"}'));
  assert.deepEqual(await readFile(join(view, '.manager', 'restores', id, restored.id, 'replaced',
    interrupted.id, 'saves', 'world.zip')), externalSave);
  assert.deepEqual(await readFile(join(view, '.manager', 'restores', id, restored.id, 'original',
    'config', 'server-settings.json')), originalSettings);
  assert.equal(docker.status, 'exited');
});

test('caps restore and rollback previews together and releases the cap after errors', skip, async (t) => {
  const { view, manager, hooks } = await lab(t);
  const world = await seedWorld(view);
  const backupResponse = await manager.backup();
  assert.equal(backupResponse.status, 202);
  const backup = await manager.finished();
  assert.equal(backup.status, 'succeeded');
  const preview = await (await fetch(
    `${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`,
  )).json();
  assert.equal((await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId: backup.backupId, confirm: true,
  })).status, 202);
  const restored = await manager.finished();
  assert.equal(restored.status, 'succeeded');

  let entered;
  const scanStarted = new Promise((resolve) => { entered = resolve; });
  let release;
  const heldScan = new Promise((resolve) => { release = resolve; });
  hooks.afterChunk = async () => {
    entered();
    await heldScan;
  };
  const restorePreview = fetch(`${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`);
  await scanStarted;
  const blocked = await fetch(`${manager.base}/api/servers/${id}/operations/${restored.id}/rollback-preview`);
  assert.equal(blocked.status, 503);
  assert.match((await blocked.json()).error, /already running/);
  release();
  assert.equal((await restorePreview).status, 200);

  hooks.afterChunk = async () => { throw new Error('simulated preview read failure'); };
  const failedPreview = await fetch(`${manager.base}/api/servers/${id}/operations/${restored.id}/rollback-preview`);
  assert.notEqual(failedPreview.status, 503);
  hooks.afterChunk = null;
  const retriedPreview = await fetch(`${manager.base}/api/servers/${id}/operations/${restored.id}/rollback-preview`);
  assert.equal(retriedPreview.status, 200);
  assert.ok(await stat(join(world, 'saves', 'world.zip')));
});

test('a restore staging write failure leaves live data untouched and the server stopped', skip, async (t) => {
  const { view, manager, hooks, docker } = await lab(t);
  const world = await seedWorld(view);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  assert.equal((await manager.backup()).status, 202);
  const backup = await manager.finished();
  assert.equal(backup.status, 'succeeded');
  const selectedOriginal = await readFile(join(world, 'saves', 'world.zip'));
  await writeFile(join(world, 'saves', 'world.zip'), zipBytes(['changed']));
  const unchangedLive = await readFile(join(world, 'saves', 'world.zip'));
  let copies = 0;
  hooks.afterChunk = async (name) => {
    if (name === 'world.zip' && ++copies === 2) throw new Error('simulated staging EIO');
  };
  const preview = await (await fetch(
    `${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`,
  )).json();
  assert.equal((await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId: backup.backupId, confirm: true,
  })).status, 202);
  const failed = await manager.finished();
  hooks.afterChunk = null;
  assert.equal(failed.status, 'failed', failed.message);
  assert.equal(failed.needsAcknowledgement, true);
  assert.equal(docker.status, 'exited');
  assert.deepEqual(docker.calls, []);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), unchangedLive);
  assert.notDeepEqual(unchangedLive, selectedOriginal);
});

test('restore rejects stale previews and any changed required mod archive hash without modifying live data', skip, async (t) => {
  const { view, manager, docker } = await lab(t);
  const world = await seedWorld(view);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  assert.equal((await manager.backup()).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  const [{ id: backupId }] = (await manager.backups()).backups;

  const previewResponse = await fetch(`${manager.base}/api/servers/${id}/backups/${backupId}/restore-preview`);
  const preview = await previewResponse.json();
  await writeFile(join(world, 'saves', 'unrelated.zip'), zipBytes());
  const stale = await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId, confirm: true,
  });
  assert.equal(stale.status, 409);
  assert.equal((await manager.server()).operation.action, 'backup');
  assert.equal((await readdir(join(world, 'saves'))).includes('unrelated.zip'), true);

  await writeFile(join(world, 'mods', 'big-mod_1.0.0.zip'), 'changed-mod');
  const mismatch = await fetch(`${manager.base}/api/servers/${id}/backups/${backupId}/restore-preview`);
  assert.equal(mismatch.status, 409);
  assert.match((await mismatch.json()).error, /missing or changed|different hash/);
  assert.deepEqual(docker.calls, []);
});

test('restore rejects unexpected live mod archives during preview', skip, async (t) => {
  const { view, manager, docker } = await lab(t);
  const world = await seedWorld(view);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  assert.equal((await manager.backup()).status, 202);
  const backup = await manager.finished();
  assert.equal(backup.status, 'succeeded');
  await writeFile(join(world, 'mods', 'unrecorded-mod_9.9.9.zip'), 'unrecorded archive');

  const response = await fetch(`${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`);
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /files not recorded/);
  assert.deepEqual(docker.calls, []);
});

test('restore requires an exact source image ID after container review and rechecks during replacement', skip, async (t) => {
  const { view, manager, hooks, docker } = await lab(t);
  const world = await seedWorld(view);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  assert.equal((await manager.backup()).status, 202);
  const backup = await manager.finished();
  assert.equal(backup.status, 'succeeded');
  const original = await readFile(join(world, 'saves', 'world.zip'));

  docker.imageId = 'new-image-id';
  const changedImage = await manager.server();
  assert.ok(changedImage.reviewToken);
  assert.equal((await fetch(`${manager.base}/api/servers/${id}/review/${changedImage.reviewToken}`, {
    method: 'POST',
  })).status, 200);
  const mismatch = await fetch(`${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`);
  assert.equal(mismatch.status, 409);
  assert.match((await mismatch.json()).error, /different or unidentified Factorio image/);

  docker.imageId = 'image-id';
  const resetImage = await manager.server();
  assert.ok(resetImage.reviewToken);
  assert.equal((await fetch(`${manager.base}/api/servers/${id}/review/${resetImage.reviewToken}`, {
    method: 'POST',
  })).status, 200);
  const preview = await (await fetch(
    `${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`,
  )).json();
  hooks.afterRestoreRename = (name, stage) => {
    if (name === 'saves' && stage === 'original-moved') docker.imageId = 'changed-during-restore';
  };
  assert.equal((await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId: backup.backupId, confirm: true,
  })).status, 202);
  const interrupted = await manager.finished();
  hooks.afterRestoreRename = null;
  assert.equal(interrupted.status, 'uncertain');
  assert.match(interrupted.message, /image|loading mode|container/i);
  assert.deepEqual(await readFile(join(view, '.manager', 'restores', id, interrupted.id, 'original', 'saves', 'world.zip')), original);
  assert.equal(await stat(join(world, 'saves')).then(() => true, () => false), false);
  assert.equal(docker.status, 'exited');
});

test('latest-save restore refuses filesystem rounding that changes close timestamp order', skip, async (t) => {
  const { view, manager, docker } = await lab(t, {
    utimesFn: async (path, atime, mtime) => utimes(path, Math.floor(atime), Math.floor(mtime)),
  });
  const world = await seedWorld(view);
  const saves = join(world, 'saves');
  await writeFile(join(saves, 'world.zip'), zipBytes(['still-live']));
  const unchanged = await readFile(join(saves, 'world.zip'));
  await utimes(join(saves, '_autosave1.zip'), 1_700_000_000.1, 1_700_000_000.1);
  await utimes(join(saves, 'world.zip'), 1_700_000_000.2, 1_700_000_000.2);
  assert.equal((await manager.backup()).status, 202);
  const backup = await manager.finished();
  assert.equal(backup.status, 'succeeded');
  const preview = await (await fetch(
    `${manager.base}/api/servers/${id}/backups/${backup.backupId}/restore-preview`,
  )).json();
  assert.equal(preview.target, 'world.zip');

  assert.equal((await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId: backup.backupId, confirm: true,
  })).status, 202);
  const failed = await manager.finished();
  assert.equal(failed.status, 'failed');
  assert.match(failed.message, /timestamp order|latest-save selection/);
  assert.deepEqual(await readFile(join(saves, 'world.zip')), unchanged);
  assert.equal(docker.status, 'exited');
});

test('preserves the inspected upstream latest-save order and fails closed on tied timestamps', skip, async (t) => {
  const { view, manager, docker } = await lab(t);
  const world = await seedWorld(view);
  const saves = join(world, 'saves');
  await utimes(join(saves, '_autosave1.zip'), 1_700_000_000, 1_700_000_000);
  await utimes(join(saves, 'world.zip'), 1_700_000_100, 1_700_000_100);
  assert.equal((await manager.backup()).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  const [{ id: backupId }] = (await manager.backups()).backups;
  await writeFile(join(saves, 'world.zip'), zipBytes(['replacement']));
  const previewResponse = await fetch(`${manager.base}/api/servers/${id}/backups/${backupId}/restore-preview`);
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.loadingMode.selection, 'latest-save');
  assert.equal(preview.loadingMode.loadLatestSave, true, 'upstream defaults LOAD_LATEST_SAVE to true');
  assert.equal(preview.target, 'world.zip');

  assert.equal((await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId, confirm: true,
  })).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  const restoredWorld = await stat(join(saves, 'world.zip'));
  const restoredAutosave = await stat(join(saves, '_autosave1.zip'));
  assert.ok(restoredWorld.mtimeMs > restoredAutosave.mtimeMs);

  const latest = new Date('2024-01-01T00:00:00Z');
  await utimes(join(saves, '_autosave1.zip'), latest, latest);
  await utimes(join(saves, 'world.zip'), latest, latest);
  assert.equal((await manager.backup()).status, 202);
  const tiedBackup = await manager.finished();
  assert.equal(tiedBackup.status, 'succeeded');
  const tied = await fetch(`${manager.base}/api/servers/${id}/backups/${tiedBackup.backupId}/restore-preview`);
  assert.equal(tied.status, 409);
  assert.match((await tied.json()).error, /tied save timestamps/);
  assert.deepEqual(docker.calls, []);
});

test('interrupted directory replacement remains stopped and can be explicitly rolled back', skip, async (t) => {
  const { view, manager, hooks, docker } = await lab(t);
  const world = await seedWorld(view);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  const original = await readFile(join(world, 'saves', 'world.zip'));
  assert.equal((await manager.backup()).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  const [{ id: backupId }] = (await manager.backups()).backups;
  await writeFile(join(world, 'saves', 'world.zip'), zipBytes(['changed']));
  const changed = await readFile(join(world, 'saves', 'world.zip'));

  const preview = await (await fetch(`${manager.base}/api/servers/${id}/backups/${backupId}/restore-preview`)).json();
  hooks.afterRestoreRename = (name, stage) => {
    if (name === 'saves' && stage === 'replacement-installed') throw new Error('simulated interruption');
  };
  assert.equal((await manager.post('restore', {
    token: preview.token, previewToken: preview.fingerprint, backupId, confirm: true,
  })).status, 202);
  const interrupted = await manager.finished();
  hooks.afterRestoreRename = null;
  assert.equal(interrupted.status, 'uncertain');
  assert.equal(interrupted.needsAcknowledgement, true);
  assert.equal(docker.status, 'exited');
  assert.equal((await manager.attempt('start')).status, 409);

  const rollbackPreviewResponse = await fetch(`${manager.base}/api/servers/${id}/operations/${interrupted.id}/rollback-preview`);
  const rollbackPreviewText = await rollbackPreviewResponse.text();
  assert.equal(rollbackPreviewResponse.status, 200, rollbackPreviewText);
  const rollbackPreview = JSON.parse(rollbackPreviewText);
  assert.equal((await manager.post('rollback', {
    token: rollbackPreview.token, previewToken: rollbackPreview.fingerprint,
    restoreOperationId: interrupted.id, confirm: true,
  })).status, 202);
  const rolledBack = await manager.finished();
  assert.equal(rolledBack.status, 'succeeded', rolledBack.message);
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), changed);
  assert.notDeepEqual(await readFile(join(world, 'saves', 'world.zip')), original);
  assert.equal(docker.status, 'exited');
  assert.deepEqual(docker.calls, []);
});

test('a second adopted server\'s successful or failed lifecycle operation never releases the backup lock', skip, async (t) => {
  const { docker, view, manager, hooks } = await lab(t, {}, { second: true });
  await seedWorld(view);
  const other = docker.second;
  const base = `${manager.base}/api/servers/${secondId}`;
  const servers = async () => (await (await fetch(`${manager.base}/api/servers`)).json()).servers;
  const control = async (action) => {
    const server = (await servers()).find((entry) => entry.id === secondId);
    assert.equal(server.lifecycle.actions[action].available, true, action);
    const response = await fetch(`${base}/operations/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: server.lifecycle.actions[action].token, confirm: true }),
    });
    assert.equal(response.status, 202);
    for (let i = 0; i < 100; i++) {
      const { operation } = await (await fetch(`${base}/operation`)).json();
      if (operation.status !== 'running') return operation;
      await sleep(25);
    }
    throw new Error('operation did not finish');
  };
  const thirdBackup = async () => {
    const response = await fetch(`${base}/operations/backup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'f'.repeat(64) }),
    });
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /Another backup is already running/);
  };
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  hooks.afterChunk = () => gate;
  assert.equal((await manager.backup()).status, 202);
  await thirdBackup();
  assert.equal((await control('start')).status, 'succeeded');
  await thirdBackup();
  assert.equal((await control('stop')).status, 'succeeded');
  await thirdBackup();
  other.start = 'refuse';
  assert.equal((await control('start')).status, 'failed');
  await thirdBackup();
  release();
  assert.equal((await manager.finished()).status, 'succeeded');
  assert.deepEqual(docker.calls, []);
  const finished = await fetch(`${base}/operations/backup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'f'.repeat(64) }),
  });
  assert.notEqual((await finished.json()).error?.match(/Another backup/)?.[0], 'Another backup');
});

test('listing marks a backup invalid when a copied config or mod settings file is missing, truncated or not a regular file', skip, async (t) => {
  const { view, manager } = await lab(t);
  await seedWorld(view);
  assert.equal((await manager.backup()).status, 202);
  assert.equal((await manager.finished()).status, 'succeeded');
  const [{ id: backupName }] = (await manager.backups()).backups;
  const stored = join(view, '.manager', 'backups', id, backupName);
  const status = async () => (await manager.backups()).backups[0].status;
  assert.equal(await status(), 'complete');
  for (const [folder, name] of [['config', 'server-settings.json'], ['mods', 'mod-list.json'], ['saves', 'world.zip']]) {
    const path = join(stored, folder, name);
    const original = await readFile(path);
    await writeFile(path, original.subarray(0, original.length - 1));
    assert.equal(await status(), 'invalid', `${folder} truncated`);
    await writeFile(path, original);
    assert.equal(await status(), 'complete');
    await rm(path);
    assert.equal(await status(), 'invalid', `${folder} deleted`);
    await symlink(join(view, 'world', 'saves', 'notes.txt'), path);
    assert.equal(await status(), 'invalid', `${folder} symlink`);
    await rm(path);
    await mkdir(path);
    assert.equal(await status(), 'invalid', `${folder} directory`);
    await rm(path, { recursive: true });
    await writeFile(path, original);
    assert.equal(await status(), 'complete');
  }
});

test('allows restore when Factorio 2.1+ / Space Age / container-bundled mods are enabled without mod-dir archives, while blocking missing custom mods, and records readable history', skip, async (t) => {
  const { view, manager, docker } = await lab(t);
  const world = await seedWorld(view);
  docker.archiveFiles = {
    '/opt/factorio/data/future-dlc/info.json': JSON.stringify({ name: 'future-dlc', version: '2.1.0' }),
  };
  await writeFile(join(world, 'mods', 'mod-list.json'), JSON.stringify({
    mods: [
      { name: 'base', enabled: true },
      { name: 'elevated-rails', enabled: true },
      { name: 'quality', enabled: true },
      { name: 'recycler', enabled: true },
      { name: 'space-age', enabled: true },
      { name: 'future-dlc', enabled: true },
    ],
  }));
  assert.equal((await manager.backup()).status, 202);
  const dlcBackup = await manager.finished();
  assert.equal(dlcBackup.status, 'succeeded', dlcBackup.message);

  const previewOk = await fetch(`${manager.base}/api/servers/${id}/backups/${dlcBackup.backupId}/restore-preview`);
  assert.equal(previewOk.status, 200);
  const previewBody = await previewOk.json();
  const restoreRes = await manager.post('restore', {
    token: previewBody.token,
    previewToken: previewBody.fingerprint,
    backupId: dlcBackup.backupId,
    confirm: true,
  });
  assert.equal(restoreRes.status, 202);
  const restoreOp = await manager.finished();
  assert.equal(restoreOp.status, 'succeeded');
  assert.ok(restoreOp.rollbackTargets.some((target) => target.id === restoreOp.id && target.label.startsWith('Restore backup')));

  const historyRes = await fetch(`${manager.base}/api/servers/${id}/history`);
  assert.equal(historyRes.status, 200);
  const historyData = await historyRes.json();
  assert.ok(Array.isArray(historyData.entries) && historyData.entries.length >= 2);
  const restoreHistory = historyData.entries.find((entry) => entry.id === restoreOp.id);
  assert.ok(restoreHistory);
  assert.equal(restoreHistory.rollbackAvailable, true);
  assert.ok(restoreHistory.label.startsWith('Restore backup'));
  assert.ok(historyData.entries.some((entry) => entry.action === 'backup' && entry.label === 'Create offline backup'));

  // An enabled custom mod without an archived .zip hash is still blocked.
  await writeFile(join(world, 'mods', 'mod-list.json'), JSON.stringify({
    mods: [
      { name: 'base', enabled: true },
      { name: 'space-age', enabled: true },
      { name: 'recycler', enabled: true },
      { name: 'custom-mod', enabled: true },
    ],
  }));
  assert.equal((await manager.backup()).status, 202);
  const customBackup = await manager.finished();
  assert.equal(customBackup.status, 'succeeded', customBackup.message);

  const blocked = await fetch(`${manager.base}/api/servers/${id}/backups/${customBackup.backupId}/restore-preview`);
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).error, /Enabled mod "custom-mod" has no archived hash/);
});

test('clears legacy hasStarted selection locks on rollback/start and rejects unsafe staged upload deletions', skip, async (t) => {
  const { docker, directory, view, manager, launch } = await lab(t);
  docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];
  const world = await seedWorld(view);
  const original = await readFile(join(world, 'saves', 'world.zip'));

  const uploaded = await fetch(`${manager.base}/api/servers/${id}/uploads`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Save-Name': 'legacy.zip' },
    body: zipBytes(['legacy/level.dat']),
  });
  const { upload } = await uploaded.json();
  const preview = await (await fetch(`${manager.base}/api/servers/${id}/uploads/${upload.id}/selection-preview`)).json();
  assert.equal((await manager.post('select', {
    token: preview.token, previewToken: preview.fingerprint, uploadId: upload.id, confirm: true,
  })).status, 202);
  const selected = await manager.finished();
  assert.equal(selected.status, 'succeeded');

  // Simulate a legacy journal record created before auto-clear that still has hasStarted: true
  const journalPath = join(directory, 'operations.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8'));
  journal.operations[id].selection.hasStarted = true;
  await writeFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  const restarted = await launch();

  // Even when world.zip differs from acceptedSha256, legacy hasStarted: true lock clears instead of blocking
  await writeFile(join(world, 'saves', 'world.zip'), zipBytes(['modified-after-start/level.dat']));
  await restarted.run('start');
  const started = await restarted.finished();
  assert.equal(started.status, 'succeeded', started.message);
  assert.equal(started.selection, undefined);
  await restarted.run('stop');
  assert.equal((await restarted.finished()).status, 'succeeded');

  // Rollback back to original save also works cleanly without selection blocking
  const rbPreview = await (await fetch(`${restarted.base}/api/servers/${id}/operations/${selected.id}/rollback-preview`)).json();
  assert.equal((await restarted.post('rollback', {
    token: rbPreview.token, previewToken: rbPreview.fingerprint, restoreOperationId: selected.id, confirm: true,
  })).status, 202);
  const rolled = await restarted.finished();
  assert.equal(rolled.status, 'succeeded');
  assert.deepEqual(await readFile(join(world, 'saves', 'world.zip')), original);

  // Symlinked staged upload directory fails closed on DELETE
  const badId = 'incomplete-11111111-1111-4111-8111-111111111111';
  await symlink(world, join(view, '.manager', 'uploads', id, badId));
  const symDel = await fetch(`${restarted.base}/api/servers/${id}/uploads/${badId}`, { method: 'DELETE' });
  assert.equal(symDel.status, 409);
  const missingDel = await fetch(`${restarted.base}/api/servers/${id}/uploads/22222222-2222-4222-8222-222222222222`, { method: 'DELETE' });
  assert.equal(missingDel.status, 404);
});
