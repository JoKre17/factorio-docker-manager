import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server.js';
import { hashPassword } from '../src/security.js';
import {
  buildServerContainerPlan,
  checkServerCreationConflicts,
  renderFactorioCompose,
  ServerCreationError,
  validateCreateServerRequest,
} from '../src/server-creation.js';

function listenServer(server, target) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    if (typeof target === 'string') {
      server.listen(target, () => resolve(target));
    } else {
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    }
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function requestHttp(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

function createFakeDocker({
  selfId,
  hostRoot,
  view,
  initialContainers = [],
  failCreateStatus = null,
  failCreateMessage = 'Simulated Docker create error',
  onCreateContainer = null,
  onPullImage = null,
} = {}) {
  const containers = [...initialContainers];
  const createdRequests = [];
  const pullRequests = [];
  let createCounter = 1;

  const selfContainer = {
    Id: selfId,
    Name: '/fdm-manager',
    Image: 'sha256:9999999999999999999999999999999999999999999999999999999999999999',
    Config: {
      Hostname: selfId,
      Image: 'factorio-docker-manager:local',
      Labels: {},
      Env: [],
      Cmd: null,
    },
    State: { Status: 'running', Running: true, ExitCode: 0, StartedAt: '2026-01-01T00:00:00Z', FinishedAt: '0001-01-01T00:00:00Z' },
    HostConfig: { NetworkMode: 'bridge', RestartPolicy: { Name: 'no', MaximumRetryCount: 0 }, PortBindings: {} },
    NetworkSettings: { Ports: {} },
    Mounts: [
      { Type: 'bind', Source: hostRoot, Destination: view, RW: true, Propagation: 'rprivate' },
    ],
  };

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '';
    if (url === '/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        Name: 'josef-rp4',
        OSType: 'linux',
        SecurityOptions: ['name=seccomp,profile=builtin'],
        Swarm: { NodeAddr: '192.168.50.24' },
      }));
      return;
    }
    if (url.startsWith('/containers/json')) {
      const all = [selfContainer, ...containers];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(all.map((c) => ({
        Id: c.Id,
        Names: [c.Name],
        Image: c.Config.Image,
        ImageID: c.Image,
        State: c.State.Status,
        Status: c.State.Status,
        Labels: c.Config.Labels ?? {},
        Ports: [],
        HostConfig: { NetworkMode: c.HostConfig?.NetworkMode ?? 'bridge' },
        Mounts: c.Mounts ?? [],
      }))));
      return;
    }
    if (req.method === 'POST' && url.startsWith('/images/create')) {
      const parsedUrl = new URL(`http://localhost${url}`);
      const fromImage = parsedUrl.searchParams.get('fromImage');
      pullRequests.push(fromImage);
      if (onPullImage) {
        await onPullImage({ fromImage, req, res });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        `${JSON.stringify({ status: `Pulling from ${fromImage}` })}\n`
        + `${JSON.stringify({ status: 'Pull complete' })}\n`,
      );
      return;
    }
    if (req.method === 'POST' && url.startsWith('/containers/create')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const parsedUrl = new URL(`http://localhost${url}`);
      const nameParam = parsedUrl.searchParams.get('name');
      createdRequests.push({ name: nameParam, body });

      if (onCreateContainer) {
        const handled = await onCreateContainer({ name: nameParam, body, attempt: createdRequests.length, res });
        if (handled) return;
      }

      if (failCreateStatus) {
        res.writeHead(failCreateStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: failCreateMessage }));
        return;
      }

      const id = String(createCounter++).padStart(64, 'c');
      const bindStr = body.HostConfig?.Binds?.[0] ?? '';
      const [src, dst] = bindStr.split(':');
      const createdContainer = {
        Id: id,
        Name: `/${nameParam}`,
        Image: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
        Config: {
          Image: body.Image,
          Labels: body.Labels ?? {},
          Env: body.Env ?? [],
          Cmd: null,
        },
        State: { Status: 'created', Running: false, ExitCode: 0, StartedAt: '0001-01-01T00:00:00Z', FinishedAt: '0001-01-01T00:00:00Z' },
        HostConfig: {
          NetworkMode: body.HostConfig?.NetworkMode ?? 'bridge',
          RestartPolicy: body.HostConfig?.RestartPolicy ?? { Name: 'no', MaximumRetryCount: 0 },
          PortBindings: body.HostConfig?.PortBindings ?? {},
        },
        NetworkSettings: { Ports: {} },
        Mounts: src && dst ? [{ Type: 'bind', Source: src, Destination: dst, RW: true }] : [],
      };
      containers.push(createdContainer);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Id: id, Warnings: [] }));
      return;
    }
    const inspect = /^\/containers\/([a-f0-9]{64})\/json$/.exec(url);
    if (inspect) {
      const found = [selfContainer, ...containers].find((c) => c.Id === inspect[1]);
      if (found) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(found));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });

  return { server, createdRequests, pullRequests, containers };
}

