import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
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
  assert.match(page.headers.get('content-type') || '', /^text\/html/);
  const csp = page.headers.get('content-security-policy') || '';
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
  const html = await page.text();
  assert.match(html, /Factorio Docker Manager/);
  const health = await fetch(`${base}/healthz`);
  assert.deepEqual(await health.json(), { status: 'ok' });
  assert.equal((await fetch(`${base}/servers`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${base}/mods`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${base}/api/servers/${'a'.repeat(64)}/adopt`)).headers.get('allow'), 'POST');
  assert.equal((await fetch(`${base}/api/servers`, { method: 'POST' })).headers.get('allow'), 'GET');
  assert.equal((await fetch(`${base}/servers`)).status, 404);
  assert.equal((await fetch(`${base}/unknown`)).status, 404);
  assert.equal((await fetch(`${base}/servers/not-a-hex-id`)).status, 404);
  assert.equal((await fetch(`${base}/servers/${'a'.repeat(64)}/badtab`)).status, 404);

  for (const spaPath of [
    '/create',
    '/templates',
    '/mods',
    '/audit',
    `/servers/${'a'.repeat(64)}`,
    `/servers/${'a'.repeat(64)}/mods`,
    `/servers/${'a'.repeat(64)}/updates`,
  ]) {
    const spaRes = await fetch(`${base}${spaPath}`);
    assert.equal(spaRes.status, 200, spaPath);
    assert.match(spaRes.headers.get('content-type') || '', /^text\/html/);
    const spaCsp = spaRes.headers.get('content-security-policy') || '';
    assert.match(spaCsp, /script-src 'self'/);
    assert.doesNotMatch(spaCsp, /script-src[^;]*'unsafe-inline'/);
    assert.match(await spaRes.text(), /Factorio Docker Manager/);
  }
});

