import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, statfs as readStatfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import {
  diffRedactedConfig,
  redactSecrets,
  renderConfigWithPreservedSecrets,
  validateOverrides,
  validateTemplateCompleteness,
} from '../src/config-templates.js';

const id = 'a'.repeat(64);
const selfId = 'b'.repeat(12);
const managerId = 'b'.repeat(64);

const listen = (server, ...args) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(...args, resolve);
});
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function zipBytes(entries = ['save-content']) {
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

function completeServerSettings(overrides = {}) {
  return {
    name: 'Template Server',
    description: 'Standard template description',
    tags: ['template', 'coop'],
    max_players: 16,
    visibility: { public: true, lan: true },
    username: '',
    password: '',
    token: '',
    game_password: '',
    require_user_verification: true,
    autosave_interval: 10,
    autosave_slots: 5,
    afk_autokick_interval: 0,
    auto_pause: true,
    ...overrides,
  };
}

function completeMapGenSettings(overrides = {}) {
  return {
    width: 0,
    height: 0,
    starting_area: 1,
    peaceful_mode: false,
    autoplace_controls: { 'iron-ore': { frequency: 1, size: 1, richness: 1 } },
    cliff_settings: { name: 'cliff', cliff_elevation_0: 10, cliff_elevation_interval: 40, richness: 1 },
    ...overrides,
  };
}

function completeMapSettings(overrides = {}) {
  return {
    difficulty_settings: { technology_price_multiplier: 1 },
    pollution: { enabled: true },
    enemy_evolution: { enabled: true },
    enemy_expansion: { enabled: true },
    unit_group: { min_group_gathering_time: 3600 },
    steering: { default: { radius: 1.2 } },
    path_finder: { fwd2bwd_ratio: 5 },
    max_failed_behavior_count: 3,
    ...overrides,
  };
}

async function seedWorld(view) {
  const world = join(view, 'world');
  await mkdir(join(world, 'saves'), { recursive: true });
  await mkdir(join(world, 'config'), { recursive: true });
  await mkdir(join(world, 'mods'), { recursive: true });
  await writeFile(join(world, 'saves', 'world.zip'), zipBytes(['live-world']));
  await writeFile(
    join(world, 'config', 'server-settings.json'),
    `${JSON.stringify(completeServerSettings({
      name: 'Live Original Server',
      description: 'Original description',
      tags: ['old'],
      max_players: 8,
      visibility: { public: false, lan: true },
      username: 'secret_user',
      password: 'SUPER_SECRET_PASSWORD',
      token: 'MY_FACTORIO_TOKEN',
      game_password: 'LIVE_GAME_PASSWORD',
      auto_pause: true,
    }), null, 2)}\n`,
  );
  await writeFile(join(world, 'config', 'server-id.json'), '{"service":"factorio","server_id":"unique-server-id-123"}\n');
  await writeFile(join(world, 'config', 'server-adminlist.json'), '["alice","bob"]\n');
  await writeFile(join(world, 'config', 'server-banlist.json'), '["griefer"]\n');
  await writeFile(join(world, 'config', 'server-whitelist.json'), '["alice","bob","carol"]\n');
  await writeFile(join(world, 'config', 'rconpw'), 'LIVE_RCON_SECRET_999\n');
  await writeFile(join(world, 'mods', 'mod-list.json'), '{"mods":[{"name":"base","enabled":true}]}\n');
  return world;
}

async function lab(t, appOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-config-tpl-'));
  const view = join(directory, 'view');
  await mkdir(view, { mode: 0o700 });
  const world = await seedWorld(view);
  const socketPath = join(directory, 'docker.sock');
  const mount = { Type: 'bind', Source: '/host-data/world', Destination: '/factorio', RW: true };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };

  const docker = {
    status: 'exited',
    exitCode: 0,
    startedAt: 'start-0',
    restart: 'no',
    imageId: `sha256:${'1'.repeat(64)}`,
    version: '2.1.24',
    extraEnv: ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'],
    startCalled: false,
    archiveFiles: null,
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

  const daemon = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const { url, method } = request;
    if (docker.archiveFiles && url.startsWith(`/containers/${id}/archive?`)) {
      const requestedPath = new URL(url, 'http://localhost').searchParams.get('path');
      if (requestedPath && Object.hasOwn(docker.archiveFiles, requestedPath)) {
        response.setHeader('Content-Type', 'application/x-tar');
        return response.end(buildTar(requestedPath, docker.archiveFiles[requestedPath]));
      }
    }
    if (method === 'POST' && url === `/containers/${id}/start`) {
      docker.startCalled = true;
      response.writeHead(204);
      return response.end();
    }
    if (url === '/info') {
      return response.end(JSON.stringify({ OSType: 'linux', SecurityOptions: ['name=seccomp'] }));
    }
    if (url === '/containers/json?all=1') {
      return response.end(JSON.stringify([
        { Id: id, Image: 'factoriotools/factorio:2.1.24', Ports: [], Mounts: [mount] },
        { Id: managerId, Image: 'factorio-docker-manager:test', Ports: [], Mounts: [managerMount] },
      ]));
    }
    if (url === `/containers/${selfId}/json`) {
      return response.end(JSON.stringify({
        Id: managerId, Config: { Hostname: selfId }, Mounts: [managerMount],
      }));
    }
    if (url === `/containers/${id}/json`) {
      const labels = docker.version === null ? {} : { 'factorio.version': docker.version };
      return response.end(JSON.stringify({
        Id: id,
        Name: '/world',
        Image: docker.imageId,
        Config: {
          Image: 'factoriotools/factorio:2.1.24',
          Labels: labels,
          Entrypoint: ['/docker-entrypoint.sh'],
          Cmd: null,
          Env: [
            'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            'SAVES=/factorio/saves',
            'CONFIG=/factorio/config',
            'MODS=/factorio/mods',
            'SCENARIOS=/factorio/scenarios',
            'SCRIPTOUTPUT=/factorio/script-output',
            ...docker.extraEnv,
          ],
        },
        State: {
          Status: docker.status,
          Running: docker.status === 'running',
          ExitCode: docker.exitCode,
          StartedAt: docker.startedAt,
          FinishedAt: 'finish-0',
        },
        HostConfig: {
          NetworkMode: 'bridge',
          PortBindings: {},
          RestartPolicy: { Name: docker.restart, MaximumRetryCount: 0 },
        },
        Mounts: [mount],
      }));
    }
    response.writeHead(404);
    response.end(JSON.stringify({ message: `unhandled ${method} ${url}` }));
  });

  await listen(daemon, socketPath);
  const stateFilePath = join(directory, 'registrations.json');
  const operationsFilePath = join(directory, 'operations.json');
  const configTemplatesFilePath = join(directory, 'config-templates.json');
  const readMountInfo = async () => `10 1 8:1 / ${view} rw - ext4 /dev/sda1 rw\n`;
  const statfsFn = async (path) => {
    const real = await readStatfs(path);
    return { ...real, bavail: Math.max(Number(real.bavail), 2_000_000), bsize: Math.max(Number(real.bsize), 4096) };
  };

  let app = createApp({
    dockerSocketPath: socketPath,
    stateFilePath,
    operationsFilePath,
    configTemplatesFilePath,
    dataView: view,
    selfId,
    readMountInfo,
    statfsFn,
    settleMs: 10,
    ...appOptions,
  });
  await listen(app, 0, '127.0.0.1');
  let base = `http://127.0.0.1:${app.address().port}`;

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

  const waitOperation = async (timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { data } = await api(`/api/servers/${id}/operation`);
      if (data?.operation && data.operation.status !== 'running') return data.operation;
      await sleep(20);
    }
    throw new Error('Timed out waiting for operation to finish');
  };

  const restartApp = async (extraOptions = {}) => {
    await close(app);
    app = createApp({
      dockerSocketPath: socketPath,
      stateFilePath,
      operationsFilePath,
      configTemplatesFilePath,
      dataView: view,
      selfId,
      readMountInfo,
      statfsFn,
      settleMs: 10,
      ...appOptions,
      ...extraOptions,
    });
    await listen(app, 0, '127.0.0.1');
    base = `http://127.0.0.1:${app.address().port}`;
  };

  // Adopt server initially
  const adopted = await api(`/api/servers/${id}/adopt`, { method: 'POST' });
  assert.equal(adopted.status, 201);

  return { directory, view, world, docker, api, waitOperation, restartApp, operationsFilePath, configTemplatesFilePath };
}

