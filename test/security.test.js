import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildHostnameAdvisory } from '../src/networking.js';
import { createApp } from '../src/server.js';
import { hashPassword, parsePasswordHash, resolveAuthConfig, SecurityError, verifyPassword } from '../src/security.js';

function createFakeDocker(containers = []) {
  const detailsById = new Map(containers.map((c) => [c.Id, c]));
  return http.createServer((req, res) => {
    if (req.url?.startsWith('/containers/json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(containers.map((c) => ({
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
    const inspect = /^\/containers\/([a-f0-9]{64})\/json$/.exec(req.url ?? '');
    if (inspect && detailsById.has(inspect[1])) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(detailsById.get(inspect[1])));
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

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
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers,
    }, (res) => {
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

function extractCookieValue(setCookieHeaders, name = 'fdm_session') {
  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : (setCookieHeaders ? [setCookieHeaders] : []);
  for (const header of list) {
    const match = new RegExp(`^${name}=([^;]*)`).exec(header);
    if (match) return { rawHeader: header, value: match[1] };
  }
  return null;
}

const SAMPLE_ID = 'a'.repeat(64);
const SAMPLE_CONTAINER = {
  Id: SAMPLE_ID,
  Name: '/factorio-sec-test',
  Image: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
  Config: {
    Image: 'factoriotools/factorio:2.1.24',
    Labels: { 'factorio.version': '2.1.24' },
    Env: [],
    Cmd: null,
  },
  State: { Status: 'exited', Running: false, ExitCode: 0, StartedAt: '2026-01-01T00:00:00Z', FinishedAt: '2026-01-01T00:01:00Z' },
  HostConfig: {
    NetworkMode: 'bridge',
    RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
    PortBindings: { '34197/udp': [{ HostIp: '0.0.0.0', HostPort: '34197' }] },
  },
  NetworkSettings: { Ports: {} },
  Mounts: [],
};

test('password hashing, verification, and fail-closed auth configuration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fdm-sec-cfg-'));
  try {
    const hash = hashPassword('correct-horse-battery-staple');
    assert.match(hash, /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
    assert.ok(parsePasswordHash(hash));
    assert.equal(verifyPassword('correct-horse-battery-staple', hash), true);
    assert.equal(verifyPassword('wrong-password', hash), false);
    assert.equal(verifyPassword('', hash), false);
    assert.equal(verifyPassword('correct-horse-battery-staple', 'plaintext-not-scrypt'), false);

    // Default unauthenticated config
    const disabled = resolveAuthConfig({});
    assert.equal(disabled.enabled, false);

    // AUTH_REQUIRED=true without password fails closed
    assert.throws(
      () => resolveAuthConfig({ AUTH_REQUIRED: 'true' }),
      (err) => err instanceof SecurityError && /AUTH_REQUIRED/.test(err.message),
    );

    // Malformed AUTH_PASSWORD_HASH fails closed
    assert.throws(
      () => resolveAuthConfig({ AUTH_PASSWORD_HASH: 'not-a-valid-hash' }),
      (err) => err instanceof SecurityError && /scrypt/.test(err.message),
    );

    // Configuring both AUTH_PASSWORD_HASH and AUTH_PASSWORD_FILE fails closed
    const hashFile = join(dir, 'auth.hash');
    await writeFile(hashFile, `${hash}\n`, { mode: 0o600 });
    await chmod(hashFile, 0o600);
    assert.throws(
      () => resolveAuthConfig({ AUTH_PASSWORD_HASH: hash, AUTH_PASSWORD_FILE: hashFile }),
      (err) => err instanceof SecurityError && /not both/.test(err.message),
    );

    // Valid owner-only AUTH_PASSWORD_FILE succeeds
    const fromFile = resolveAuthConfig({ AUTH_PASSWORD_FILE: hashFile, AUTH_REQUIRED: 'true', COOKIE_SECURE: 'true' });
    assert.equal(fromFile.enabled, true);
    assert.equal(fromFile.cookieSecure, true);
    assert.equal(verifyPassword('correct-horse-battery-staple', fromFile.passwordHash), true);

    // Loose permissions on AUTH_PASSWORD_FILE fail closed
    await chmod(hashFile, 0o644);
    assert.throws(
      () => resolveAuthConfig({ AUTH_PASSWORD_FILE: hashFile }),
      (err) => err instanceof SecurityError && /owner-only/.test(err.message),
    );

    // Symlink AUTH_PASSWORD_FILE fails closed
    await chmod(hashFile, 0o600);
    const linkPath = join(dir, 'auth-link.hash');
    await symlink(hashFile, linkPath);
    assert.throws(
      () => resolveAuthConfig({ AUTH_PASSWORD_FILE: linkPath }),
      (err) => err instanceof SecurityError && /regular file/.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('authenticated sessions, cookie flags, CSRF protection, security headers, and logout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fdm-sec-http-'));
  const dockerSock = join(dir, 'docker.sock');
  const stateFile = join(dir, 'registrations.json');
  const auditFile = join(dir, 'audit.jsonl');
  const password = 'super-secret-operator-password-123';
  const passwordHash = hashPassword(password);

  let nowMs = Date.parse('2026-11-26T12:00:00.000Z');
  const docker = createFakeDocker([SAMPLE_CONTAINER]);
  await listenServer(docker, dockerSock);
  const app = createApp({
    dockerSocketPath: dockerSock,
    stateFilePath: stateFile,
    auditFilePath: auditFile,
    nowFn: () => new Date(nowMs),
    auth: {
      passwordHash,
      required: true,
      cookieSecure: true,
      idleTtlMs: 60_000,
      maxTtlMs: 180_000,
      maxSessions: 2,
    },
  });
  const port = await listenServer(app);

  try {
    // Public endpoints work without session and include security headers
    const health = await requestHttp(port, { path: '/healthz' });
    assert.equal(health.status, 200);
    assert.equal(health.headers['x-content-type-options'], 'nosniff');
    assert.equal(health.headers['x-frame-options'], 'DENY');
    assert.equal(health.headers['referrer-policy'], 'no-referrer');
    assert.ok(health.headers['content-security-policy']);

    const html = await requestHttp(port, { path: '/' });
    assert.equal(html.status, 200);
    assert.equal(html.headers['x-content-type-options'], 'nosniff');
    assert.equal(html.headers['x-frame-options'], 'DENY');
    assert.match(html.headers['content-security-policy'], /frame-ancestors 'none'/);

    const statusBefore = await requestHttp(port, { path: '/api/auth/status' });
    assert.equal(statusBefore.status, 200);
    assert.equal(statusBefore.headers['cache-control'], 'no-store');
    assert.equal(statusBefore.json.enabled, true);
    assert.equal(statusBefore.json.authenticated, false);
    assert.equal(statusBefore.json.csrfToken, null);

    // Protected API endpoints return 401 without session
    const unauthServers = await requestHttp(port, { path: '/api/servers' });
    assert.equal(unauthServers.status, 401);
    assert.equal(unauthServers.headers['cache-control'], 'no-store');

    const unauthAudit = await requestHttp(port, { path: '/api/audit' });
    assert.equal(unauthAudit.status, 401);

    const unauthAdopt = await requestHttp(port, { method: 'POST', path: `/api/servers/${SAMPLE_ID}/adopt` });
    assert.equal(unauthAdopt.status, 401);

    // Wrong password returns 401
    const badLogin = await requestHttp(port, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: { password: 'wrong-password' },
    });
    assert.equal(badLogin.status, 401);

    // Correct login sets HttpOnly, SameSite=Strict, Secure cookie and returns CSRF token
    const login = await requestHttp(port, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: { password },
    });
    assert.equal(login.status, 200);
    assert.equal(login.json.authenticated, true);
    assert.match(login.json.csrfToken, /^[a-f0-9]{64}$/);
    const cookie = extractCookieValue(login.headers['set-cookie']);
    assert.ok(cookie);
    assert.match(cookie.rawHeader, /HttpOnly/i);
    assert.match(cookie.rawHeader, /SameSite=Strict/i);
    assert.match(cookie.rawHeader, /Secure/i);
    assert.match(cookie.rawHeader, /Path=\//i);

    const cookieHeader = `fdm_session=${cookie.value}`;
    const csrfToken = login.json.csrfToken;

    // Authenticated GET succeeds
    const serversRes = await requestHttp(port, {
      path: '/api/servers',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(serversRes.status, 200);
    assert.equal(serversRes.json.servers.length, 1);

    // CSRF protection: missing X-CSRF-Token -> 403
    const missingCsrf = await requestHttp(port, {
      method: 'POST',
      path: `/api/servers/${SAMPLE_ID}/adopt`,
      headers: { Cookie: cookieHeader },
    });
    assert.equal(missingCsrf.status, 403);

    // CSRF protection: wrong X-CSRF-Token -> 403
    const wrongCsrf = await requestHttp(port, {
      method: 'POST',
      path: `/api/servers/${SAMPLE_ID}/adopt`,
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': '0'.repeat(64) },
    });
    assert.equal(wrongCsrf.status, 403);

    // CSRF protection: cross-origin Origin header -> 403 even with valid token
    const crossOrigin = await requestHttp(port, {
      method: 'POST',
      path: `/api/servers/${SAMPLE_ID}/adopt`,
      headers: {
        Cookie: cookieHeader,
        'X-CSRF-Token': csrfToken,
        Origin: 'https://evil.example.com',
      },
    });
    assert.equal(crossOrigin.status, 403);

    // CSRF protection: cross-site Sec-Fetch-Site -> 403 even with valid token
    const crossSite = await requestHttp(port, {
      method: 'POST',
      path: `/api/servers/${SAMPLE_ID}/adopt`,
      headers: {
        Cookie: cookieHeader,
        'X-CSRF-Token': csrfToken,
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    assert.equal(crossSite.status, 403);

    // Valid CSRF token + same-origin succeeds
    const adoptOk = await requestHttp(port, {
      method: 'POST',
      path: `/api/servers/${SAMPLE_ID}/adopt`,
      headers: {
        Cookie: cookieHeader,
        'X-CSRF-Token': csrfToken,
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    assert.equal(adoptOk.status, 201);

    // Logout requires CSRF token, clears cookie, and invalidates session
    const logoutBad = await requestHttp(port, {
      method: 'POST',
      path: '/api/auth/logout',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(logoutBad.status, 403);

    const logoutOk = await requestHttp(port, {
      method: 'POST',
      path: '/api/auth/logout',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrfToken },
    });
    assert.equal(logoutOk.status, 200);
    assert.match(String(logoutOk.headers['set-cookie']), /Max-Age=0/);

    const afterLogout = await requestHttp(port, {
      path: '/api/servers',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(afterLogout.status, 401);

    // Verify durable audit log mode 0600, contents, and zero secret leakage
    await app.auditLog.flush();
    const auditStat = await stat(auditFile);
    assert.equal(auditStat.mode & 0o777, 0o600);
    const rawAudit = await readFile(auditFile, 'utf8');
    assert.equal(rawAudit.includes(password), false, 'audit log must never contain password');
    assert.equal(rawAudit.includes(cookie.value), false, 'audit log must never contain raw session token');
    assert.equal(rawAudit.includes(csrfToken), false, 'audit log must never contain raw CSRF token');
    assert.equal(rawAudit.includes(passwordHash), false, 'audit log must never contain password hash');

    const lines = rawAudit.trim().split('\n').map((l) => JSON.parse(l));
    const events = lines.map((l) => l.event);
    assert.ok(events.includes('auth.login.failed'));
    assert.ok(events.includes('auth.login.succeeded'));
    assert.ok(events.includes('auth.csrf_rejected'));
    assert.ok(events.includes('server.adopt'));
    assert.ok(events.includes('auth.logout'));
    const adoptEntry = lines.find((l) => l.event === 'server.adopt');
    assert.equal(adoptEntry.serverId, SAMPLE_ID);
    assert.equal(adoptEntry.status, 201);
    assert.match(adoptEntry.actor, /^session:[a-f0-9]{12}$/);

    // Re-login to test GET /api/audit with bounded limit and session expiry
    const login2 = await requestHttp(port, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: { password },
    });
    const cookie2 = extractCookieValue(login2.headers['set-cookie']);
    const auditRes = await requestHttp(port, {
      path: '/api/audit?limit=3',
      headers: { Cookie: `fdm_session=${cookie2.value}` },
    });
    assert.equal(auditRes.status, 200);
    assert.equal(auditRes.json.count, 3);
    assert.equal(auditRes.json.truncated, true);

    // Idle expiry after 61 seconds
    nowMs += 61_000;
    const expired = await requestHttp(port, {
      path: '/api/servers',
      headers: { Cookie: `fdm_session=${cookie2.value}` },
    });
    assert.equal(expired.status, 401);
  } finally {
    await closeServer(app);
    await closeServer(docker);
    await rm(dir, { recursive: true, force: true });
  }
});

test('login rate limiting returns 429 with Retry-After and resets after window', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fdm-sec-rate-'));
  const dockerSock = join(dir, 'docker.sock');
  const stateFile = join(dir, 'registrations.json');
  const password = 'rate-limit-password';
  let nowMs = Date.parse('2026-11-26T15:00:00.000Z');

  const docker = createFakeDocker([]);
  await listenServer(docker, dockerSock);
  const app = createApp({
    dockerSocketPath: dockerSock,
    stateFilePath: stateFile,
    nowFn: () => new Date(nowMs),
    auth: {
      passwordHash: hashPassword(password),
      rateLimit: { windowMs: 60_000, maxPerIp: 3, maxGlobal: 10 },
    },
  });
  const port = await listenServer(app);

  try {
    for (let i = 0; i < 3; i++) {
      const fail = await requestHttp(port, {
        method: 'POST',
        path: '/api/auth/login',
        headers: { 'Content-Type': 'application/json' },
        body: { password: 'bad' },
      });
      assert.equal(fail.status, 401);
    }

    // 4th attempt is rate-limited even with correct password
    const blocked = await requestHttp(port, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: { password },
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers['retry-after']) >= 1);

    // Advance clock past window -> login succeeds
    nowMs += 61_000;
    const ok = await requestHttp(port, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: { password },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.authenticated, true);
  } finally {
    await app.auditLog.flush();
    await closeServer(app);
    await closeServer(docker);
    await rm(dir, { recursive: true, force: true });
  }
});

test('DNS SRV and Traefik hostname advisory helper', () => {
  const advisory = buildHostnameAdvisory({
    configured: [{ role: 'game', protocol: 'udp', hostPort: 34198 }],
    published: [],
    advertised: { endpoints: [{ address: 'factory.example.com:34198' }] },
  });
  assert.equal(advisory.gameUdpPort, 34198);
  assert.equal(advisory.dnsSrvExample, '_factorio._udp.factory.example.com IN SRV 0 5 34198 <target-host>.');
  assert.match(advisory.traefikNote, /cannot route ordinary UDP/i);
  assert.equal(advisory.reachability, 'unverified');
});