test('serves SPA /assets/* with allowlisted MIME types and blocks path traversal and symlinks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factorio-manager-static-'));
  const assetsDir = join(dir, 'assets');
  const outsideFile = join(dir, 'secret.txt');
  await mkdir(assetsDir, { recursive: true });
  await writeFile(join(dir, 'index.html'), '<!doctype html><html><title>Factorio Docker Manager</title><div id="root"></div></html>');
  await writeFile(join(assetsDir, 'app-123.js'), 'console.log("ok");');
  await writeFile(join(assetsDir, 'app-123.css'), 'body{color:#fff}');
  await writeFile(join(assetsDir, 'icon.svg'), '<svg></svg>');
  await writeFile(join(assetsDir, 'manifest.json'), '{}');
  await writeFile(join(assetsDir, 'disallowed.txt'), 'nope');
  await writeFile(outsideFile, 'top-secret');
  await symlink(outsideFile, join(assetsDir, 'escape.js'));

  const app = createApp({ staticDir: dir });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await rm(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${app.address().port}`;
  const js = await fetch(`${base}/assets/app-123.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type') || '', /javascript/);
  assert.equal(js.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(await js.text(), 'console.log("ok");');

  const css = await fetch(`${base}/assets/app-123.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type') || '', /^text\/css/);

  const svg = await fetch(`${base}/assets/icon.svg`);
  assert.equal(svg.status, 200);
  assert.equal(svg.headers.get('content-type'), 'image/svg+xml');

  const jsonAsset = await fetch(`${base}/assets/manifest.json`);
  assert.equal(jsonAsset.status, 200);
  assert.match(jsonAsset.headers.get('content-type') || '', /^application\/json/);

  assert.equal((await fetch(`${base}/assets/disallowed.txt`)).status, 404);
  assert.equal((await fetch(`${base}/assets/escape.js`)).status, 404);
  assert.equal((await fetch(`${base}/assets/../../etc/passwd`)).status, 404);
  assert.equal((await fetch(`${base}/assets/%2e%2e/secret.txt`)).status, 404);
  assert.equal((await fetch(`${base}/assets/missing.js`)).status, 404);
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
      Id: running ? runningId : stoppedId,
      Name: running ? '/world-a' : '/world-b',
      Image: `sha256:${'d'.repeat(64)}`,
      State: { Status: running ? 'running' : 'exited', Running: running, ExitCode: running ? 0 : 7, Health: running ? { Status: 'healthy' } : undefined, StartedAt: 'start', FinishedAt: 'finish' },
      Config: {
        Image: running ? 'factoriotools/factorio:stable' : 'docker.io/factoriotools/factorio:2.0',
        Labels: { 'factorio.version': '2.0.0' },
        Env: ['SECRET=do-not-expose'],
      },
      HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null },
      Mounts: [{ Type: 'bind', Source: '/test/world', Destination: '/factorio', RW: true }],
    }));
  });
  await listen(docker, socketPath);
  const app = createApp({ dockerSocketPath: socketPath, stateFilePath: join(directory, 'registrations.json') });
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
    id: runningId, name: 'world-a', image: 'factoriotools/factorio:stable', imageId: `sha256:${'d'.repeat(64)}`, version: '2.0.0',
    state: 'running', health: 'healthy', exitCode: null, startedAt: 'start', finishedAt: 'finish',
    restartPolicy: 'no', restartRetries: null, networkMode: 'bridge',
    portBindings: {},
    ports: [{ ip: '0.0.0.0', hostPort: 34197, containerPort: 34197, protocol: 'udp' }],
    mounts: [{ type: 'bind', source: '/test/world', destination: '/factorio', readWrite: true, name: null }],
    networking: {
      networkMode: 'bridge',
      isHostNetwork: false,
      gamePort: 34197,
      rconPort: 27015,
      dockerHost: null,
      localEndpoints: [],
      configured: [],
      published: [{
        role: 'game',
        hostIp: '0.0.0.0',
        hostPort: 34197,
        ephemeral: false,
        containerPort: 34197,
        protocol: 'udp',
        address: '0.0.0.0:34197/udp',
        source: 'container-ports',
      }],
      advertised: {
        status: 'unknown',
        endpoints: [],
        reachability: 'unverified',
        note: 'No advertised endpoint is configured. External reachability is not tested or verified.',
      },
      rcon: { port: 27015, exposed: false, privateOnly: true, warnings: [] },
      conflicts: [],
      warnings: [],
    },
    adopted: false, registrationStatus: 'discovered',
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
  const app = createApp({
    dockerSocketPath: join(directory, 'missing.sock'),
    stateFilePath: join(directory, 'registrations.json'),
  });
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
  let duplicateIdentity = false;
  const docker = createServer((request, response) => {
    if (request.url === '/containers/json?all=1') {
      response.end(invalidList ? '{}' : JSON.stringify(duplicateIdentity
        ? [
          { Id: 'a'.repeat(64), Image: 'factoriotools/factorio:stable', Ports: [] },
          { Id: 'a'.repeat(64), Image: 'factoriotools/factorio:stable', Ports: [] },
        ]
        : [{ Id: 'a'.repeat(64), Image: 'factoriotools/factorio:stable', Ports: [] }]));
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await listen(docker, socketPath);
  const app = createApp({ dockerSocketPath: socketPath, stateFilePath: join(directory, 'registrations.json') });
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
  duplicateIdentity = true;
  response = await fetch(url);
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Ambiguous Docker container identity/);
});

test('adopts a stopped candidate explicitly and preserves a credential-free registration across app restarts', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-manager-test-'));
  const socketPath = join(directory, 'docker.sock');
  const stateFilePath = join(directory, 'registrations.json');
  const id = 'e'.repeat(64);
  const imageId = `sha256:${'f'.repeat(64)}`;
  const dockerMethods = [];
  const docker = createServer((request, response) => {
    dockerMethods.push(request.method);
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/containers/json?all=1') {
      response.end(JSON.stringify([
        { Id: id, Image: 'factoriotools/factorio:2.0', Ports: [] },
      ]));
      return;
    }
    response.end(JSON.stringify({
      Id: id,
      Image: imageId,
      Name: '/stopped-world',
      State: { Status: 'exited', Running: false, ExitCode: 0 },
      Config: {
        Image: 'factoriotools/factorio:2.0',
        Labels: { 'factorio.version': '2.0.0' },
        Env: ['RCON_PASSWORD=secret-value'],
      },
      HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null },
      Mounts: [{ Type: 'bind', Source: '/test/stopped-world', Destination: '/factorio', RW: true }],
    }));
  });
  await listen(docker, socketPath);
  let app = createApp({ dockerSocketPath: socketPath, stateFilePath });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await close(docker);
    await rm(directory, { recursive: true });
  });

  const base = `http://127.0.0.1:${app.address().port}`;
  let response = await fetch(`${base}/api/servers/${id}/adopt`, { method: 'POST' });
  assert.equal(response.status, 201);
  const body = await response.text();
  assert.doesNotMatch(body, /RCON_PASSWORD|secret-value/);
  const { registration } = JSON.parse(body);
  assert.equal(registration.id, id);
  assert.equal(registration.imageId, imageId);
  assert.equal(registration.version, '2.0.0');
  assert.deepEqual(registration.mounts, [
    { type: 'bind', source: '/test/stopped-world', destination: '/factorio', readWrite: true, name: null },
  ]);
  assert.equal(registration.state, undefined);
  assert.equal((await fetch(`${base}/api/servers/${id}/adopt`, { method: 'POST' })).status, 409);
  assert.deepEqual(new Set(dockerMethods), new Set(['GET']));

  response = await fetch(`${base}/api/servers`);
  let { servers } = await response.json();
  assert.equal(servers[0].state, 'exited');
  assert.equal(servers[0].adopted, true);
  assert.equal(servers[0].registrationStatus, 'adopted');
  assert.equal(servers[0].managementBlocked, true);
  assert.match(servers[0].managementBlockReason, /not verified/);

  const saved = await readFile(stateFilePath, 'utf8');
  assert.doesNotMatch(saved, /RCON_PASSWORD|secret-value|Env/);
  assert.equal((await stat(stateFilePath)).mode & 0o777, 0o600);

  await close(app);
  app = createApp({ dockerSocketPath: socketPath, stateFilePath });
  await listen(app, 0, '127.0.0.1');
  response = await fetch(`http://127.0.0.1:${app.address().port}/api/servers`);
  ({ servers } = await response.json());
  assert.equal(servers[0].adopted, true);
  assert.equal(servers[0].registeredAt, registration.registeredAt);
});

test('shows missing registrations separately from same-name replacement containers', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-manager-test-'));
  const socketPath = join(directory, 'docker.sock');
  const stateFilePath = join(directory, 'registrations.json');
  const oldId = '1'.repeat(64);
  const replacementId = '2'.repeat(64);
  let candidates = [{ Id: oldId, Image: 'factoriotools/factorio:stable', Ports: [] }];
  const docker = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/containers/json?all=1') {
      response.end(JSON.stringify(candidates));
      return;
    }
    const id = request.url.split('/')[2];
    response.end(JSON.stringify({
      Id: id,
      Image: `sha256:${'3'.repeat(64)}`,
      Name: '/same-name',
      State: { Status: 'running', Running: true, ExitCode: 0 },
      Config: { Image: 'factoriotools/factorio:stable', Labels: {} },
      HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null },
      Mounts: [{ Type: 'bind', Source: `/test/${id}`, Destination: '/factorio', RW: true }],
    }));
  });
  await listen(docker, socketPath);
  const app = createApp({ dockerSocketPath: socketPath, stateFilePath });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await close(docker);
    await rm(directory, { recursive: true });
  });

  const base = `http://127.0.0.1:${app.address().port}`;
  assert.equal((await fetch(`${base}/api/servers/${oldId}/adopt`, { method: 'POST' })).status, 201);
  candidates = [{ Id: replacementId, Image: 'factoriotools/factorio:stable', Ports: [] }];
  const response = await fetch(`${base}/api/servers`);
  const { servers } = await response.json();
  const oldRegistration = servers.find((server) => server.id === oldId);
  const replacement = servers.find((server) => server.id === replacementId);
  assert.equal(oldRegistration.state, 'missing');
  assert.equal(oldRegistration.registrationStatus, 'missing');
  assert.equal(replacement.name, 'same-name');
  assert.equal(replacement.adopted, false);
  assert.equal(replacement.registrationStatus, 'discovered');
  assert.equal((await fetch(`${base}/api/servers/${replacementId}/adopt`, { method: 'POST' })).status, 409);
});

