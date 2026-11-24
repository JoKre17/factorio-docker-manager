import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import vm from 'node:vm';
import { createApp } from '../src/server.js';

const id = 'a'.repeat(64);
const selfId = 'b'.repeat(12);
const managerId = 'b'.repeat(64);

const listen = (server, ...args) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(...args, resolve);
});
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Simulated Docker daemon with one adopted-looking Factorio candidate and verified bind-mount ownership.
async function lab(t, appOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-lifecycle-'));
  const view = join(directory, 'view');
  await mkdir(view, { mode: 0o700 });
  await mkdir(join(view, 'world'));
  const socketPath = join(directory, 'docker.sock');
  const mount = { Type: 'bind', Source: '/host-data/world', Destination: '/factorio', RW: true };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };
  const docker = {
    status: 'exited', exitCode: 0, startedAt: 'start-0', restart: 'no', starts: 0, calls: [],
    stop: 'ok', start: 'ok', otherMounts: [], gate: null, inspections: 0,
  };
  const daemon = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const { url, method } = request;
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
        { Id: managerId, Image: 'manager', Mounts: [managerMount] }, ...docker.otherMounts,
      ]));
    }
    if (url === `/containers/${id}/json`) {
      docker.onInspect?.(++docker.inspections);
      return response.end(JSON.stringify({
        Id: id, Image: 'image-id', Name: '/world',
        State: { Status: docker.status, Running: docker.status === 'running', ExitCode: docker.exitCode, StartedAt: docker.startedAt, FinishedAt: docker.finishedAt ?? 'f' },
        Config: { Image: 'factoriotools/factorio:stable', Env: ['SECRET=hidden'] },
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
    settleMs: 0, stopTimeoutSeconds: 1, requestMarginMs: 1000, ...appOptions,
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
        for (let i = 0; i < 100; i++) {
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
  return { docker, directory, manager, launch, options };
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

test('dashboard shows acknowledgement for every blocking operation result', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  const element = () => {
    const node = { children: [], listeners: {}, style: {}, hidden: false, textContent: '', className: '',
      append(...items) { node.children.push(...items); }, replaceChildren(...items) { node.children = items; },
      addEventListener(name, handler) { node.listeners[name] = handler; },
      insertRow() { const row = element(); node.children.push(row); return row; },
      insertCell() { const cell = element(); node.children.push(cell); return cell; } };
    return node;
  };
  const operation = (extra) => ({ id: 'o1', action: 'stop', status: 'failed', phase: 'finished', message: 'x', warnings: [], acknowledged: false, ...extra });
  const buttons = async (value) => {
    const elements = new Map();
    const server = { id: 'a'.repeat(64), name: 'world', image: 'i', version: null, state: 'exited', health: null, exitCode: 0, restartPolicy: 'no',
      networkMode: 'bridge', ports: [], mounts: [], adopted: true, registrationStatus: 'adopted', managementBlockReason: 'blocked',
      lifecycle: { blockedReason: 'blocked', actions: {}, restartPolicyWarning: null }, operation: value };
    const sandbox = {
      document: { getElementById: (name) => { if (!elements.has(name)) elements.set(name, element()); return elements.get(name); },
        createElement: element },
      fetch: async () => ({ ok: true, json: async () => ({ servers: [server] }) }),
      setInterval() {}, confirm: () => true, Date, JSON, Object, console,
    };
    vm.runInNewContext(script, sandbox);
    await sleep(20);
    const found = [];
    const walk = (node) => { if (node.textContent?.includes('acknowledge')) found.push(node); node.children?.forEach(walk); };
    walk(elements.get('servers'));
    return found.length;
  };
  for (const status of ['failed', 'succeeded', 'uncertain', 'interrupted']) {
    assert.equal(await buttons(operation({ status, needsAcknowledgement: true })), 1, status);
  }
  assert.equal(await buttons(operation({ status: 'succeeded', needsAcknowledgement: false })), 0);
});