test('server creation validation, RCON loopback enforcement, direct UDP bindings, and publicEndpoint formatting', () => {
  assert.throws(() => validateCreateServerRequest({ name: '../bad' }), ServerCreationError);
  assert.throws(() => validateCreateServerRequest({ name: 'UPPER' }), ServerCreationError);
  assert.throws(() => validateCreateServerRequest({ name: 'world-a', image: 'ubuntu:latest' }), ServerCreationError);
  assert.throws(() => validateCreateServerRequest({ name: 'world-a', gamePort: 70000 }), ServerCreationError);
  assert.throws(() => validateCreateServerRequest({
    name: 'world-a', rconEnabled: true, rconPort: 27015, rconBindIp: '0.0.0.0',
  }), /loopback/i);
  assert.throws(() => validateCreateServerRequest({ name: 'bad-pub', publicEndpoint: 'http://bad.example.com' }), ServerCreationError);
  assert.throws(() => validateCreateServerRequest({ name: 'bad-port', publicEndpoint: 'bad.example.com:99999' }), ServerCreationError);

  const spec = validateCreateServerRequest({
    name: 'world-a',
    image: 'factoriotools/factorio:2.1.24',
    gamePort: 34198,
    rconEnabled: true,
    rconPort: 27016,
    saveMode: 'fixed',
    saveName: 'factory',
    networkMode: 'factorio-net',
    publicEndpoint: 'factorio-1.kriegelfam.dynv6.net',
  });
  assert.equal(spec.containerName, 'factorio-world-a');
  assert.equal(spec.publicEndpoint, 'factorio-1.kriegelfam.dynv6.net');

  const plan = buildServerContainerPlan(spec, { hostRoot: '/srv/factorio', uid: 1000, gid: 1000 });
  assert.equal(plan.networkMode, 'factorio-net');
  assert.equal(plan.labels['traefik.enable'], undefined);
  assert.equal(plan.labels['factorio-docker-manager.advertised-endpoint'], 'factorio-1.kriegelfam.dynv6.net');
  assert.deepEqual(plan.portBindings['34197/udp'], [{ HostIp: '0.0.0.0', HostPort: '34198' }]);
  assert.deepEqual(plan.portBindings['27015/tcp'], [{ HostIp: '127.0.0.1', HostPort: '27016' }]);
  assert.match(plan.dnsSrvExample, /^_factorio\._udp\.factorio-1\.kriegelfam\.dynv6\.net 300 IN SRV 0 5 34198 /);
  const yaml = renderFactorioCompose(plan);
  assert.match(yaml, /restart: "no"/);
  assert.doesNotMatch(yaml, /^\s*user:/m);
  assert.match(yaml, /PUID: "1000"/);
  assert.match(yaml, /PGID: "1000"/);
  assert.match(yaml, /0\.0\.0\.0:34198:34197\/udp/);
  assert.match(yaml, /127\.0\.0\.1:27016:27015\/tcp/);
  assert.match(yaml, /factorio-net:/);

  const hostPortSpec = validateCreateServerRequest({
    name: 'hostport-direct',
    gamePort: 34197,
    publicEndpoint: 'kriegelfam.dynv6.net:34197',
  });
  const hostPortPlan = buildServerContainerPlan(hostPortSpec, { hostRoot: '/srv/factorio', uid: 1000, gid: 1000 });
  assert.equal(hostPortPlan.labels['factorio-docker-manager.advertised-endpoint'], 'kriegelfam.dynv6.net:34197');
  assert.equal(hostPortPlan.labels['traefik.enable'], undefined);

  const noPublicPlan = buildServerContainerPlan(
    validateCreateServerRequest({ name: 'lan-only', gamePort: 34199 }),
    { hostRoot: '/srv/factorio', uid: 1000, gid: 1000 },
  );
  assert.deepEqual(noPublicPlan.labels, {});
  assert.deepEqual(noPublicPlan.portBindings['34197/udp'], [{ HostIp: '0.0.0.0', HostPort: '34199' }]);
});