test('reports drift, blocks conflicts, and accepts only a fresh explicit review', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-manager-test-'));
  const socketPath = join(directory, 'docker.sock');
  const stateFilePath = join(directory, 'registrations.json');
  const id = '5'.repeat(64);
  const otherId = '6'.repeat(64);
  let conflict = false;
  let hostPort = '34197';
  let restart = 'no';
  const docker = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/containers/json?all=1') {
      response.end(JSON.stringify([
        { Id: id, Image: 'factoriotools/factorio:stable', Ports: [], Mounts: [] },
        { Id: otherId, Image: 'unrelated:latest', Mounts: conflict
          ? [{ Type: 'bind', Source: '/test/world/subdir', Destination: '/data' }] : [] },
      ]));
      return;
    }
    response.end(JSON.stringify({
      Id: id, Image: `sha256:${'7'.repeat(64)}`, Name: '/world',
      State: { Status: 'exited', Running: false, ExitCode: 0 },
      Config: { Image: 'factoriotools/factorio:stable', Labels: {} },
      HostConfig: { RestartPolicy: { Name: restart }, NetworkMode: 'bridge',
        PortBindings: { '34197/udp': [{ HostIp: '', HostPort: hostPort }] } },
      Mounts: [{ Type: 'bind', Source: '/test/world', Destination: '/factorio', RW: true }],
    }));
  });

  await listen(docker, socketPath);
  const app = createApp({ dockerSocketPath: socketPath, stateFilePath });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => { await close(app); await close(docker); await rm(directory, { recursive: true }); });
  const base = `http://127.0.0.1:${app.address().port}`;
  const inventory = async () => (await (await fetch(`${base}/api/servers`)).json()).servers[0];
  const adopt = () => fetch(`${base}/api/servers/${id}/adopt`, { method: 'POST' });
  const review = (token) => fetch(`${base}/api/servers/${id}/review/${token}`, { method: 'POST' });

  conflict = true;
  assert.equal((await adopt()).status, 409);
  conflict = false;
  assert.equal((await adopt()).status, 201);
  let server = await inventory();
  assert.deepEqual(server.drift, []);
  assert.equal(server.ownership.status, 'unverified');
  assert.equal(server.managementBlocked, true);
  hostPort = '34198';
  restart = 'unless-stopped';
  server = await inventory();
  assert.deepEqual(server.drift.map((change) => change.field), ['restartPolicy', 'portBindings']);
  const token = server.reviewToken;
  hostPort = '34199';
  assert.equal((await review(token)).status, 409);
  server = await inventory();
  conflict = true;
  assert.equal((await review(server.reviewToken)).status, 409);
  server = await inventory();
  assert.equal(server.ownership.status, 'conflict');
  assert.equal(server.reviewToken, null);
  conflict = false;
  server = await inventory();
  assert.equal((await review(server.reviewToken)).status, 200);
  server = await inventory();
  assert.deepEqual(server.drift, []);
  assert.equal(server.managementBlocked, true);
});