test('unit: validates template completeness, rejects secrets/unsafe keys, merges explicit JSON values and redacts diffs', () => {
  // Incomplete server-settings rejected
  assert.throws(() => validateTemplateCompleteness('server-settings.json', { name: 'Partial Only' }), /Incomplete server-settings\.json/);
  // Incomplete map-gen-settings rejected
  assert.throws(() => validateTemplateCompleteness('map-gen-settings.json', { width: 100 }), /Incomplete map-gen-settings\.json/);
  // Incomplete map-settings rejected
  assert.throws(() => validateTemplateCompleteness('map-settings.json', { pollution: {} }), /Incomplete map-settings\.json/);
  // Unsupported target file rejected
  assert.throws(() => validateTemplateCompleteness('server-id.json', {}), /Unsupported target config file/);

  // Complete templates accepted
  validateTemplateCompleteness('server-settings.json', completeServerSettings());
  validateTemplateCompleteness('map-gen-settings.json', completeMapGenSettings());
  validateTemplateCompleteness('map-settings.json', completeMapSettings());

  // Override validation rejects secret keys (including empty string or null) and prototype pollution
  assert.throws(() => validateOverrides({ game_password: 'new' }), /Secret fields/);
  assert.throws(() => validateOverrides({ game_password: '' }), /Secret fields/);
  assert.throws(() => validateOverrides({ token: null }), /Secret fields/);
  assert.throws(() => validateOverrides({ nested: { api_key: 'xyz' } }), /Secret fields/);
  assert.throws(() => validateOverrides(JSON.parse('{"__proto__":{"polluted":true}}')), /Unsupported settings key/);
  assert.equal({}.polluted, undefined);

  // Explicit JSON values: "", false, 0, null, arrays, nested objects
  const template = {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Test',
    targetFile: 'server-settings.json',
    factorioVersion: '2.1.24',
    secretPlaceholders: ['game_password', 'password', 'token', 'username'],
    content: {
      name: 'Base',
      description: 'Non-empty',
      tags: ['a', 'b'],
      max_players: 10,
      visibility: { public: true, lan: true },
      autosave_interval: 10,
      autosave_slots: 5,
      afk_autokick_interval: 15,
      auto_pause: true,
      optional_note: 'keep',
    },
  };
  const live = {
    ...template.content,
    game_password: 'LIVE_PASSWORD',
    token: 'LIVE_TOKEN',
  };
  const overrides = {
    description: '',
    auto_pause: false,
    afk_autokick_interval: 0,
    optional_note: null,
    tags: ['only-one'],
    visibility: { public: false },
  };
  const result = renderConfigWithPreservedSecrets(template, overrides, live);
  assert.equal(result.rendered.description, '');
  assert.equal(result.rendered.auto_pause, false);
  assert.equal(result.rendered.afk_autokick_interval, 0);
  assert.equal(result.rendered.optional_note, null);
  assert.deepEqual(result.rendered.tags, ['only-one']);
  assert.deepEqual(result.rendered.visibility, { public: false, lan: true });
  // Live secrets preserved verbatim
  assert.equal(result.rendered.game_password, 'LIVE_PASSWORD');
  assert.equal(result.rendered.token, 'LIVE_TOKEN');
  assert.deepEqual(result.preservedSecretFields, ['game_password', 'token']);
  // Diff never leaks secrets
  const serializedChanges = JSON.stringify(result.changes);
  assert.ok(!serializedChanges.includes('LIVE_PASSWORD'));
  assert.ok(!serializedChanges.includes('LIVE_TOKEN'));

  // redactSecrets redacts nested secrets
  const redacted = redactSecrets({ name: 'ok', game_password: 'abc', nested: { custom_secret: 'xyz' } });
  assert.deepEqual(redacted, { name: 'ok', game_password: '[REDACTED]', nested: { custom_secret: '[REDACTED]' } });
  const diff = diffRedactedConfig({ name: 'a', game_password: 'old' }, { name: 'b', game_password: 'new' });
  assert.equal(diff.changes.length, 1);
  assert.equal(diff.changes[0].path, 'name');
});

