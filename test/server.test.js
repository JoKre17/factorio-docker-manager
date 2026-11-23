import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';

async function listen(app, ...args) {
  await new Promise((resolve, reject) => {
    app.once('error', reject);
    app.listen(...args, resolve);
  });
}

function close(app) {
  return new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
}

test('serves the dashboard and health endpoint without exposing management operations', async (t) => {
  const app = createApp();
  await listen(app, 0, '127.0.0.1');
  t.after(() => close(app));
  const base = `http://127.0.0.1:${app.address().port}`;
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /not implemented yet/);
  const health = await fetch(`${base}/healthz`);
  assert.deepEqual(await health.json(), { status: 'ok' });
  assert.equal((await fetch(`${base}/servers`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${base}/servers`)).status, 404);
});

test('discovers matching running and stopped containers without exposing configuration secrets', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-manager-test-'));
  const socketPath = join(directory, 'docker.sock');
  const runningId = 'a'.repeat(64);
  const stoppedId = 'b'.repeat(64);
  const calls = [];
  const docker = createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`);
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/containers/json?all=1') {
      response.end(JSON.stringify([
        { Id: runningId, Image: 'factoriotools/factorio:stable', Ports: [{ IP: '0.0.0.0', PublicPort: 34197, PrivatePort: 34197, Type: 'udp' }] },
        { Id: stoppedId, Image: 'docker.io/factoriotools/factorio:2.0', Ports: [] },
        { Id: 'c'.repeat(64), Image: 'example/factorio:stable', Ports: [] },
      ]));
      return;
    }
    const running = request.url === `/containers/${runningId}/json`;
    response.end(JSON.stringify({
      Name: running ? '/world-a' : '/world-b',
      State: { Status: running ? 'running' : 'exited', Running: running, ExitCode: running ? 0 : 7, Health: running ? { Status: 'healthy' } : undefined, StartedAt: 'start', FinishedAt: 'finish' },
      Config: { Labels: { 'factorio.version': '2.0.0' }, Env: ['SECRET=do-not-expose'] },
      HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge' },
      Mounts: [{ Type: 'bind', Source: '/test/world', Destination: '/factorio', RW: true }],
    }));
  });
  await listen(docker, socketPath);
  const app = createApp({ dockerSocketPath: socketPath });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await close(docker);
    await rm(directory, { recursive: true });
  });

  const base = `http://127.0.0.1:${app.address().port}`;
  const response = await fetch(`${base}/api/servers`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  assert.doesNotMatch(body, /SECRET|do-not-expose/);
  const { servers } = JSON.parse(body);
  assert.equal(servers.length, 2);
  assert.deepEqual(servers[0], {
    id: runningId, name: 'world-a', image: 'factoriotools/factorio:stable', version: '2.0.0',
    state: 'running', health: 'healthy', exitCode: null, startedAt: 'start', finishedAt: 'finish',
    restartPolicy: 'no', networkMode: 'bridge',
    ports: [{ ip: '0.0.0.0', hostPort: 34197, containerPort: 34197, protocol: 'udp' }],
    mounts: [{ type: 'bind', source: '/test/world', destination: '/factorio', readWrite: true, name: null }],
  });
  assert.equal(servers[1].state, 'exited');
  assert.equal(servers[1].exitCode, 7);
  assert.equal(servers[1].health, null);
  assert.deepEqual(new Set(calls), new Set([
    'GET /containers/json?all=1',
    `GET /containers/${runningId}/json`,
    `GET /containers/${stoppedId}/json`,
  ]));
  assert.equal((await fetch(`${base}/api/servers`, { method: 'POST' })).status, 405);
});

test('reports Docker failures instead of returning an empty inventory', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-manager-test-'));
  const app = createApp({ dockerSocketPath: join(directory, 'missing.sock') });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await rm(directory, { recursive: true });
  });
  const response = await fetch(`http://127.0.0.1:${app.address().port}/api/servers`);
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Docker discovery failed/);
});

test('reports invalid Docker responses and containers removed during discovery', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-manager-test-'));
  const socketPath = join(directory, 'docker.sock');
  let invalidList = true;
  const docker = createServer((request, response) => {
    if (request.url === '/containers/json?all=1') {
      response.end(invalidList ? '{}' : JSON.stringify([
        { Id: 'a'.repeat(64), Image: 'factoriotools/factorio:stable', Ports: [] },
      ]));
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await listen(docker, socketPath);
  const app = createApp({ dockerSocketPath: socketPath });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await close(docker);
    await rm(directory, { recursive: true });
  });
  const url = `http://127.0.0.1:${app.address().port}/api/servers`;
  let response = await fetch(url);
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Invalid Docker container list/);
  invalidList = false;
  response = await fetch(url);
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /HTTP 404/);
});