test('reports registration persistence failures instead of claiming adoption succeeded', { skip: process.platform !== 'linux' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-manager-test-'));
  const socketPath = join(directory, 'docker.sock');
  const id = '3'.repeat(64);
  const docker = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/containers/json?all=1') {
      response.end(JSON.stringify([
        { Id: id, Image: 'factoriotools/factorio:stable', Ports: [] },
      ]));
      return;
    }
    response.end(JSON.stringify({
      Id: id,
      Image: `sha256:${'4'.repeat(64)}`,
      Name: '/persist-failure',
      State: { Status: 'exited', Running: false, ExitCode: 0 },
      Config: { Image: 'factoriotools/factorio:stable', Labels: {} },
      HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null },
      Mounts: [],
    }));
  });

  await listen(docker, socketPath);
  const stateFilePath = '/proc/self/registrations.json';
  const app = createApp({ dockerSocketPath: socketPath, stateFilePath });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await close(docker);
    await rm(directory, { recursive: true });
  });

  const response = await fetch(`http://127.0.0.1:${app.address().port}/api/servers/${id}/adopt`, {
    method: 'POST',
  });
  assert.equal(response.status, 500);
  assert.match((await response.json()).error, /Registration state could not be saved/);
});

test('preserves legacy registrations and requires review of missing port configuration', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-manager-test-'));
  const socketPath = join(directory, 'docker.sock');
  const stateFilePath = join(directory, 'registrations.json');
  const id = '8'.repeat(64);
  const registration = {
    id, name: 'legacy', image: 'factoriotools/factorio:stable', imageId: 'sha256:old',
    version: null, restartPolicy: 'no', networkMode: 'bridge', ports: [], mounts: [],
    registeredAt: '2026-01-01T00:00:00.000Z',
  };
  await writeFile(stateFilePath, JSON.stringify({ version: 1, registrations: [registration] }));
  const docker = createServer((request, response) => {
    response.end(JSON.stringify(request.url === '/containers/json?all=1'
      ? [{ Id: id, Image: registration.image, Ports: [], Mounts: [] }]
      : { Id: id, Name: '/legacy', Image: 'sha256:old',
        State: { Status: 'exited', Running: false, ExitCode: 0 },
        Config: { Image: registration.image }, HostConfig: { NetworkMode: 'bridge', RestartPolicy: { Name: 'no' }, PortBindings: null },
        Mounts: [] }));
  });
  await listen(docker, socketPath);
  const app = createApp({ dockerSocketPath: socketPath, stateFilePath });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => { await close(app); await close(docker); await rm(directory, { recursive: true }); });
  const base = `http://127.0.0.1:${app.address().port}`;
  const { servers } = await (await fetch(`${base}/api/servers`)).json();
  assert.deepEqual(servers[0].drift.map((change) => change.field), ['restartRetries', 'portBindings']);
  assert.equal((await fetch(`${base}/api/servers/${id}/review/${servers[0].reviewToken}`, { method: 'POST' })).status, 200);
  const state = JSON.parse(await readFile(stateFilePath, 'utf8'));
  assert.equal(state.version, 3);
  assert.deepEqual(state.registrations[0].portBindings, {});
  assert.equal(state.registrations[0].restartRetries, null);
});