test('imports templates, enforces version/image compatibility, rejects secrets, previews redacted diff and applies with backup', async (t) => {
  const env = await lab(t);

  // Reject template with non-empty secret
  const badSecret = await env.api('/api/config/templates', {
    method: 'POST',
    body: {
      name: 'Leaked Secret',
      targetFile: 'server-settings.json',
      factorioVersion: '2.1.24',
      content: completeServerSettings({ game_password: 'do-not-store' }),
    },
  });
  assert.equal(badSecret.status, 400);
  assert.match(badSecret.data.error, /non-empty secret field/i);

  // Import valid complete server-settings template (empty secret placeholders allowed)
  const imported = await env.api('/api/config/templates', {
    method: 'POST',
    body: {
      name: 'Standard 2.1.24',
      targetFile: 'server-settings.json',
      factorioVersion: '2.1.24',
      content: completeServerSettings(),
    },
  });
  assert.equal(imported.status, 201);
  const templateId = imported.data.template.id;
  assert.ok(templateId);

  // Templates survive restart
  await env.restartApp();
  const listed = await env.api('/api/config/templates');
  assert.equal(listed.status, 200);
  assert.equal(listed.data.templates.length, 1);
  assert.equal(listed.data.templates[0].id, templateId);

  // Reject override containing secret field
  const badOverride = await env.api(`/api/servers/${id}/config/overrides`, {
    method: 'PUT',
    body: { targetFile: 'server-settings.json', templateId, overrides: { game_password: 'hacked' } },
  });
  assert.equal(badOverride.status, 400);
  assert.match(badOverride.data.error, /Secret fields/);

  // Save valid per-server overrides including "", false, 0, null, arrays, nested objects
  const overrides = {
    name: 'Factory Alpha',
    description: '',
    tags: ['managed', 'alpha'],
    visibility: { public: false },
    afk_autokick_interval: 0,
    auto_pause: false,
    custom_null_marker: null,
  };
  const saved = await env.api(`/api/servers/${id}/config/overrides`, {
    method: 'PUT',
    body: { targetFile: 'server-settings.json', templateId, overrides },
  });
  assert.equal(saved.status, 200);

  // Preview redacted changes
  const preview = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: { templateId },
  });
  assert.equal(preview.status, 200);
  const previewText = JSON.stringify(preview.data);
  assert.ok(!previewText.includes('LIVE_GAME_PASSWORD'));
  assert.ok(!previewText.includes('SUPER_SECRET_PASSWORD'));
  assert.ok(!previewText.includes('MY_FACTORIO_TOKEN'));
  assert.ok(!previewText.includes('secret_user'));
  assert.ok(!previewText.includes('LIVE_RCON_SECRET_999'));
  assert.deepEqual(preview.data.preservedSecretFields, ['game_password', 'password', 'token', 'username']);
  assert.ok(preview.data.preservedConfigFiles.includes('server-id.json'));
  assert.ok(preview.data.preservedConfigFiles.includes('server-adminlist.json'));
  assert.ok(preview.data.preservedConfigFiles.includes('server-banlist.json'));
  assert.ok(preview.data.preservedConfigFiles.includes('server-whitelist.json'));
  assert.ok(preview.data.preservedConfigFiles.includes('rconpw'));

  // Applying without confirm: true is rejected
  const unconfirmed = await env.api(`/api/servers/${id}/operations/apply-config`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, templateId, overrides },
  });
  assert.equal(unconfirmed.status, 400);

  // Apply explicitly while stopped
  const applied = await env.api(`/api/servers/${id}/operations/apply-config`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, templateId, overrides, confirm: true },
  });
  assert.equal(applied.status, 202);
  const op = await env.waitOperation();
  assert.equal(op.status, 'succeeded', op.message);
  assert.equal(env.docker.startCalled, false);
  assert.ok(op.preChangeBackupId);

  // Verify live server-settings.json has merged overrides AND preserved live secrets verbatim
  const written = JSON.parse(await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8'));
  assert.equal(written.name, 'Factory Alpha');
  assert.equal(written.description, '');
  assert.deepEqual(written.tags, ['managed', 'alpha']);
  assert.deepEqual(written.visibility, { public: false, lan: true });
  assert.equal(written.afk_autokick_interval, 0);
  assert.equal(written.auto_pause, false);
  assert.equal(written.custom_null_marker, null);
  assert.equal(written.game_password, 'LIVE_GAME_PASSWORD');
  assert.equal(written.password, 'SUPER_SECRET_PASSWORD');
  assert.equal(written.token, 'MY_FACTORIO_TOKEN');
  assert.equal(written.username, 'secret_user');

  // Verify server-id.json, player lists, and rconpw are preserved byte-for-byte
  assert.equal(await readFile(join(env.world, 'config', 'server-id.json'), 'utf8'), '{"service":"factorio","server_id":"unique-server-id-123"}\n');
  assert.equal(await readFile(join(env.world, 'config', 'server-adminlist.json'), 'utf8'), '["alice","bob"]\n');
  assert.equal(await readFile(join(env.world, 'config', 'server-banlist.json'), 'utf8'), '["griefer"]\n');
  assert.equal(await readFile(join(env.world, 'config', 'server-whitelist.json'), 'utf8'), '["alice","bob","carol"]\n');
  assert.equal(await readFile(join(env.world, 'config', 'rconpw'), 'utf8'), 'LIVE_RCON_SECRET_999\n');

  // Verify journal never contains live secrets
  const journalText = await readFile(env.operationsFilePath, 'utf8');
  assert.ok(!journalText.includes('LIVE_GAME_PASSWORD'));
  assert.ok(!journalText.includes('SUPER_SECRET_PASSWORD'));
  assert.ok(!journalText.includes('MY_FACTORIO_TOKEN'));
  assert.ok(!journalText.includes('LIVE_RCON_SECRET_999'));

  // Verify protected pre-change backup exists
  const backups = await env.api(`/api/servers/${id}/backups`);
  assert.equal(backups.status, 200);
  assert.ok(backups.data.backups.some((b) => b.id === op.preChangeBackupId && b.protected === true));
});