test('persistent server-templates.json defaults survive restart with mode 0600 and ignore legacy traefik keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fdm-tpl-'));
  const socketPath = join(dir, 'docker.sock');
  const stateFilePath = join(dir, 'registrations.json');
  const tplFile = join(dir, 'server-templates.json');

  // Seed legacy file containing obsolete traefik fields to confirm tolerant reload.
  await writeFile(tplFile, JSON.stringify({
    version: 1,
    defaults: {
      image: 'factoriotools/factorio:2.1.24',
      saveMode: 'latest',
      saveName: 'legacy',
      traefikEnabled: true,
      traefik: { domain: 'old.example', network: 'traefik-public' },
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  }), { mode: 0o600 });

  const fakeDocker = createFakeDocker({ selfId: 'b'.repeat(64), hostRoot: dir, view: dir });
  let app1;
  let app2;
  try {
    await listenServer(fakeDocker.server, socketPath);
    app1 = createApp({ dockerSocketPath: socketPath, stateFilePath });
    const port1 = await listenServer(app1);

    const initial = await requestHttp(port1, { path: '/api/server-templates' });
    assert.equal(initial.status, 200);
    assert.equal(initial.json.defaults.image, 'factoriotools/factorio:2.1.24');
    assert.equal(initial.json.defaults.saveMode, 'latest');
    assert.equal(initial.json.defaults.traefik, undefined);
    assert.equal(initial.json.defaults.traefikEnabled, undefined);
    assert.deepEqual(initial.json.dockerHost, { hostname: 'josef-rp4', ip: '192.168.50.24' });

    const saved = await requestHttp(port1, {
      method: 'PUT',
      path: '/api/server-templates',
      headers: { 'Content-Type': 'application/json' },
      body: {
        image: 'factoriotools/factorio:stable',
        saveMode: 'fixed',
        saveName: 'main',
        rconEnabled: true,
        networkMode: 'bridge',
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.defaults.saveName, 'main');
    assert.equal(saved.json.defaults.rconEnabled, true);

    const info = await stat(tplFile);
    assert.equal(info.mode & 0o777, 0o600);

    await closeServer(app1);
    app1 = null;

    // Restart manager against the same state directory and confirm defaults reload.
    app2 = createApp({ dockerSocketPath: socketPath, stateFilePath });
    const port2 = await listenServer(app2);
    const reloaded = await requestHttp(port2, { path: '/api/server-templates' });
    assert.equal(reloaded.status, 200);
    assert.equal(reloaded.json.defaults.image, 'factoriotools/factorio:stable');
    assert.equal(reloaded.json.defaults.saveName, 'main');
    assert.equal(reloaded.json.defaults.rconEnabled, true);
  } finally {
    if (app1) await closeServer(app1);
    if (app2) await closeServer(app2);
    await closeServer(fakeDocker.server);
    await rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/servers/create-preview surfaces port/name/directory conflicts without mutating disk or Docker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fdm-prev-'));
  const view = join(dir, 'data');
  await mkdir(view, { mode: 0o700 });
  await mkdir(join(view, 'existing-dir'), { mode: 0o700 });
  const socketPath = join(dir, 'docker.sock');
  const stateFilePath = join(view, '.manager', 'registrations.json');
  const selfId = 'd'.repeat(64);
  const existingContainer = {
    Id: 'e'.repeat(64),
    Name: '/factorio-taken',
    Image: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
    Config: { Image: 'factoriotools/factorio:2.1.24', Labels: {}, Env: [], Cmd: null },
    State: { Status: 'exited', Running: false, ExitCode: 0, StartedAt: '2026-01-01T00:00:00Z', FinishedAt: '2026-01-01T00:01:00Z' },
    HostConfig: {
      NetworkMode: 'bridge',
      RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
      PortBindings: { '34197/udp': [{ HostIp: '0.0.0.0', HostPort: '34197' }] },
    },
    NetworkSettings: { Ports: {} },
    Mounts: [{ Type: 'bind', Source: `${view}/taken`, Destination: '/factorio', RW: true }],
  };
  const fakeDocker = createFakeDocker({ selfId, hostRoot: view, view, initialContainers: [existingContainer] });
  const readMountInfo = async () => `10 1 8:1 / ${view} rw - ext4 /dev/sda1 rw\n`;
  let app;
  try {
    await listenServer(fakeDocker.server, socketPath);
    app = createApp({ dockerSocketPath: socketPath, stateFilePath, dataView: view, selfId, readMountInfo });
    const port = await listenServer(app);

    const conflictPreview = await requestHttp(port, {
      method: 'POST',
      path: '/api/servers/create-preview',
      headers: { 'Content-Type': 'application/json' },
      body: { name: 'existing-dir', gamePort: 34197 },
    });
    assert.equal(conflictPreview.status, 200);
    assert.equal(conflictPreview.json.valid, false);
    assert.ok(conflictPreview.json.conflicts.some((c) => c.includes('already exists')));
    assert.ok(conflictPreview.json.conflicts.some((c) => c.includes('34197/udp')));
    assert.equal(fakeDocker.createdRequests.length, 0);

    const cleanPreview = await requestHttp(port, {
      method: 'POST',
      path: '/api/servers/create-preview',
      headers: { 'Content-Type': 'application/json' },
      body: {
        name: 'fresh-world',
        gamePort: 34199,
        publicEndpoint: 'fresh-world.example.com',
      },
    });
    assert.equal(cleanPreview.status, 200);
    assert.equal(cleanPreview.json.valid, true);
    assert.equal(cleanPreview.json.canCreateDirectly, true);
    assert.match(cleanPreview.json.composeYaml, /factorio-fresh-world/);
    assert.match(cleanPreview.json.composeYaml, /0\.0\.0\.0:34199:34197\/udp/);
    assert.equal(cleanPreview.json.plan.labels['factorio-docker-manager.advertised-endpoint'], 'fresh-world.example.com');
    await assert.rejects(() => lstat(join(view, 'fresh-world')), { code: 'ENOENT' });
    assert.equal(fakeDocker.createdRequests.length, 0);
  } finally {
    if (app) await closeServer(app);
    await closeServer(fakeDocker.server);
    await rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/servers/create creates 0700 dirs, stopped container, auto-adopts, enforces auth/CSRF/audit, and cleans up on Docker error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fdm-create-'));
  const view = join(dir, 'data');
  await mkdir(view, { mode: 0o700 });
  const socketPath = join(dir, 'docker.sock');
  const stateFilePath = join(view, '.manager', 'registrations.json');
  const auditFilePath = join(view, '.manager', 'audit.jsonl');
  const selfId = 'f'.repeat(64);
  const passwordHash = hashPassword('super-secret-pass');
  const readMountInfo = async () => `10 1 8:1 / ${view} rw - ext4 /dev/sda1 rw\n`;

  const fakeDocker = createFakeDocker({ selfId, hostRoot: view, view });
  let app;
  try {
    await listenServer(fakeDocker.server, socketPath);
    app = createApp({
      dockerSocketPath: socketPath,
      stateFilePath,
      auditFilePath,
      dataView: view,
      selfId,
      readMountInfo,
      auth: { required: true, passwordHash },
    });
    const port = await listenServer(app);

    // Unauthenticated create is rejected (401).
    const unauth = await requestHttp(port, {
      method: 'POST',
      path: '/api/servers/create',
      headers: { 'Content-Type': 'application/json' },
      body: { name: 'alpha', gamePort: 34197 },
    });
    assert.equal(unauth.status, 401);

    // Log in to obtain session cookie + CSRF token.
    const login = await requestHttp(port, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: { password: 'super-secret-pass' },
    });
    assert.equal(login.status, 200);
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    const csrfToken = login.json.csrfToken;

    // Missing CSRF token is rejected (403).
    const noCsrf = await requestHttp(port, {
      method: 'POST',
      path: '/api/servers/create',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: { name: 'alpha', gamePort: 34197 },
    });
    assert.equal(noCsrf.status, 403);

    // Valid authenticated creation succeeds, creates 0700 dirs, stopped container, and auto-adopts.
    const created = await requestHttp(port, {
      method: 'POST',
      path: '/api/servers/create',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: {
        name: 'alpha',
        image: 'factoriotools/factorio:2.1.24',
        gamePort: 34198,
        rconEnabled: true,
        rconPort: 27015,
        saveMode: 'fixed',
        saveName: 'world',
        publicEndpoint: 'alpha.example.com',
        autoAdopt: true,
        saveAsDefault: true,
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.state, 'created');
    assert.equal(created.json.adopted, true);
    assert.equal(created.json.registration.name, 'factorio-alpha');

    // Newly created (state: 'created') adopted server is verified and ready to start, generate, and back up.
    const listed = await requestHttp(port, { path: '/api/servers', headers: { Cookie: cookie } });
    assert.equal(listed.status, 200);
    const createdEntry = listed.json.servers.find((s) => s.id === created.json.containerId);
    assert.equal(createdEntry.state, 'created');
    assert.equal(createdEntry.ownership.status, 'verified');
    assert.equal(createdEntry.lifecycle.actions.start.available, true);
    assert.equal(createdEntry.lifecycle.generate.available, true);
    assert.equal(createdEntry.lifecycle.backup.available, true);

    // Verify 0700 directories created.
    for (const sub of ['alpha', 'alpha/saves', 'alpha/config', 'alpha/mods']) {
      const s = await stat(join(view, sub));
      assert.equal(s.mode & 0o777, 0o700);
    }

    // Verify Docker create payload.
    assert.equal(fakeDocker.createdRequests.length, 1);
    const dockerReq = fakeDocker.createdRequests[0];
    assert.equal(dockerReq.name, 'factorio-alpha');
    assert.deepEqual(dockerReq.body.HostConfig.Binds, [`${view}/alpha:/factorio:rw`]);
    assert.deepEqual(dockerReq.body.HostConfig.RestartPolicy, { Name: 'no' });
    assert.equal(dockerReq.body.User, undefined);
    assert.ok(dockerReq.body.Env.some((e) => /^PUID=[1-9]\d*$/.test(e)));
    assert.ok(dockerReq.body.Env.some((e) => /^PGID=\d+$/.test(e)));
    assert.deepEqual(dockerReq.body.HostConfig.PortBindings['34197/udp'], [{ HostIp: '0.0.0.0', HostPort: '34198' }]);
    assert.deepEqual(dockerReq.body.HostConfig.PortBindings['27015/tcp'], [{ HostIp: '127.0.0.1', HostPort: '27015' }]);
    assert.equal(dockerReq.body.HostConfig.NetworkMode, 'bridge');
    assert.equal(dockerReq.body.Labels['traefik.enable'], undefined);
    assert.equal(dockerReq.body.Labels['factorio-docker-manager.advertised-endpoint'], 'alpha.example.com');

    // Duplicate name / existing directory is rejected (409).
    const dup = await requestHttp(port, {
      method: 'POST',
      path: '/api/servers/create',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: { name: 'alpha', gamePort: 34199 },
    });
    assert.equal(dup.status, 409);

    // Duplicate host UDP port is rejected (409).
    const portDup = await requestHttp(port, {
      method: 'POST',
      path: '/api/servers/create',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: { name: 'beta', gamePort: 34198 },
    });
    assert.equal(portDup.status, 409);

    // Audit log recorded server.create without secrets.
    await app.auditLog.flush();
    const auditText = await readFile(auditFilePath, 'utf8');
    assert.match(auditText, /"event":"server\.create"/);
    assert.doesNotMatch(auditText, /super-secret-pass/);
  } finally {
    if (app) await closeServer(app);
    await closeServer(fakeDocker.server);
    await rm(dir, { recursive: true, force: true });
  }

  // Test cleanup when Docker create fails.
  const dir2 = await mkdtemp(join(tmpdir(), 'fdm-create-fail-'));
  const view2 = join(dir2, 'data');
  await mkdir(view2, { mode: 0o700 });
  const sock2 = join(dir2, 'docker.sock');
  const fakeDockerFail = createFakeDocker({ selfId, hostRoot: view2, view: view2, failCreateStatus: 404 });
  let app2;
  try {
    await listenServer(fakeDockerFail.server, sock2);
    app2 = createApp({
      dockerSocketPath: sock2,
      stateFilePath: join(view2, '.manager', 'registrations.json'),
      dataView: view2,
      selfId,
      readMountInfo: async () => `10 1 8:1 / ${view2} rw - ext4 /dev/sda1 rw\n`,
    });
    const port2 = await listenServer(app2);
    const failed = await requestHttp(port2, {
      method: 'POST',
      path: '/api/servers/create',
      headers: { 'Content-Type': 'application/json' },
      body: { name: 'gamma', gamePort: 34200 },
    });
    assert.equal(failed.status, 404);
    // Directory must be cleaned up on Docker error.
    await assert.rejects(() => lstat(join(view2, 'gamma')), { code: 'ENOENT' });
  } finally {
    if (app2) await closeServer(app2);
    await closeServer(fakeDockerFail.server);
    await rm(dir2, { recursive: true, force: true });
  }
});

test('POST /api/servers/create auto-pulls missing Factorio image and fails closed on pull or network 404', async () => {
  const selfId = 'a'.repeat(64);

  // 1. Missing image triggers pull and retry, resulting in 201 + imagePulled: true and auto-adoption.
  {
    const dir = await mkdtemp(join(tmpdir(), 'fdm-autopull-ok-'));
    const view = join(dir, 'data');
    await mkdir(view, { mode: 0o700 });
    const socketPath = join(dir, 'docker.sock');
    const stateFilePath = join(view, '.manager', 'registrations.json');
    const readMountInfo = async () => `10 1 8:1 / ${view} rw - ext4 /dev/sda1 rw\n`;
    const fakeDocker = createFakeDocker({
      selfId,
      hostRoot: view,
      view,
      onCreateContainer: ({ attempt, res }) => {
        if (attempt === 1) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'No such image: factoriotools/factorio:stable' }));
          return true;
        }
        return false;
      },
    });
    let app;
    try {
      await listenServer(fakeDocker.server, socketPath);
      app = createApp({ dockerSocketPath: socketPath, stateFilePath, dataView: view, selfId, readMountInfo });
      const port = await listenServer(app);
      const res = await requestHttp(port, {
        method: 'POST',
        path: '/api/servers/create',
        headers: { 'Content-Type': 'application/json' },
        body: { name: 'autopull', image: 'factoriotools/factorio:stable', gamePort: 34201, autoAdopt: true },
      });
      assert.equal(res.status, 201);
      assert.equal(res.json.imagePulled, true);
      assert.equal(res.json.adopted, true);
      assert.deepEqual(fakeDocker.pullRequests, ['factoriotools/factorio:stable']);
      assert.equal(fakeDocker.createdRequests.length, 2);
    } finally {
      if (app) await closeServer(app);
      await closeServer(fakeDocker.server);
      await rm(dir, { recursive: true, force: true });
    }
  }

  // 2. NDJSON stream error during pull fails cleanly and removes created directories.
  {
    const dir = await mkdtemp(join(tmpdir(), 'fdm-autopull-err-'));
    const view = join(dir, 'data');
    await mkdir(view, { mode: 0o700 });
    const socketPath = join(dir, 'docker.sock');
    const stateFilePath = join(view, '.manager', 'registrations.json');
    const readMountInfo = async () => `10 1 8:1 / ${view} rw - ext4 /dev/sda1 rw\n`;
    const fakeDocker = createFakeDocker({
      selfId,
      hostRoot: view,
      view,
      failCreateStatus: 404,
      failCreateMessage: 'No such image: factoriotools/factorio:nonexistent',
      onPullImage: ({ res }) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(`${JSON.stringify({ errorDetail: { message: 'manifest for factoriotools/factorio:nonexistent not found' } })}\n`);
      },
    });
    let app;
    try {
      await listenServer(fakeDocker.server, socketPath);
      app = createApp({ dockerSocketPath: socketPath, stateFilePath, dataView: view, selfId, readMountInfo });
      const port = await listenServer(app);
      const res = await requestHttp(port, {
        method: 'POST',
        path: '/api/servers/create',
        headers: { 'Content-Type': 'application/json' },
        body: { name: 'badimg', image: 'factoriotools/factorio:nonexistent', gamePort: 34202 },
      });
      assert.equal(res.status, 503);
      assert.match(res.json.error, /manifest for factoriotools\/factorio:nonexistent not found/);
      assert.deepEqual(fakeDocker.pullRequests, ['factoriotools/factorio:nonexistent']);
      assert.equal(fakeDocker.createdRequests.length, 1);
      await assert.rejects(() => lstat(join(view, 'badimg')), { code: 'ENOENT' });
    } finally {
      if (app) await closeServer(app);
      await closeServer(fakeDocker.server);
      await rm(dir, { recursive: true, force: true });
    }
  }

  // 3. Non-image 404 (missing Docker network) does NOT trigger an image pull and cleans up directories.
  {
    const dir = await mkdtemp(join(tmpdir(), 'fdm-autopull-net-'));
    const view = join(dir, 'data');
    await mkdir(view, { mode: 0o700 });
    const socketPath = join(dir, 'docker.sock');
    const stateFilePath = join(view, '.manager', 'registrations.json');
    const readMountInfo = async () => `10 1 8:1 / ${view} rw - ext4 /dev/sda1 rw\n`;
    const fakeDocker = createFakeDocker({
      selfId,
      hostRoot: view,
      view,
      failCreateStatus: 404,
      failCreateMessage: 'network traefik-public not found',
    });
    let app;
    try {
      await listenServer(fakeDocker.server, socketPath);
      app = createApp({ dockerSocketPath: socketPath, stateFilePath, dataView: view, selfId, readMountInfo });
      const port = await listenServer(app);
      const res = await requestHttp(port, {
        method: 'POST',
        path: '/api/servers/create',
        headers: { 'Content-Type': 'application/json' },
        body: { name: 'badnet', image: 'factoriotools/factorio:stable', gamePort: 34203, networkMode: 'traefik-public' },
      });
      assert.equal(res.status, 404);
      assert.match(res.json.error, /network traefik-public not found/);
      assert.deepEqual(fakeDocker.pullRequests, []);
      assert.equal(fakeDocker.createdRequests.length, 1);
      await assert.rejects(() => lstat(join(view, 'badnet')), { code: 'ENOENT' });
    } finally {
      if (app) await closeServer(app);
      await closeServer(fakeDocker.server);
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('server creation ignores stopped previous manager containers while blocking stopped Factorio, unrelated, and running duplicate manager containers', { skip: process.getuid() === 0 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fdm-prev-mgr-'));
  const view = join(dir, 'data');
  await mkdir(view, { mode: 0o700 });
  const socketPath = join(dir, 'docker.sock');
  const stateFilePath = join(view, '.manager', 'registrations.json');
  const selfId = 'f'.repeat(64);
  const readMountInfo = async () => `10 1 8:1 / ${view} rw - ext4 /dev/sda1 rw\n`;

  const initialContainers = [
    // Stopped previous manager Swarm task (e.g. from earlier service deployment)
    {
      Id: `22a31b256b3a${'0'.repeat(52)}`,
      Name: '/factorio-manager_manager.1.old1',
      Image: 'sha256:8888888888888888888888888888888888888888888888888888888888888888',
      Config: {
        Image: 'ghcr.io/jokre17/factorio-docker-manager:main',
        Labels: {
          'com.docker.swarm.service.id': 'swarm-mgr-svc-1',
          'org.opencontainers.image.source': 'https://github.com/JoKre17/factorio-docker-manager',
        },
        Env: [],
        Cmd: null,
      },
      State: { Status: 'exited', Running: false, ExitCode: 0, StartedAt: '2026-01-01T00:00:00Z', FinishedAt: '2026-01-02T00:00:00Z' },
      HostConfig: { NetworkMode: 'bridge', RestartPolicy: { Name: 'no', MaximumRetryCount: 0 }, PortBindings: {} },
      NetworkSettings: { Ports: {} },
      Mounts: [{ Type: 'bind', Source: view, Destination: view, RW: true }],
    },
    // Stopped previous non-Swarm manager container left behind after restart/recreate
    {
      Id: `e7e9a9f284e5${'0'.repeat(52)}`,
      Name: '/factorio-docker-manager-prev',
      Image: 'sha256:7777777777777777777777777777777777777777777777777777777777777777',
      Config: {
        Image: 'ghcr.io/jokre17/factorio-docker-manager:v1.0.0',
        Labels: {
          'org.opencontainers.image.source': 'https://github.com/JoKre17/factorio-docker-manager',
        },
        Env: [],
        Cmd: null,
      },
      State: { Status: 'exited', Running: false, ExitCode: 0, StartedAt: '2026-01-02T00:00:00Z', FinishedAt: '2026-01-03T00:00:00Z' },
      HostConfig: { NetworkMode: 'bridge', RestartPolicy: { Name: 'no', MaximumRetryCount: 0 }, PortBindings: {} },
      NetworkSettings: { Ports: {} },
      Mounts: [{ Type: 'bind', Source: view, Destination: view, RW: true }],
    },
  ];

  const fakeDocker = createFakeDocker({ selfId, hostRoot: view, view, initialContainers });
  let app;
  try {
    await listenServer(fakeDocker.server, socketPath);
    app = createApp({ dockerSocketPath: socketPath, stateFilePath, dataView: view, selfId, readMountInfo });
    const port = await listenServer(app);

    const preview = await requestHttp(port, {
      method: 'POST',
      path: '/api/servers/create-preview',
      headers: { 'Content-Type': 'application/json' },
      body: { name: 'factorio_savegame_demo', gamePort: 34210 },
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.valid, true);
    assert.deepEqual(preview.json.conflicts, []);

    const created = await requestHttp(port, {
      method: 'POST',
      path: '/api/servers/create',
      headers: { 'Content-Type': 'application/json' },
      body: { name: 'factorio_savegame_demo', gamePort: 34210, autoAdopt: true },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.adopted, true);
  } finally {
    if (app) await closeServer(app);
    await closeServer(fakeDocker.server);
    await rm(dir, { recursive: true, force: true });
  }

  // Unit-level verification of non-exempt cases with checkServerCreationConflicts.
  const plan = buildServerContainerPlan(validateCreateServerRequest({ name: 'demo', gamePort: 34211 }), {
    hostRoot: '/host-data',
    uid: 1000,
    gid: 1000,
  });
  const self = {
    Id: selfId,
    Image: 'sha256:mgr',
    Config: {
      Image: 'ghcr.io/jokre17/factorio-docker-manager:main',
      Labels: {
        'com.docker.swarm.service.id': 'swarm-svc',
        'org.opencontainers.image.source': 'https://github.com/JoKre17/factorio-docker-manager',
      },
    },
    Mounts: [{ Type: 'bind', Source: '/host-data', Destination: '/managed-data', RW: true }],
  };

  // Stopped Factorio container mounting /host-data/demo must still conflict and include name + state.
  const factorioConflicts = await checkServerCreationConflicts(plan, {
    view: '/managed-data',
    hostRoot: '/host-data',
    selfId,
    self,
    containers: [
      {
        Id: `111111111111${'0'.repeat(52)}`,
        Names: ['/factorio-demo-old'],
        Image: 'factoriotools/factorio:stable',
        State: 'exited',
        Labels: {},
        Mounts: [{ Type: 'bind', Source: '/host-data/demo', Destination: '/factorio', RW: true }],
      },
    ],
  });
  assert.equal(factorioConflicts.length, 1);
  assert.match(factorioConflicts[0], /factorio-demo-old/);
  assert.match(factorioConflicts[0], /exited/);
  assert.match(factorioConflicts[0], /111111111111/);

  // Stopped unrelated container mounting /host-data must still conflict and include name + state.
  const unrelatedConflicts = await checkServerCreationConflicts(plan, {
    view: '/managed-data',
    hostRoot: '/host-data',
    selfId,
    self,
    containers: [
      {
        Id: `222222222222${'0'.repeat(52)}`,
        Names: ['/backup-job'],
        Image: 'alpine:latest',
        State: 'exited',
        Labels: {},
        Mounts: [{ Type: 'bind', Source: '/host-data', Destination: '/backup', RW: true }],
      },
    ],
  });
  assert.equal(unrelatedConflicts.length, 1);
  assert.match(unrelatedConflicts[0], /backup-job/);
  assert.match(unrelatedConflicts[0], /exited/);

  // Running duplicate manager container must still conflict.
  const runningDupConflicts = await checkServerCreationConflicts(plan, {
    view: '/managed-data',
    hostRoot: '/host-data',
    selfId,
    self,
    containers: [
      {
        Id: `333333333333${'0'.repeat(52)}`,
        Names: ['/factorio-manager-dup'],
        Image: 'ghcr.io/jokre17/factorio-docker-manager:main',
        State: 'running',
        Labels: { 'org.opencontainers.image.source': 'https://github.com/JoKre17/factorio-docker-manager' },
        Mounts: [{ Type: 'bind', Source: '/host-data', Destination: '/managed-data', RW: true }],
      },
    ],
  });
  assert.equal(runningDupConflicts.length, 1);
  assert.match(runningDupConflicts[0], /factorio-manager-dup/);
  assert.match(runningDupConflicts[0], /running/);

  // Stopped previous manager container with a non-view overlapping mount must still conflict.
  const extraMountConflicts = await checkServerCreationConflicts(plan, {
    view: '/managed-data',
    hostRoot: '/host-data',
    selfId,
    self,
    containers: [
      {
        Id: `444444444444${'0'.repeat(52)}`,
        Names: ['/factorio-manager-old'],
        Image: 'ghcr.io/jokre17/factorio-docker-manager:main',
        State: 'exited',
        Labels: { 'org.opencontainers.image.source': 'https://github.com/JoKre17/factorio-docker-manager' },
        Mounts: [{ Type: 'bind', Source: '/host-data/demo', Destination: '/other', RW: true }],
      },
    ],
  });
  assert.equal(extraMountConflicts.length, 1);
  assert.match(extraMountConflicts[0], /factorio-manager-old/);
});