test('verifies a scoped volume through Docker inspection and detects backend mapping drift', { skip: process.getuid() === 0 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-mapping-'));
  const view = join(directory, 'view');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(view, { mode: 0o700 });
  await mkdir(join(view, 'one'));
  await mkdir(join(view, 'two'));
  const socketPath = join(directory, 'docker.sock');
  const id = 'a'.repeat(64);
  const selfId = 'b'.repeat(12);
  const managerId = 'b'.repeat(64);
  const mount = { Type: 'volume', Source: '/docker/volumes/world/_data', Name: 'world', Destination: '/factorio', RW: true };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };
  const socketMount = { Type: 'bind', Source: '/var/run/docker.sock', Destination: socketPath, RW: false };
  let device = '/host-data/one';
  let driver = 'local';
  let filesystemType = 'ext4';
  let extra = [];
  const docker = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/info') return response.end(JSON.stringify({ OSType: 'linux', SecurityOptions: [] }));
    if (request.url === '/containers/json?all=1') return response.end(JSON.stringify([
      { Id: id, Image: 'factoriotools/factorio:stable', Ports: [], Mounts: [mount] },
      { Id: managerId, Image: 'manager', Mounts: [managerMount, socketMount] }, ...extra,
    ]));
    if (request.url === `/containers/${id}/json`) return response.end(JSON.stringify({
      Id: id, Image: 'image-id', Name: '/world', State: { Status: 'exited', Running: false, ExitCode: 0 },
      Config: { Image: 'factoriotools/factorio:stable', Env: ['SECRET=hidden'] },
      HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null }, Mounts: [mount],
    }));
    if (request.url === `/containers/${selfId}/json`) return response.end(JSON.stringify({
      Id: managerId, Config: { Hostname: selfId }, Mounts: [managerMount, socketMount],
    }));
    if (request.url === '/volumes/world') return response.end(JSON.stringify({
      Name: 'world', Driver: driver, Scope: 'local', Mountpoint: mount.Source,
      Options: { type: 'none', o: 'bind', device, password: driver === 'secret' ? 'do-not-expose' : undefined },
    }));
    response.writeHead(404); response.end();
  });
  await listen(docker, socketPath);
  const app = createApp({
    dockerSocketPath: socketPath, stateFilePath: join(directory, 'state.json'), dataView: view, selfId,
    readMountInfo: async () => `1 0 0:1 / ${view} rw - ${filesystemType} /dev/test rw\n`,
  });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => { await close(app); await close(docker); await rm(directory, { recursive: true }); });
  const base = `http://127.0.0.1:${app.address().port}`;
  assert.equal((await fetch(`${base}/api/servers/${id}/adopt`, { method: 'POST' })).status, 201);
  const inventory = async () => (await (await fetch(`${base}/api/servers`)).json()).servers[0];
  let server = await inventory();
  assert.equal(server.ownership.status, 'verified');
  assert.deepEqual(server.drift, []);
  assert.equal(server.managementBlocked, false);
  filesystemType = 'nfs';
  server = await inventory();
  assert.equal(server.ownership.status, 'unverified');
  assert.ok(server.ownership.issues.some((issue) => /filesystem type/.test(issue)));
  filesystemType = 'zfs';
  server = await inventory();
  assert.equal(server.ownership.status, 'verified');
  assert.equal(server.managementBlocked, false);
  filesystemType = 'ext4';
  await chmod(join(view, 'one'), 0o500);
  server = await inventory();
  assert.equal(server.ownership.status, 'unverified');
  assert.ok(server.ownership.issues.some((issue) => /writable and searchable/.test(issue)));
  await chmod(join(view, 'one'), 0o700);
  device = '/host-data/two';
  server = await inventory();
  assert.equal(server.ownership.status, 'verified');
  assert.deepEqual(server.drift.map((change) => change.field), ['mappingFingerprint']);
  const stale = server.reviewToken;
  driver = 'secret';
  server = await inventory();
  assert.equal(server.ownership.status, 'unverified');
  assert.doesNotMatch(JSON.stringify(server), /do-not-expose|SECRET=hidden/);
  assert.equal((await fetch(`${base}/api/servers/${id}/review/${stale}`, { method: 'POST' })).status, 409);
  driver = 'local';
  server = await inventory();
  assert.equal((await fetch(`${base}/api/servers/${id}/review/${server.reviewToken}`, { method: 'POST' })).status, 200);
  assert.deepEqual((await inventory()).drift, []);
  extra = [{ Id: 'c'.repeat(64), Image: 'unknown', Mounts: [{ Type: 'volume', Name: 'unknown', Source: '/outside', Destination: '/data', RW: true }] }];
  assert.equal((await inventory()).ownership.status, 'unverified');
  extra[0].Mounts = [{ Type: 'bind', Source: '/host-data/two', Destination: '/data', RW: true }];
  assert.equal((await inventory()).ownership.status, 'conflict');
});