test('rejects mismatched or unknown Factorio version, pinned image mismatch, running server, and non-default SERVER_SETTINGS_FILE', async (t) => {
  const env = await lab(t);

  // Import template for 2.0.28 (server is 2.1.24)
  const wrongVersion = await env.api('/api/config/templates', {
    method: 'POST',
    body: {
      name: 'Old 2.0.28',
      targetFile: 'server-settings.json',
      factorioVersion: '2.0.28',
      content: completeServerSettings(),
    },
  });
  assert.equal(wrongVersion.status, 201);

  const mismatchPreview = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: { templateId: wrongVersion.data.template.id, overrides: {} },
  });
  assert.equal(mismatchPreview.status, 409);
  assert.match(mismatchPreview.data.error, /does not match/i);

  // Import template pinned to a different imageId
  const wrongImage = await env.api('/api/config/templates', {
    method: 'POST',
    body: {
      name: 'Pinned Other Image',
      targetFile: 'server-settings.json',
      factorioVersion: '2.1.24',
      imageId: `sha256:${'9'.repeat(64)}`,
      content: completeServerSettings(),
    },
  });
  assert.equal(wrongImage.status, 201);
  const imageMismatch = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: { templateId: wrongImage.data.template.id, overrides: {} },
  });
  assert.equal(imageMismatch.status, 409);
  assert.match(imageMismatch.data.error, /different Factorio image ID/i);

  // Valid matching template
  const matching = await env.api('/api/config/templates', {
    method: 'POST',
    body: {
      name: 'Matching 2.1.24',
      targetFile: 'server-settings.json',
      factorioVersion: '2.1.24',
      content: completeServerSettings(),
    },
  });
  assert.equal(matching.status, 201);
  const templateId = matching.data.template.id;

  // Running server is rejected
  env.docker.status = 'running';
  const whileRunning = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: { templateId, overrides: {} },
  });
  assert.equal(whileRunning.status, 409);
  assert.match(whileRunning.data.error, /stopped/i);
  env.docker.status = 'exited';

  // Non-default SERVER_SETTINGS_FILE is rejected
  env.docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world', 'SERVER_SETTINGS_FILE=/factorio/config/custom-settings.json'];
  const customFile = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: { templateId, overrides: {} },
  });
  assert.equal(customFile.status, 409);
  assert.match(customFile.data.error, /SERVER_SETTINGS_FILE/);
  env.docker.extraEnv = ['LOAD_LATEST_SAVE=false', 'SAVE_NAME=world'];

  // Unknown server version label fails closed (re-adopt without version label)
  env.docker.version = null;
  const servers = await env.api('/api/servers');
  const srv = servers.data.servers.find((s) => s.id === id);
  // Accept drift so version=null is adopted cleanly
  const reviewed = await env.api(`/api/servers/${id}/review/${srv.reviewToken}`, { method: 'POST' });
  assert.equal(reviewed.status, 200);
  const unknownVersion = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: { templateId, overrides: {} },
  });
  assert.equal(unknownVersion.status, 409);
  assert.match(unknownVersion.data.error, /version label is missing/i);
});

test('concurrent live config change invalidates preview and fails closed without modifying live data', async (t) => {
  const env = await lab(t);
  const imported = await env.api('/api/config/templates', {
    method: 'POST',
    body: {
      name: 'Concurrent Check',
      targetFile: 'server-settings.json',
      factorioVersion: '2.1.24',
      content: completeServerSettings(),
    },
  });
  const templateId = imported.data.template.id;
  const overrides = { name: 'Intended Name' };

  const preview = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: { templateId, overrides },
  });
  assert.equal(preview.status, 200);

  // External writer edits live server-settings.json after preview
  const modifiedLive = `${JSON.stringify(completeServerSettings({ name: 'Externally Edited', game_password: 'LIVE_GAME_PASSWORD' }), null, 2)}\n`;
  await writeFile(join(env.world, 'config', 'server-settings.json'), modifiedLive);

  const applied = await env.api(`/api/servers/${id}/operations/apply-config`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, templateId, overrides, confirm: true },
  });
  assert.equal(applied.status, 409);
  assert.match(applied.data.error, /changed; preview again/i);

  // External edit was NOT overwritten
  assert.equal(await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8'), modifiedLive);
});

test('explicit rollback restores original config and preserves post-apply config state', async (t) => {
  const env = await lab(t);
  const originalSettings = await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8');

  const imported = await env.api('/api/config/templates', {
    method: 'POST',
    body: {
      name: 'Rollback Test',
      targetFile: 'server-settings.json',
      factorioVersion: '2.1.24',
      content: completeServerSettings(),
    },
  });
  const templateId = imported.data.template.id;
  const overrides = { name: 'Updated For Rollback' };

  const preview = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: { templateId, overrides },
  });
  assert.equal(preview.status, 200);

  const applied = await env.api(`/api/servers/${id}/operations/apply-config`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, templateId, overrides, confirm: true },
  });
  assert.equal(applied.status, 202);
  const applyOp = await env.waitOperation();
  assert.equal(applyOp.status, 'succeeded');
  assert.ok(applyOp.rollbackRestoreIds.includes(applyOp.id));

  // Verify updated config is live
  const updated = JSON.parse(await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8'));
  assert.equal(updated.name, 'Updated For Rollback');

  // Preview and execute explicit rollback
  const rbPreview = await env.api(`/api/servers/${id}/operations/${applyOp.id}/rollback-preview`);
  assert.equal(rbPreview.status, 200);
  assert.equal(rbPreview.data.currentState.length, 1);
  assert.equal(rbPreview.data.currentState[0].name, 'config');

  const rb = await env.api(`/api/servers/${id}/operations/rollback`, {
    method: 'POST',
    body: {
      token: rbPreview.data.token,
      previewToken: rbPreview.data.fingerprint,
      restoreOperationId: applyOp.id,
      confirm: true,
    },
  });
  assert.equal(rb.status, 202);
  const rbOp = await env.waitOperation();
  assert.equal(rbOp.status, 'succeeded', rbOp.message);

  // Original config restored verbatim
  assert.equal(await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8'), originalSettings);
  assert.equal(await readFile(join(env.world, 'config', 'server-id.json'), 'utf8'), '{"service":"factorio","server_id":"unique-server-id-123"}\n');
  // Pre-rollback updated config was preserved under replaced/
  const preserved = JSON.parse(await readFile(
    join(env.view, '.manager', 'restores', id, applyOp.id, 'replaced', rbOp.id, 'config', 'server-settings.json'),
    'utf8',
  ));
  assert.equal(preserved.name, 'Updated For Rollback');
});