test('DELETE /api/servers/:id/registration unregisters missing or stopped servers and blocks running ones', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-unregister-'));
  const socketPath = join(directory, 'docker.sock');
  const stateFilePath = join(directory, 'registrations.json');
  const id1 = '1'.repeat(64);
  const id2 = '2'.repeat(64);
  let containers = [
    {
      Id: id1,
      Name: '/factorio-world-a',
      Image: 'sha256:aaa',
      State: { Status: 'running', Running: true, ExitCode: 0 },
      Config: { Image: 'factoriotools/factorio:stable', Labels: {} },
      HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null },
      Mounts: [],
    },
  ];
  const docker = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/containers/json?all=1') {
      response.end(JSON.stringify(containers.map((c) => ({
        Id: c.Id, Image: c.Config.Image, Ports: [], Mounts: c.Mounts,
      }))));
      return;
    }
    const inspect = /^\/containers\/([a-f0-9]{64})\/json$/.exec(request.url ?? '');
    const found = inspect && containers.find((c) => c.Id === inspect[1]);
    if (found) {
      response.end(JSON.stringify(found));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ message: 'No such container' }));
  });
  await listen(docker, socketPath);
  const app = createApp({ dockerSocketPath: socketPath, stateFilePath });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await close(docker);
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.address().port}`;

  // Adopt running container.
  assert.equal((await fetch(`${base}/api/servers/${id1}/adopt`, { method: 'POST' })).status, 201);

  // Cannot unregister while running (409).
  const whileRunning = await fetch(`${base}/api/servers/${id1}/registration`, { method: 'DELETE' });
  assert.equal(whileRunning.status, 409);

  // Unregistering an unknown server returns 404.
  assert.equal((await fetch(`${base}/api/servers/${id2}/registration`, { method: 'DELETE' })).status, 404);

  // Removing container makes registration missing, then DELETE succeeds (200) and frees the name.
  containers = [{
    Id: id2,
    Name: '/factorio-world-a',
    Image: 'sha256:bbb',
    State: { Status: 'exited', Running: false, ExitCode: 0 },
    Config: { Image: 'factoriotools/factorio:stable', Labels: {} },
    HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null },
    Mounts: [],
  }];
  let listed = await (await fetch(`${base}/api/servers`)).json();
  assert.equal(listed.servers.find((s) => s.id === id1).registrationStatus, 'missing');

  const deleted = await fetch(`${base}/api/servers/${id1}/registration`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).removed.id, id1);

  listed = await (await fetch(`${base}/api/servers`)).json();
  assert.equal(listed.servers.some((s) => s.id === id1), false);

  // Same container name can now be adopted for id2, and stopped id2 can also be unregistered directly.
  assert.equal((await fetch(`${base}/api/servers/${id2}/adopt`, { method: 'POST' })).status, 201);
  assert.equal((await fetch(`${base}/api/servers/${id2}/registration`, { method: 'DELETE' })).status, 200);
});

test('DELETE /api/servers/:id/container removes stopped adopted or unadopted containers and blocks running ones', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-rm-container-'));
  const socketPath = join(directory, 'docker.sock');
  const stateFilePath = join(directory, 'registrations.json');
  const idRun = '3'.repeat(64);
  const idStoppedAdopted = '4'.repeat(64);
  const idCreatedUnadopted = '5'.repeat(64);
  const dockerDeletes = [];
  let containers = [
    {
      Id: idRun,
      Name: '/factorio-running',
      Image: 'sha256:aaa',
      State: { Status: 'running', Running: true, ExitCode: 0 },
      Config: { Image: 'factoriotools/factorio:stable', Labels: {} },
      HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null },
      Mounts: [],
    },
    {
      Id: idStoppedAdopted,
      Name: '/factorio-stopped',
      Image: 'sha256:bbb',
      State: { Status: 'exited', Running: false, ExitCode: 0 },
      Config: { Image: 'factoriotools/factorio:stable', Labels: {} },
      HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null },
      Mounts: [],
    },
    {
      Id: idCreatedUnadopted,
      Name: '/factorio-created',
      Image: 'sha256:ccc',
      State: { Status: 'created', Running: false, ExitCode: 0 },
      Config: { Image: 'factoriotools/factorio:stable', Labels: {} },
      HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null },
      Mounts: [],
    },
  ];
  const docker = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/containers/json?all=1') {
      response.end(JSON.stringify(containers.map((c) => ({
        Id: c.Id, Image: c.Config.Image, Ports: [], Mounts: c.Mounts,
      }))));
      return;
    }
    const delMatch = /^\/containers\/([a-f0-9]{64})$/.exec(request.url ?? '');
    if (request.method === 'DELETE' && delMatch) {
      dockerDeletes.push(request.url);
      containers = containers.filter((c) => c.Id !== delMatch[1]);
      response.writeHead(204);
      response.end();
      return;
    }
    const inspect = /^\/containers\/([a-f0-9]{64})\/json$/.exec(request.url ?? '');
    const found = inspect && containers.find((c) => c.Id === inspect[1]);
    if (found) {
      response.end(JSON.stringify(found));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ message: 'No such container' }));
  });
  await listen(docker, socketPath);
  const app = createApp({ dockerSocketPath: socketPath, stateFilePath });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => {
    await close(app);
    await close(docker);
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.address().port}`;

  assert.equal((await fetch(`${base}/api/servers/${idRun}/adopt`, { method: 'POST' })).status, 201);
  assert.equal((await fetch(`${base}/api/servers/${idStoppedAdopted}/adopt`, { method: 'POST' })).status, 201);

  // Refuses running container without calling Docker DELETE.
  const runDel = await fetch(`${base}/api/servers/${idRun}/container`, { method: 'DELETE' });
  assert.equal(runDel.status, 409);
  assert.deepEqual(dockerDeletes, []);

  // Removes stopped adopted container (no force=1/v=1) and clears registration.
  const exitedDel = await fetch(`${base}/api/servers/${idStoppedAdopted}/container`, { method: 'DELETE' });
  assert.equal(exitedDel.status, 200);
  const exitedBody = await exitedDel.json();
  assert.equal(exitedBody.removedContainerId, idStoppedAdopted);
  assert.equal(exitedBody.unregistered, true);

  // Removes unadopted created container cleanly.
  const createdDel = await fetch(`${base}/api/servers/${idCreatedUnadopted}/container`, { method: 'DELETE' });
  assert.equal(createdDel.status, 200);
  assert.equal((await createdDel.json()).unregistered, false);

  assert.deepEqual(dockerDeletes, [
    `/containers/${idStoppedAdopted}`,
    `/containers/${idCreatedUnadopted}`,
  ]);
  const listed = await (await fetch(`${base}/api/servers`)).json();
  assert.deepEqual(listed.servers.map((s) => s.id), [idRun]);
});