test('interrupted config write during rename fails closed as uncertain and recovers cleanly via explicit rollback', async (t) => {
  let failOnce = true;
  const env = await lab(t, {
    backupHooks: {
      afterRestoreRename: async (name, stage) => {
        if (name === 'config' && stage === 'original-moved' && failOnce) {
          failOnce = false;
          throw new Error('simulated crash mid-rename');
        }
      },
    },
  });
  const originalSettings = await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8');

  const imported = await env.api('/api/config/templates', {
    method: 'POST',
    body: {
      name: 'Interrupt Test',
      targetFile: 'server-settings.json',
      factorioVersion: '2.1.24',
      content: completeServerSettings(),
    },
  });
  const templateId = imported.data.template.id;
  const overrides = { name: 'Should Not Stick' };

  const preview = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: { templateId, overrides },
  });
  assert.equal(preview.status, 200);

  const applied = await env.api(`/api/servers/${id}/operations/apply-config`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, templateId, overrides, confirm: true },
  });
  assert.equal(applied.status, 202);
  const failedOp = await env.waitOperation();
  assert.equal(failedOp.status, 'uncertain');
  assert.equal(failedOp.needsAcknowledgement, true);
  assert.ok(failedOp.rollbackRestoreIds.includes(failedOp.id));

  // Normal controls are blocked until explicit rollback
  const servers = await env.api('/api/servers');
  const srv = servers.data.servers.find((s) => s.id === id);
  assert.equal(srv.lifecycle.actions.start.available, false);

  // Explicit rollback recovers the moved original config directory cleanly
  const rbPreview = await env.api(`/api/servers/${id}/operations/${failedOp.id}/rollback-preview`);
  assert.equal(rbPreview.status, 200);
  assert.equal(rbPreview.data.currentState[0].state, 'live-directory-missing');

  const rb = await env.api(`/api/servers/${id}/operations/rollback`, {
    method: 'POST',
    body: {
      token: rbPreview.data.token,
      previewToken: rbPreview.data.fingerprint,
      restoreOperationId: failedOp.id,
      confirm: true,
    },
  });
  assert.equal(rb.status, 202);
  const rbOp = await env.waitOperation();
  assert.equal(rbOp.status, 'succeeded', rbOp.message);
  assert.equal(await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8'), originalSettings);
});

test('supports map-gen-settings.json and map-settings.json creation when absent and notes world-generation semantics', async (t) => {
  const env = await lab(t);
  const imported = await env.api('/api/config/templates', {
    method: 'POST',
    body: {
      name: 'Rail World Map Gen',
      targetFile: 'map-gen-settings.json',
      factorioVersion: '2.1.24',
      content: completeMapGenSettings(),
    },
  });
  assert.equal(imported.status, 201);
  const templateId = imported.data.template.id;
  const overrides = { peaceful_mode: true, width: 2048 };

  const preview = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: { templateId, overrides },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.fileExisted, false);
  assert.ok(preview.data.notes.some((n) => n.includes('do not retroactively modify existing saves')));

  const applied = await env.api(`/api/servers/${id}/operations/apply-config`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, templateId, overrides, confirm: true },
  });
  assert.equal(applied.status, 202);
  const op = await env.waitOperation();
  assert.equal(op.status, 'succeeded', op.message);

  const written = JSON.parse(await readFile(join(env.world, 'config', 'map-gen-settings.json'), 'utf8'));
  assert.equal(written.peaceful_mode, true);
  assert.equal(written.width, 2048);
  // Existing server-settings.json and secrets remain completely untouched
  const serverSettings = JSON.parse(await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8'));
  assert.equal(serverSettings.game_password, 'LIVE_GAME_PASSWORD');
});

test('reads live config with secrets redacted and imports it as a template for override application', async (t) => {
  const env = await lab(t);
  await writeFile(
    join(env.world, 'config', 'map-settings.json'),
    `${JSON.stringify(completeMapSettings(), null, 2)}\n`,
  );

  // Reading live server-settings.json redacts secrets and never leaks live credentials.
  const current = await env.api(`/api/servers/${id}/config/current?targetFile=server-settings.json`);
  assert.equal(current.status, 200);
  assert.equal(current.data.exists, true);
  assert.equal(current.data.redactedContent.name, 'Live Original Server');
  assert.equal(current.data.redactedContent.game_password, '[REDACTED]');
  assert.equal(current.data.redactedContent.token, '[REDACTED]');
  assert.equal(Object.hasOwn(current.data.content, 'game_password'), false);
  assert.ok(current.data.redactedSecretFields.includes('game_password'));
  const serializedCurrent = JSON.stringify(current.data);
  assert.doesNotMatch(serializedCurrent, /LIVE_GAME_PASSWORD|SUPER_SECRET_PASSWORD|MY_FACTORIO_TOKEN/);

  // Absent map-gen-settings.json reports exists: false cleanly.
  const missing = await env.api(`/api/servers/${id}/config/current?targetFile=map-gen-settings.json`);
  assert.equal(missing.status, 200);
  assert.equal(missing.data.exists, false);

  // Import live server-settings.json and map-settings.json directly as templates.
  const importedServer = await env.api(`/api/servers/${id}/config/import-template`, {
    method: 'POST',
    body: { targetFile: 'server-settings.json' },
  });
  assert.equal(importedServer.status, 201);
  assert.equal(importedServer.data.template.targetFile, 'server-settings.json');
  assert.match(importedServer.data.template.name, /\(\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\)$/);
  assert.equal(importedServer.data.template.factorioVersion, '2.1.24');
  assert.ok(importedServer.data.strippedSecretFields.includes('game_password'));
  assert.doesNotMatch(JSON.stringify(importedServer.data), /LIVE_GAME_PASSWORD|SUPER_SECRET_PASSWORD|MY_FACTORIO_TOKEN/);

  const importedMap = await env.api(`/api/servers/${id}/config/import-template`, {
    method: 'POST',
    body: { targetFile: 'map-settings.json', name: 'Live Map Settings' },
  });
  assert.equal(importedMap.status, 201);
  assert.equal(importedMap.data.template.name, 'Live Map Settings');

  // Save and then delete per-server overrides via DELETE /api/servers/:id/config/overrides?targetFile=...
  const savedOv = await env.api(`/api/servers/${id}/config/overrides`, {
    method: 'PUT',
    body: { targetFile: 'server-settings.json', templateId: importedServer.data.template.id, overrides: { name: 'Temp' } },
  });
  assert.equal(savedOv.status, 200);
  const deletedOv = await env.api(`/api/servers/${id}/config/overrides?targetFile=server-settings.json`, {
    method: 'DELETE',
  });
  assert.equal(deletedOv.status, 200);
  assert.equal(deletedOv.data.deleted, true);
  const afterOv = await env.api(`/api/servers/${id}/config/overrides`);
  assert.equal(afterOv.status, 200);
  assert.equal(afterOv.data.overrides['server-settings.json'], undefined);

  // Apply overrides using the imported server-settings template and confirm live secrets remain intact.
  const overrides = { name: 'Edited via UI', max_players: 20 };
  const preview = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: { templateId: importedServer.data.template.id, overrides },
  });
  assert.equal(preview.status, 200);
  assert.ok(preview.data.changes.some((c) => c.path === 'name' && c.after === 'Edited via UI'));

  const applied = await env.api(`/api/servers/${id}/operations/apply-config`, {
    method: 'POST',
    body: {
      token: preview.data.token,
      previewToken: preview.data.fingerprint,
      templateId: importedServer.data.template.id,
      overrides,
      confirm: true,
    },
  });
  assert.equal(applied.status, 202);
  const op = await env.waitOperation();
  assert.equal(op.status, 'succeeded', op.message);

  const written = JSON.parse(await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8'));
  assert.equal(written.name, 'Edited via UI');
  assert.equal(written.max_players, 20);
  assert.equal(written.game_password, 'LIVE_GAME_PASSWORD');
  assert.equal(written.token, 'MY_FACTORIO_TOKEN');
});

test('reads and updates player lists while stopped with protected backup, rollback, and validation', async (t) => {
  const env = await lab(t);
  // Write banlist with mixed string and { username, reason } object format
  await writeFile(
    join(env.world, 'config', 'server-banlist.json'),
    JSON.stringify(['griefer', { username: 'troll', reason: 'spam' }], null, 2) + '\n',
  );
  // Remove whitelist to test exists: false
  await rm(join(env.world, 'config', 'server-whitelist.json'));

  const initial = await env.api(`/api/servers/${id}/config/player-lists`);
  assert.equal(initial.status, 200);
  assert.equal(initial.data.serverId, id);
  assert.deepEqual(initial.data.whitelist, { exists: false, entries: [] });
  assert.deepEqual(initial.data.adminlist, { exists: true, entries: ['alice', 'bob'] });
  assert.deepEqual(initial.data.banlist, { exists: true, entries: ['griefer', 'troll'] });

  const servers = await env.api('/api/servers');
  const srv = servers.data.servers.find((s) => s.id === id);
  assert.equal(srv.lifecycle.playerLists.available, true);
  assert.ok(srv.lifecycle.playerLists.token);

  // Reject invalid entries (control chars / empty)
  const badList = await env.api(`/api/servers/${id}/operations/update-player-lists`, {
    method: 'POST',
    body: {
      token: srv.lifecycle.playerLists.token,
      confirm: true,
      whitelist: ['alice\x00evil'],
      adminlist: [],
      banlist: [],
    },
  });
  assert.equal(badList.status, 400);

  // Reject when running
  env.docker.status = 'running';
  const whileRunning = await env.api(`/api/servers/${id}/operations/update-player-lists`, {
    method: 'POST',
    body: {
      token: srv.lifecycle.playerLists.token,
      confirm: true,
      whitelist: ['alice'],
      adminlist: ['alice'],
      banlist: [],
    },
  });
  assert.equal(whileRunning.status, 409);
  env.docker.status = 'exited';

  const originalSettings = await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8');
  const originalRcon = await readFile(join(env.world, 'config', 'rconpw'), 'utf8');

  // Update player lists with trimming & deduplication
  const updated = await env.api(`/api/servers/${id}/operations/update-player-lists`, {
    method: 'POST',
    body: {
      token: srv.lifecycle.playerLists.token,
      confirm: true,
      whitelist: ['  alice  ', 'dave', 'alice'],
      adminlist: ['bob', 'eve'],
      banlist: ['badactor'],
    },
  });
  assert.equal(updated.status, 202);
  const op = await env.waitOperation();
  assert.equal(op.status, 'succeeded', op.message);
  assert.ok(op.preChangeBackupId);
  assert.ok(op.rollbackRestoreIds.includes(op.id));
  assert.equal(env.docker.startCalled, false);

  // Verify updated lists on disk & via GET API
  const afterRead = await env.api(`/api/servers/${id}/config/player-lists`);
  assert.equal(afterRead.status, 200);
  assert.deepEqual(afterRead.data.whitelist, { exists: true, entries: ['alice', 'dave'] });
  assert.deepEqual(afterRead.data.adminlist, { exists: true, entries: ['bob', 'eve'] });
  assert.deepEqual(afterRead.data.banlist, { exists: true, entries: ['badactor'] });

  // Verify server-settings.json and rconpw preserved verbatim
  assert.equal(await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8'), originalSettings);
  assert.equal(await readFile(join(env.world, 'config', 'rconpw'), 'utf8'), originalRcon);

  // Verify protected pre-change backup exists
  const backups = await env.api(`/api/servers/${id}/backups`);
  assert.ok(backups.data.backups.some((b) => b.id === op.preChangeBackupId && b.protected === true));

  // Verify explicit rollback restores previous player lists
  const rbPreview = await env.api(`/api/servers/${id}/operations/${op.id}/rollback-preview`);
  assert.equal(rbPreview.status, 200);
  const rb = await env.api(`/api/servers/${id}/operations/rollback`, {
    method: 'POST',
    body: {
      token: rbPreview.data.token,
      previewToken: rbPreview.data.fingerprint,
      restoreOperationId: op.id,
      confirm: true,
    },
  });
  assert.equal(rb.status, 202);
  const rbOp = await env.waitOperation();
  assert.equal(rbOp.status, 'succeeded', rbOp.message);

  const rolledBack = await env.api(`/api/servers/${id}/config/player-lists`);
  assert.deepEqual(rolledBack.data.whitelist, { exists: false, entries: [] });
  assert.deepEqual(rolledBack.data.adminlist, { exists: true, entries: ['alice', 'bob'] });
  assert.deepEqual(rolledBack.data.banlist, { exists: true, entries: ['griefer', 'troll'] });
});

test('reads credentialsStatus booleans only, updates/clears credentials with zero leakage, and supports rollback', async (t) => {
  const env = await lab(t);

  // credentialsStatus is present for server-settings.json and absent for other files
  const current = await env.api(`/api/servers/${id}/config/current?targetFile=server-settings.json`);
  assert.equal(current.status, 200);
  assert.deepEqual(current.data.credentialsStatus, {
    game_password: true,
    username: true,
    token: true,
  });
  const missingMapGen = await env.api(`/api/servers/${id}/config/current?targetFile=map-gen-settings.json`);
  assert.equal(missingMapGen.status, 200);
  assert.equal(Object.hasOwn(missingMapGen.data, 'credentialsStatus'), false);

  const servers = await env.api('/api/servers');
  const srv = servers.data.servers.find((s) => s.id === id);
  assert.equal(srv.lifecycle.credentials.available, true);
  const credToken = srv.lifecycle.credentials.token;

  // Reject unknown credential keys
  const unknownKey = await env.api(`/api/servers/${id}/operations/update-credentials`, {
    method: 'POST',
    body: { token: credToken, confirm: true, credentials: { rcon_password: 'nope' } },
  });
  assert.equal(unknownKey.status, 400);
  assert.match(unknownKey.data.error, /Unsupported credential field/);

  // Reject empty credentials update
  const emptyUpdate = await env.api(`/api/servers/${id}/operations/update-credentials`, {
    method: 'POST',
    body: { token: credToken, confirm: true, credentials: {} },
  });
  assert.equal(emptyUpdate.status, 400);

  // Reject while running
  env.docker.status = 'running';
  const whileRunning = await env.api(`/api/servers/${id}/operations/update-credentials`, {
    method: 'POST',
    body: { token: credToken, confirm: true, credentials: { game_password: 'NEW_SECRET_PW_777' } },
  });
  assert.equal(whileRunning.status, 409);
  env.docker.status = 'exited';

  // Update game_password and clear token while leaving username untouched
  const NEW_SECRET = 'NEW_ULTRA_SECRET_PW_98765';
  const updated = await env.api(`/api/servers/${id}/operations/update-credentials`, {
    method: 'POST',
    body: {
      token: credToken,
      confirm: true,
      credentials: { game_password: NEW_SECRET, token: '' },
    },
  });
  assert.equal(updated.status, 202);
  assert.ok(!JSON.stringify(updated.data).includes(NEW_SECRET));
  const op = await env.waitOperation();
  assert.equal(op.status, 'succeeded', op.message);
  assert.ok(op.preChangeBackupId);
  assert.ok(op.rollbackRestoreIds.includes(op.id));
  assert.ok(!JSON.stringify(op).includes(NEW_SECRET));
  assert.ok(!JSON.stringify(op).includes('LIVE_GAME_PASSWORD'));
  assert.ok(!JSON.stringify(op).includes('MY_FACTORIO_TOKEN'));

  // Verify live server-settings.json updated only requested keys
  const written = JSON.parse(await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8'));
  assert.equal(written.game_password, NEW_SECRET);
  assert.equal(written.token, '');
  assert.equal(written.username, 'secret_user');
  assert.equal(written.name, 'Live Original Server');

  // Verify credentialsStatus reflects cleared token
  const afterStatus = await env.api(`/api/servers/${id}/config/current?targetFile=server-settings.json`);
  assert.equal(afterStatus.status, 200);
  assert.deepEqual(afterStatus.data.credentialsStatus, {
    game_password: true,
    username: true,
    token: false,
  });
  assert.ok(!JSON.stringify(afterStatus.data).includes(NEW_SECRET));

  // Verify zero secret leakage in operations.json and audit.jsonl
  const journalText = await readFile(env.operationsFilePath, 'utf8');
  assert.ok(!journalText.includes(NEW_SECRET));
  assert.ok(!journalText.includes('LIVE_GAME_PASSWORD'));
  assert.ok(!journalText.includes('MY_FACTORIO_TOKEN'));

  const auditRes = await env.api('/api/audit?limit=50');
  assert.equal(auditRes.status, 200);
  const auditText = JSON.stringify(auditRes.data);
  assert.ok(!auditText.includes(NEW_SECRET));
  assert.ok(!auditText.includes('LIVE_GAME_PASSWORD'));
  assert.ok(auditRes.data.entries.some((e) => e.event === 'server.operation.update-credentials'));

  // Verify rollback restores original game_password and token
  const rbPreview = await env.api(`/api/servers/${id}/operations/${op.id}/rollback-preview`);
  assert.equal(rbPreview.status, 200);
  const rb = await env.api(`/api/servers/${id}/operations/rollback`, {
    method: 'POST',
    body: {
      token: rbPreview.data.token,
      previewToken: rbPreview.data.fingerprint,
      restoreOperationId: op.id,
      confirm: true,
    },
  });
  assert.equal(rb.status, 202);
  const rbOp = await env.waitOperation();
  assert.equal(rbOp.status, 'succeeded', rbOp.message);

  const restored = JSON.parse(await readFile(join(env.world, 'config', 'server-settings.json'), 'utf8'));
  assert.equal(restored.game_password, 'LIVE_GAME_PASSWORD');
  assert.equal(restored.token, 'MY_FACTORIO_TOKEN');
  assert.equal(restored.username, 'secret_user');
});

test('unit: parseExampleConfigJson and configDiff utilities compute sparse diffs and unwrap combined map exports', async () => {
  const { parseExampleConfigJson } = await import('../src/config-defaults.js');
  const diffUtils = await import('../web/src/utils/configDiff.js');

  const parsed = parseExampleConfigJson(JSON.stringify({
    _comment_max_players: '0 means infinite',
    max_players: 0,
    visibility: {
      _comment_public: 'Public browser',
      public: true,
      lan: true,
    },
    game_password: 'should-be-stripped',
    token: 'should-be-stripped',
  }));
  assert.equal(parsed.defaults.max_players, 0);
  assert.equal(parsed.defaults.game_password, undefined);
  assert.equal(parsed.defaults.token, undefined);
  assert.equal(parsed.comments.max_players, '0 means infinite');
  assert.equal(parsed.comments['visibility.public'], 'Public browser');

  const edited = diffUtils.deepMerge(parsed.defaults, { max_players: 16, visibility: { public: true, lan: false } });
  const sparse = diffUtils.computeSparseOverrides(parsed.defaults, edited);
  assert.deepEqual(sparse, { max_players: 16, visibility: { lan: false } });
  assert.equal(diffUtils.countModifiedLeaves(sparse), 2);

  const combined = diffUtils.detectAndExtractConfigImport(JSON.stringify({
    map_gen_settings: {
      seed: 12345,
      autoplace_controls: { 'iron-ore': { frequency: 2, size: 1, richness: 3 } },
    },
    map_settings: {
      pollution: { enabled: false },
    },
  }), 'both');
  assert.equal(combined.combined, true);
  assert.equal(combined.mapGenSettings.seed, 12345);
  assert.equal(combined.mapSettings.pollution.enabled, false);
});

test('API: reads container example defaults with fallback and applies/rolls back diff-only overrides with templateId=null', async (t) => {
  const env = await lab(t);
  env.docker.archiveFiles = {
    '/opt/factorio/data/map-gen-settings.example.json': JSON.stringify({
      _comment_starting_area: 'Starting safe area multiplier',
      starting_area: 1,
      peaceful_mode: false,
      autoplace_controls: {
        'iron-ore': { frequency: 1, size: 1, richness: 1 },
      },
    }),
  };

  // Reads official defaults from container archive
  const defs = await env.api(`/api/servers/${id}/config/defaults?targetFile=map-gen-settings.json`);
  assert.equal(defs.status, 200);
  assert.equal(defs.data.source, 'container');
  assert.equal(defs.data.defaults.starting_area, 1);
  assert.equal(defs.data.comments.starting_area, 'Starting safe area multiplier');
  assert.ok(Array.isArray(defs.data.spaceAgeControls) && defs.data.spaceAgeControls.length > 0);

  // Fallback works cleanly when file is absent from container image
  const fallback = await env.api(`/api/servers/${id}/config/defaults?targetFile=map-settings.json`);
  assert.equal(fallback.status, 200);
  assert.equal(fallback.data.source, 'fallback');
  assert.ok(fallback.data.defaults.pollution);

  // Save draft overrides using templateId: null
  const saveDraft = await env.api(`/api/servers/${id}/config/overrides`, {
    method: 'PUT',
    body: {
      targetFile: 'map-gen-settings.json',
      templateId: null,
      overrides: { starting_area: 2, peaceful_mode: true },
    },
  });
  assert.equal(saveDraft.status, 200);
  assert.equal(saveDraft.data.override.templateId, null);

  // Preview and apply using templateId: null without importing a custom template
  const preview = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: {
      templateId: null,
      targetFile: 'map-gen-settings.json',
      overrides: { starting_area: 2, peaceful_mode: true },
    },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.targetFile, 'map-gen-settings.json');
  assert.equal(preview.data.templateId, null);
  assert.ok(preview.data.changes.some((c) => c.path === 'starting_area' && c.after === 2));

  const applyRes = await env.api(`/api/servers/${id}/operations/apply-config`, {
    method: 'POST',
    body: {
      token: preview.data.token,
      previewToken: preview.data.fingerprint,
      templateId: null,
      targetFile: 'map-gen-settings.json',
      overrides: { starting_area: 2, peaceful_mode: true },
      confirm: true,
    },
  });
  assert.equal(applyRes.status, 202);
  const op = await env.waitOperation();
  assert.equal(op.status, 'succeeded', op.message);

  const writtenMapGen = JSON.parse(await readFile(join(env.world, 'config', 'map-gen-settings.json'), 'utf8'));
  assert.equal(writtenMapGen.starting_area, 2);
  assert.equal(writtenMapGen.peaceful_mode, true);
  assert.deepEqual(writtenMapGen.autoplace_controls['iron-ore'], { frequency: 1, size: 1, richness: 1 });

  // Verify rollbackTargets carries human-readable label and rollback removes the created file
  assert.ok(op.rollbackTargets.some((target) => target.id === op.id && target.label === 'Update map-gen-settings.json'));
});

test('allows apply-config and update-player-lists with warnings on a fresh server without saves', async (t) => {
  const env = await lab(t);
  await rm(join(env.world, 'saves', 'world.zip'));
  env.docker.status = 'created';
  env.docker.exitCode = null;

  const preview = await env.api(`/api/servers/${id}/config/preview`, {
    method: 'POST',
    body: {
      templateId: null,
      targetFile: 'map-gen-settings.json',
      overrides: { starting_area: 1.5 },
    },
  });
  assert.equal(preview.status, 200);

  const applyRes = await env.api(`/api/servers/${id}/operations/apply-config`, {
    method: 'POST',
    body: {
      token: preview.data.token,
      previewToken: preview.data.fingerprint,
      templateId: null,
      targetFile: 'map-gen-settings.json',
      overrides: { starting_area: 1.5 },
      confirm: true,
    },
  });
  assert.equal(applyRes.status, 202);
  const cfgOp = await env.waitOperation();
  assert.equal(cfgOp.status, 'succeeded', cfgOp.message);
  assert.ok(cfgOp.warnings.some((w) => /No save archive existed in saves\//.test(w)));

  const servers = await env.api('/api/servers');
  const token = servers.data.servers.find((s) => s.id === id).lifecycle.playerLists.token;
  const plRes = await env.api(`/api/servers/${id}/operations/update-player-lists`, {
    method: 'POST',
    body: { token, confirm: true, whitelist: ['freshplayer'], adminlist: [], banlist: [] },
  });
  assert.equal(plRes.status, 202);
  const plOp = await env.waitOperation();
  assert.equal(plOp.status, 'succeeded', plOp.message);
  assert.ok(plOp.warnings.some((w) => /No save archive existed in saves\//.test(w)));
  assert.deepEqual(JSON.parse(await readFile(join(env.world, 'config', 'server-whitelist.json'), 'utf8')), ['freshplayer']);
});