test('createApp passes allowSharedHost to ownership verification while preserving strict default', { skip: process.getuid() === 0 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-shared-host-'));
  const view = join(directory, 'view');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(view, { mode: 0o700 });
  await mkdir(join(view, 'one'));
  const socketPath = join(directory, 'docker.sock');
  const id = 'a'.repeat(64);
  const selfId = 'b'.repeat(12);
  const managerId = 'b'.repeat(64);
  const mount = { Type: 'bind', Source: '/host-data/one', Destination: '/factorio', RW: true };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };
  const docker = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/info') return response.end(JSON.stringify({ OSType: 'linux', SecurityOptions: [] }));
    if (request.url === '/containers/json?all=1') return response.end(JSON.stringify([
      { Id: id, Image: 'factoriotools/factorio:stable', Ports: [], Mounts: [mount] },
      { Id: managerId, Image: 'manager', Mounts: [managerMount] },
      {
        Id: 'c'.repeat(64),
        Names: ['/ix-plex-plex-1'],
        State: 'running',
        Image: 'plexinc/pms-docker',
        Mounts: [
          { Type: 'bind', Source: '/mnt/hdd_pool/media/movies', Destination: '/movies', RW: false },
          { Type: 'volume', Name: 'ix-plex_plex-logs', Source: '/var/lib/docker/volumes/ix-plex_plex-logs/_data', Destination: '/logs', RW: true },
        ],
      },
    ]));
    if (request.url === `/containers/${id}/json`) return response.end(JSON.stringify({
      Id: id, Image: 'image-id', Name: '/one', State: { Status: 'exited', Running: false, ExitCode: 0 },
      Config: { Image: 'factoriotools/factorio:stable', Env: [] },
      HostConfig: { RestartPolicy: { Name: 'no' }, NetworkMode: 'bridge', PortBindings: null }, Mounts: [mount],
    }));
    if (request.url === `/containers/${selfId}/json`) return response.end(JSON.stringify({
      Id: managerId, Config: { Hostname: selfId }, Mounts: [managerMount],
    }));
    if (request.url === '/volumes/ix-plex_plex-logs') return response.end(JSON.stringify({
      Name: 'ix-plex_plex-logs', Driver: 'local', Scope: 'local',
      Mountpoint: '/var/lib/docker/volumes/ix-plex_plex-logs/_data', Options: null,
    }));
    response.writeHead(404); response.end();
  });
  await listen(docker, socketPath);

  const strictApp = createApp({
    dockerSocketPath: socketPath,
    stateFilePath: join(directory, 'strict-state.json'),
    dataView: view,
    selfId,
    allowSharedHost: false,
    readMountInfo: async () => `1 0 0:1 / ${view} rw - zfs /dev/test rw\n`,
  });
  const sharedApp = createApp({
    dockerSocketPath: socketPath,
    stateFilePath: join(directory, 'shared-state.json'),
    dataView: view,
    selfId,
    allowSharedHost: true,
    readMountInfo: async () => `1 0 0:1 / ${view} rw - zfs /dev/test rw\n`,
  });
  await Promise.all([listen(strictApp, 0, '127.0.0.1'), listen(sharedApp, 0, '127.0.0.1')]);
  t.after(async () => {
    await close(strictApp);
    await close(sharedApp);
    await close(docker);
    await rm(directory, { recursive: true, force: true });
  });

  assert.equal((await fetch(`http://127.0.0.1:${strictApp.address().port}/api/servers/${id}/adopt`, { method: 'POST' })).status, 201);
  assert.equal((await fetch(`http://127.0.0.1:${sharedApp.address().port}/api/servers/${id}/adopt`, { method: 'POST' })).status, 201);

  const strictServers = (await (await fetch(`http://127.0.0.1:${strictApp.address().port}/api/servers`)).json()).servers;
  assert.equal(strictServers[0].ownership.status, 'unverified');
  assert.equal(strictServers[0].ownership.sharedHostMode, false);

  const sharedServers = (await (await fetch(`http://127.0.0.1:${sharedApp.address().port}/api/servers`)).json()).servers;
  assert.equal(sharedServers[0].ownership.status, 'verified');
  assert.equal(sharedServers[0].ownership.sharedHostMode, true);
  assert.deepEqual(sharedServers[0].ownership.diagnostics, []);
});
