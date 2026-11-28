import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, open, readFile, rm, stat, statfs as readStatfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { createApp } from '../src/server.js';
import { parseDependencySpec, readModInfoFromZipHandle } from '../src/mods.js';

const id = 'a'.repeat(64);
const selfId = 'b'.repeat(12);
const managerId = 'b'.repeat(64);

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

function buildExtraBlock(type, payload) {
  const header = Buffer.alloc(4);
  header.writeUInt16LE(type, 0);
  header.writeUInt16LE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function buildNtfsExtra() {
  // PKWARE APPNOTE 4.5.5: 4-byte reserved + tag 0x0001 (24-byte FILETIME mtime/atime/ctime).
  const payload = Buffer.alloc(32);
  payload.writeUInt16LE(0x0001, 4);
  payload.writeUInt16LE(24, 6);
  return buildExtraBlock(0x000a, payload);
}

function buildUnicodePathExtra(headerNameBytes, unicodePath, { crcOverride = null, version = 1 } = {}) {
  const pathBytes = Buffer.from(unicodePath, 'utf8');
  const payload = Buffer.alloc(5 + pathBytes.length);
  payload[0] = version;
  payload.writeUInt32LE((crcOverride ?? crc32(headerNameBytes)) >>> 0, 1);
  pathBytes.copy(payload, 5);
  return buildExtraBlock(0x7075, payload);
}

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const item of entries) {
    const name = Buffer.from(item.name, 'utf8');
    const raw = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data ?? '', 'utf8');
    const method = item.method ?? 0;
    const payload = method === 8 ? deflateRawSync(raw) : raw;
    const checksum = item.crc ?? crc32(raw);
    const uncompressedSize = item.spoofUncompressed ?? raw.length;
    const compressedSize = payload.length;
    const flags = item.flags ?? 0x800;
    const localExtra = item.localExtra ?? Buffer.alloc(0);
    const cdExtra = item.cdExtra ?? Buffer.alloc(0);
    const comment = Buffer.isBuffer(item.comment) ? item.comment : Buffer.from(item.comment ?? '', 'utf8');
    const versionMadeBy = item.versionMadeBy ?? 20;
    const extAttr = item.extAttr ?? 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    locals.push(local, name, localExtra, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(versionMadeBy, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(cdExtra.length, 30);
    central.writeUInt16LE(comment.length, 32);
    central.writeUInt32LE(extAttr >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name, cdExtra, comment);

    offset += local.length + name.length + localExtra.length + payload.length;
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

function makeModZip(info, { method = 0, folder = `${info.name}_${info.version}`, extraEntries = [] } = {}) {
  return buildZip([
    { name: `${folder}/info.json`, data: JSON.stringify(info, null, 2), method },
    { name: `${folder}/data.lua`, data: '-- mod script\n', method },
    ...extraEntries,
  ]);
}

async function seedWorld(view) {
  const world = join(view, 'world');
  await mkdir(join(world, 'saves'), { recursive: true });
  await mkdir(join(world, 'config'), { recursive: true });
  await mkdir(join(world, 'mods'), { recursive: true });
  await writeFile(join(world, 'saves', 'world.zip'), buildZip([{ name: 'world/level.dat', data: 'save-data' }]));
  await writeFile(join(world, 'config', 'server-settings.json'), JSON.stringify({ name: 'Mod Test Server' }));
  await writeFile(join(world, 'mods', 'mod-settings.dat'), Buffer.from('SETTINGS_BINARY_V1'));
  return world;
}

async function lab(t, appOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'factorio-mods-'));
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
    ownershipValid: true,
  };

  const daemon = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const { url, method } = request;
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
        Id: managerId,
        Config: { Hostname: selfId },
        Mounts: docker.ownershipValid ? [managerMount] : [],
      }));
    }
    if (url === `/containers/${id}/json`) {
      return response.end(JSON.stringify({
        Id: id,
        Name: '/world',
        Image: docker.imageId,
        Config: {
          Image: 'factoriotools/factorio:2.1.24',
          Labels: docker.version ? { 'factorio.version': docker.version } : {},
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
  const auditFilePath = join(directory, 'audit.jsonl');
  const readMountInfo = async () => `10 1 8:1 / ${view} rw - ext4 /dev/sda1 rw\n`;
  const statfsFn = async (path) => {
    const real = await readStatfs(path);
    return { ...real, bavail: Math.max(Number(real.bavail), 2_000_000), bsize: Math.max(Number(real.bsize), 4096) };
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
    settleMs: 10,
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
      if (Buffer.isBuffer(body)) {
        options.headers['Content-Type'] = options.headers['Content-Type'] ?? 'application/octet-stream';
        options.body = body;
      } else {
        options.headers['Content-Type'] = options.headers['Content-Type'] ?? 'application/json';
        options.body = typeof body === 'string' ? body : JSON.stringify(body);
      }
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

  const adopted = await api(`/api/servers/${id}/adopt`, { method: 'POST' });
  assert.equal(adopted.status, 201);

  return { directory, view, world, docker, api, waitOperation, auditFilePath };
}

test('unit: safe mod ZIP info.json parsing supports stored/deflate and rejects zip bombs, missing info.json, traversal, and DLC spoofing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factorio-mod-zip-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const checkBytes = async (buf) => {
    const p = join(dir, `${Math.random().toString(16).slice(2)}.zip`);
    await writeFile(p, buf);
    const handle = await open(p, 'r');
    try {
      return await readModInfoFromZipHandle(handle, buf.length);
    } finally {
      await handle.close();
    }
  };

  // Valid stored (method 0) & deflate (method 8)
  const storedInfo = {
    name: 'awesome-belts',
    version: '1.2.3',
    title: 'Awesome Belts',
    author: 'Engineer',
    factorio_version: '2.0',
    dependencies: ['base >= 2.0', '? space-age'],
  };
  const storedParsed = await checkBytes(makeModZip(storedInfo, { method: 0 }));
  assert.equal(storedParsed.name, 'awesome-belts');
  assert.equal(storedParsed.version, '1.2.3');
  assert.equal(storedParsed.factorio_version, '2.0');
  assert.deepEqual(storedParsed.dependencies, ['base >= 2.0', '? space-age']);

  const deflatedParsed = await checkBytes(makeModZip(storedInfo, { method: 8 }));
  assert.equal(deflatedParsed.name, 'awesome-belts');
  assert.equal(deflatedParsed.title, 'Awesome Belts');

  // Missing info.json (or root info.json without <modFolder>/)
  await assert.rejects(
    checkBytes(buildZip([{ name: 'info.json', data: JSON.stringify(storedInfo) }])),
    /exactly one <modFolder>\/info\.json/,
  );

  // Zip bomb: compressed stream inflates beyond 512 KiB even when header lies about uncompressed size
  const bombData = Buffer.alloc(600 * 1024, 0x41);
  const bombZip = buildZip([
    { name: 'bomb_1.0.0/info.json', data: bombData, method: 8, spoofUncompressed: 128 },
  ]);
  await assert.rejects(checkBytes(bombZip), /524288-byte inflated size limit/);

  // Path traversal
  await assert.rejects(
    checkBytes(buildZip([{ name: '../evil/info.json', data: JSON.stringify(storedInfo) }])),
    /unsafe entry path/,
  );

  // Bundled DLC spoofing rejected
  for (const dlc of ['base', 'elevated-rails', 'quality', 'recycler', 'space-age']) {
    await assert.rejects(
      checkBytes(makeModZip({ ...storedInfo, name: dlc })),
      /reserved for bundled Factorio DLC/,
    );
  }

  // Unsafe mod names and versions rejected; non-standard safe config fields warn instead of rejecting
  for (const badName of ['.hidden', 'hidden.', '../evil', 'foo/bar', 'foo:bar', '   ', '']) {
    await assert.rejects(
      checkBytes(makeModZip({ ...storedInfo, name: badName }, { folder: 'safe-mod' })),
      /invalid or unsafe "name"/,
    );
  }
  for (const badVersion of ['', '1_0', '../1.0', '1.0.', 'v1 0']) {
    await assert.rejects(
      checkBytes(makeModZip({ ...storedInfo, version: badVersion }, { folder: 'safe-mod' })),
      /invalid or unsafe "version"/,
    );
  }

  // Non-standard configs (spaces in name, short version, empty title, string dependencies, irregular factorio_version, mismatched folder)
  const spaceMod = await checkBytes(buildZip([
    {
      name: 'custom-folder/info.json',
      data: JSON.stringify({
        name: 'Some Mod',
        version: '2.0',
        title: '   ',
        author: 42,
        factorio_version: '2.0.15',
        dependencies: 'Some Other Mod >= 1.0',
      }),
    },
  ]));
  assert.equal(spaceMod.name, 'Some Mod');
  assert.equal(spaceMod.version, '2.0');
  assert.equal(spaceMod.title, 'Some Mod');
  assert.equal(spaceMod.author, '');
  assert.equal(spaceMod.factorio_version, '2.0.15');
  assert.deepEqual(spaceMod.dependencies, ['Some Other Mod >= 1.0']);
  assert.ok(spaceMod.warnings.some((w) => w.includes('non-standard characters')));
  assert.ok(spaceMod.warnings.some((w) => w.includes('X.Y.Z')));
  assert.ok(spaceMod.warnings.some((w) => w.includes('"title"')));
  assert.ok(spaceMod.warnings.some((w) => w.includes('"author"')));
  assert.ok(spaceMod.warnings.some((w) => w.includes('"factorio_version"')));
  assert.ok(spaceMod.warnings.some((w) => w.includes('"dependencies"')));
  assert.ok(spaceMod.warnings.some((w) => w.includes('root folder')));
});

test('unit: mod ZIP validation accepts real-world extra fields (NTFS 0x000a, Unix, Unicode) and rejects malicious/encrypted/malformed extra fields', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factorio-mod-extra-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const checkBytes = async (buf) => {
    const p = join(dir, `${Math.random().toString(16).slice(2)}.zip`);
    await writeFile(p, buf);
    const handle = await open(p, 'r');
    try {
      return await readModInfoFromZipHandle(handle, buf.length);
    } finally {
      await handle.close();
    }
  };

  const info = {
    name: 'ExtraZoom',
    version: '3.1.0',
    factorio_version: '2.1',
    title: 'Extra Zoom',
    author: 'RockPaperKatana',
    dependencies: ['base >= 2.1.9'],
  };
  const infoJson = JSON.stringify(info, null, 2);

  // 1. Windows / 7-Zip style archive: NTFS 0x000a in central directory, empty local extra, DOS attributes, deflate max flag 0x2, <name>/ folder
  const ntfsExtra = buildNtfsExtra();
  const winZip = buildZip([
    { name: 'ExtraZoom/', data: '', method: 0, flags: 0x0, extAttr: 0x10, versionMadeBy: 0x14, cdExtra: ntfsExtra },
    { name: 'ExtraZoom/info.json', data: infoJson, method: 8, flags: 0x2, extAttr: 0x20, versionMadeBy: 0x14, cdExtra: ntfsExtra },
    { name: 'ExtraZoom/control.lua', data: '-- zoom\n', method: 0, flags: 0x0, extAttr: 0x20, versionMadeBy: 0x14, cdExtra: ntfsExtra },
  ]);
  const winParsed = await checkBytes(winZip);
  assert.equal(winParsed.name, 'ExtraZoom');
  assert.equal(winParsed.version, '3.1.0');
  assert.equal(winParsed.folder, 'ExtraZoom');

  // 2. Unix / Info-ZIP / legacy Unix + Unicode Path (0x7075) + Unicode Comment (0x6375)
  const utLocal = buildExtraBlock(0x5455, Buffer.from([0x03, 1, 2, 3, 4, 5, 6, 7, 8]));
  const utCentral = buildExtraBlock(0x5455, Buffer.from([0x03, 1, 2, 3, 4]));
  const ux3Local = buildExtraBlock(0x7875, Buffer.from([1, 4, 0xe8, 3, 0, 0, 4, 0xe8, 3, 0, 0]));
  const ux3Central = buildExtraBlock(0x7875, Buffer.alloc(0));
  const ux1Local = buildExtraBlock(0x5855, Buffer.alloc(12));
  const ux1Central = buildExtraBlock(0x5855, Buffer.alloc(8));
  const ux2Local = buildExtraBlock(0x7855, Buffer.alloc(4));
  const ux2Central = buildExtraBlock(0x7855, Buffer.alloc(0));
  const pkUnix = buildExtraBlock(0x000d, Buffer.alloc(12));
  const asciiFallbackName = Buffer.from('ExtraZoom/locale/caf_.cfg');
  const unicodePathExtra = buildUnicodePathExtra(asciiFallbackName, 'ExtraZoom/locale/café.cfg');
  const commentText = Buffer.from('ascii-comment');
  const unicodeCommentPayload = Buffer.alloc(5 + Buffer.byteLength('utf8-comment-✓'));
  unicodeCommentPayload[0] = 1;
  unicodeCommentPayload.writeUInt32LE(crc32(commentText), 1);
  Buffer.from('utf8-comment-✓', 'utf8').copy(unicodeCommentPayload, 5);
  const unicodeCommentExtra = buildExtraBlock(0x6375, unicodeCommentPayload);

  const multiToolZip = buildZip([
    {
      name: 'ExtraZoom/info.json',
      data: infoJson,
      method: 8,
      flags: 0x800,
      extAttr: (0o100644 << 16) >>> 0,
      localExtra: Buffer.concat([utLocal, ux3Local]),
      cdExtra: Buffer.concat([utCentral, ux3Central, unicodeCommentExtra]),
      comment: commentText,
    },
    {
      name: 'ExtraZoom/old-unix.lua',
      data: '-- ok',
      flags: 0x0,
      localExtra: Buffer.concat([ux1Local, ux2Local, pkUnix]),
      cdExtra: Buffer.concat([ux1Central, ux2Central, pkUnix]),
    },
    {
      name: 'ExtraZoom/locale/caf_.cfg',
      data: 'key=val',
      flags: 0x0,
      cdExtra: unicodePathExtra,
    },
  ]);
  const multiParsed = await checkBytes(multiToolZip);
  assert.equal(multiParsed.name, 'ExtraZoom');

  // 3. Negative tests: truncated extra field header / payload / NTFS sub-block
  await assert.rejects(
    checkBytes(buildZip([{ name: 'ExtraZoom/info.json', data: infoJson, cdExtra: Buffer.from([0x0a, 0x00]) }])),
    /extra field is truncated/,
  );
  await assert.rejects(
    checkBytes(buildZip([{ name: 'ExtraZoom/info.json', data: infoJson, cdExtra: Buffer.from([0x0a, 0x00, 0x20, 0x00, 0x00, 0x00]) }])),
    /extra field is truncated/,
  );
  const badNtfs = buildExtraBlock(0x000a, Buffer.from([0, 0, 0, 0, 1, 0, 24, 0, 0, 0]));
  await assert.rejects(
    checkBytes(buildZip([{ name: 'ExtraZoom/info.json', data: infoJson, cdExtra: badNtfs }])),
    /NTFS extra field is truncated/,
  );

  // 4. Negative tests: duplicate extra field IDs
  await assert.rejects(
    checkBytes(buildZip([{ name: 'ExtraZoom/info.json', data: infoJson, cdExtra: Buffer.concat([utCentral, utCentral]) }])),
    /duplicate extra fields/,
  );

  // 5. Negative tests: encrypted extra fields (0x9901 WinZip AES, 0x0017 Strong Encryption)
  await assert.rejects(
    checkBytes(buildZip([{ name: 'ExtraZoom/info.json', data: infoJson, cdExtra: buildExtraBlock(0x9901, Buffer.alloc(7)) }])),
    /encrypted extra field/,
  );
  await assert.rejects(
    checkBytes(buildZip([{ name: 'ExtraZoom/info.json', data: infoJson, cdExtra: buildExtraBlock(0x0017, Buffer.alloc(8)) }])),
    /encrypted extra field/,
  );

  // 6. Negative tests: ZIP64 (0x0001), ASi Unix symlink field (0x756e), PKWARE Unix with VarData (>12 bytes)
  await assert.rejects(
    checkBytes(buildZip([{ name: 'ExtraZoom/info.json', data: infoJson, cdExtra: buildExtraBlock(0x0001, Buffer.alloc(16)) }])),
    /unsupported extra field/,
  );
  await assert.rejects(
    checkBytes(buildZip([{ name: 'ExtraZoom/info.json', data: infoJson, cdExtra: buildExtraBlock(0x756e, Buffer.alloc(16)) }])),
    /unsupported extra field/,
  );
  await assert.rejects(
    checkBytes(buildZip([{ name: 'ExtraZoom/info.json', data: infoJson, cdExtra: buildExtraBlock(0x000d, Buffer.alloc(18)) }])),
    /unsupported extra field/,
  );

  // 7. Negative tests: malicious 0x7075 Unicode Path (path traversal, CRC mismatch, ASCII spoofing, CD/LFH mismatch, duplicate)
  const safeName = Buffer.from('ExtraZoom/data.lua');
  await assert.rejects(
    checkBytes(buildZip([
      { name: 'ExtraZoom/info.json', data: infoJson },
      { name: 'ExtraZoom/data.lua', data: '-- x', flags: 0x0, cdExtra: buildUnicodePathExtra(safeName, '../evil.lua') },
    ])),
    /unsafe entry path/,
  );
  await assert.rejects(
    checkBytes(buildZip([
      { name: 'ExtraZoom/info.json', data: infoJson },
      { name: 'ExtraZoom/data.lua', data: '-- x', flags: 0x0, cdExtra: buildUnicodePathExtra(safeName, 'ExtraZoom/data.lua', { crcOverride: 0xdeadbeef }) },
    ])),
    /CRC does not match/,
  );
  await assert.rejects(
    checkBytes(buildZip([
      { name: 'ExtraZoom/info.json', data: infoJson },
      { name: 'ExtraZoom/data.lua', data: '-- x', flags: 0x0, cdExtra: buildUnicodePathExtra(safeName, 'ExtraZoom/other.lua') },
    ])),
    /cannot rename an ASCII entry/,
  );
  await assert.rejects(
    checkBytes(buildZip([
      { name: 'ExtraZoom/info.json', data: infoJson },
      {
        name: 'ExtraZoom/locale/caf_.cfg',
        data: 'a',
        flags: 0x0,
        cdExtra: buildUnicodePathExtra(asciiFallbackName, 'ExtraZoom/locale/café.cfg'),
        localExtra: buildUnicodePathExtra(asciiFallbackName, 'ExtraZoom/locale/cafè.cfg'),
      },
    ])),
    /Unicode path does not match/,
  );
  await assert.rejects(
    checkBytes(buildZip([
      { name: 'ExtraZoom/info.json', data: infoJson },
      { name: 'ExtraZoom/locale/café.cfg', data: 'a', flags: 0x800 },
      { name: 'ExtraZoom/locale/caf_.cfg', data: 'b', flags: 0x0, cdExtra: unicodePathExtra },
    ])),
    /duplicate entry paths/,
  );

  // 8. Symlink Unix mode still rejected even when valid NTFS extra field is present
  await assert.rejects(
    checkBytes(buildZip([
      { name: 'ExtraZoom/info.json', data: infoJson, cdExtra: ntfsExtra },
      { name: 'ExtraZoom/link', data: '/etc/passwd', extAttr: (0o120777 << 16) >>> 0, cdExtra: ntfsExtra },
    ])),
    /symlink or special/,
  );
});

test('API: shared mod library upload, deduplication, conflict rejection, sorted listing, deletion, and audit log', async (t) => {
  const { view, api, auditFilePath } = await lab(t);

  const initial = await api('/api/mods');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data.mods, []);

  const modA1 = makeModZip({
    name: 'alpha-logistics',
    version: '1.2.0',
    title: 'Alpha Logistics',
    author: 'Alice',
    factorio_version: '2.1',
    dependencies: ['base >= 2.0'],
  }, { method: 8 });
  const modA10 = makeModZip({
    name: 'alpha-logistics',
    version: '1.10.0',
    title: 'Alpha Logistics',
    author: 'Alice',
    factorio_version: '2.1',
    dependencies: ['base >= 2.0'],
  }, { method: 8 });
  const modB = makeModZip({
    name: 'beta-turrets',
    version: '0.5.1',
    title: 'Beta Turrets',
    author: 'Bob',
    factorio_version: '2.0',
  }, { method: 0 });

  const up1 = await api('/api/mods', { method: 'POST', body: modA1 });
  assert.equal(up1.status, 201);
  assert.equal(up1.data.deduplicated, false);
  assert.equal(up1.data.mod.filename, 'alpha-logistics_1.2.0.zip');

  // Verify permissions (0700 dir, 0600 files)
  const libDir = join(view, '.manager', 'mods-library');
  assert.equal((await stat(libDir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(libDir, 'alpha-logistics_1.2.0.zip'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(libDir, 'alpha-logistics_1.2.0.meta.json'))).mode & 0o777, 0o600);

  // Deduplication on identical SHA-256
  const upDup = await api('/api/mods', { method: 'POST', body: modA1 });
  assert.equal(upDup.status, 200);
  assert.equal(upDup.data.deduplicated, true);
  assert.equal(upDup.data.mod.sha256, up1.data.mod.sha256);

  // Conflict (409) when same (name, version) has different bytes
  const modA1Modified = makeModZip({
    name: 'alpha-logistics',
    version: '1.2.0',
    title: 'Alpha Logistics Tampered',
    author: 'Eve',
    factorio_version: '2.1',
  }, { method: 8 });
  const upConflict = await api('/api/mods', { method: 'POST', body: modA1Modified });
  assert.equal(upConflict.status, 409);

  // Upload 1.10.0 and beta-turrets
  assert.equal((await api('/api/mods', { method: 'POST', body: modA10 })).status, 201);
  assert.equal((await api('/api/mods', { method: 'POST', body: modB })).status, 201);

  // Listing sorted by name asc, version desc (1.10.0 before 1.2.0)
  const listed = await api('/api/mods');
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.data.mods.map((m) => `${m.name}@${m.version}`),
    ['alpha-logistics@1.10.0', 'alpha-logistics@1.2.0', 'beta-turrets@0.5.1'],
  );

  // Delete and verify 404 on repeat
  const del = await api('/api/mods/alpha-logistics/1.2.0', { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(del.data.deleted.filename, 'alpha-logistics_1.2.0.zip');
  assert.equal((await api('/api/mods/alpha-logistics/1.2.0', { method: 'DELETE' })).status, 404);

  const auditLines = (await readFile(auditFilePath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(auditLines.some((e) => e.event === 'mods.upload' && e.status === 201));
  assert.ok(auditLines.some((e) => e.event === 'mods.delete' && e.status === 200));
});

test('API: per-server mod inspection, preview, deployment with safety backup, mod-settings.dat preservation, and explicit rollback', async (t) => {
  const { world, api, waitOperation } = await lab(t);

  // Seed initial live mods: old-mod_1.0.0.zip (enabled), remove-me_0.9.0.zip (enabled), and mod-list.json with DLC toggles
  const oldModZip = makeModZip({
    name: 'old-mod',
    version: '1.0.0',
    title: 'Old Mod',
    author: 'Dev',
    factorio_version: '2.0',
    dependencies: ['base >= 2.0'],
  });
  const removeMeZip = makeModZip({
    name: 'remove-me',
    version: '0.9.0',
    title: 'Remove Me',
    author: 'Dev',
    factorio_version: '1.1',
    dependencies: ['missing-dep >= 1.0'],
  });
  await writeFile(join(world, 'mods', 'old-mod_1.0.0.zip'), oldModZip);
  await writeFile(join(world, 'mods', 'remove-me_0.9.0.zip'), removeMeZip);
  await writeFile(join(world, 'mods', 'mod-list.json'), JSON.stringify({
    mods: [
      { name: 'base', enabled: true },
      { name: 'elevated-rails', enabled: false },
      { name: 'quality', enabled: true },
      { name: 'space-age', enabled: false },
      { name: 'old-mod', enabled: true },
      { name: 'remove-me', enabled: true },
    ],
  }, null, 2));

  // Upload new versions to library
  const oldModV2Zip = makeModZip({
    name: 'old-mod',
    version: '2.0.0',
    title: 'Old Mod',
    author: 'Dev',
    factorio_version: '2.1',
    dependencies: ['base >= 2.0'],
  }, { method: 8 });
  const newModZip = makeModZip({
    name: 'new-helper',
    version: '1.0.0',
    title: 'New Helper',
    author: 'Dev',
    factorio_version: '2.0',
    dependencies: ['base >= 2.0'],
  }, { method: 8 });
  assert.equal((await api('/api/mods', { method: 'POST', body: oldModV2Zip })).status, 201);
  assert.equal((await api('/api/mods', { method: 'POST', body: newModZip })).status, 201);

  // Inspect live mods
  const inspected = await api(`/api/servers/${id}/mods`);
  assert.equal(inspected.status, 200);
  assert.equal(inspected.data.modSettingsPresent, true);
  assert.equal(inspected.data.bundledMods.find((d) => d.name === 'quality').enabled, true);
  assert.equal(inspected.data.bundledMods.find((d) => d.name === 'space-age').enabled, false);
  assert.equal(inspected.data.customMods.length, 2);
  // Check compatibility & dependency warnings surfaced
  assert.ok(inspected.data.compatibilityWarnings.some((w) => w.modName === 'old-mod' && w.status === 'warning'));
  assert.ok(inspected.data.compatibilityWarnings.some((w) => w.modName === 'remove-me' && w.status === 'incompatible'));
  assert.ok(inspected.data.dependencyWarnings.some((w) => w.modName === 'remove-me' && w.type === 'missing'));

  // Preview mod changes: upgrade old-mod to 2.0.0, install new-helper 1.0.0, remove remove-me_0.9.0.zip, enable space-age, disable old-mod
  const plan = {
    enable: ['space-age'],
    disable: ['old-mod'],
    install: [
      { name: 'old-mod', version: '2.0.0' },
      { name: 'new-helper', version: '1.0.0' },
    ],
    remove: ['remove-me_0.9.0.zip'],
  };
  const preview = await api(`/api/servers/${id}/mods/preview`, { method: 'POST', body: plan });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.modSettingsPreserved, true);
  assert.deepEqual(preview.data.filesToAdd.map((f) => f.filename).sort(), ['new-helper_1.0.0.zip', 'old-mod_2.0.0.zip']);
  assert.deepEqual(preview.data.filesToRemove, ['old-mod_1.0.0.zip', 'remove-me_0.9.0.zip']);
  assert.ok(preview.data.warnings.some((w) => w.includes('2.0')));

  // Missing confirm: true rejected with 400
  const unconfirmed = await api(`/api/servers/${id}/operations/apply-mods`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, ...plan },
  });
  assert.equal(unconfirmed.status, 400);

  // Apply changes
  const applyRes = await api(`/api/servers/${id}/operations/apply-mods`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, confirm: true, ...plan },
  });
  assert.equal(applyRes.status, 202);
  const op = await waitOperation();
  assert.equal(op.status, 'succeeded');
  assert.equal(op.action, 'apply-mods');
  assert.ok(op.preChangeBackupId);
  assert.ok(op.rollbackRestoreIds.includes(op.id));

  // Verify live files on disk, SHA-256 match, and mod-settings.dat preserved
  const afterInspect = await api(`/api/servers/${id}/mods`);
  assert.equal(afterInspect.status, 200);
  assert.deepEqual(afterInspect.data.customMods.map((m) => m.filename).sort(), ['new-helper_1.0.0.zip', 'old-mod_2.0.0.zip']);
  assert.equal(afterInspect.data.bundledMods.find((d) => d.name === 'base').enabled, true);
  assert.equal(afterInspect.data.bundledMods.find((d) => d.name === 'space-age').enabled, true);
  assert.equal(afterInspect.data.customMods.find((m) => m.name === 'old-mod').enabled, false);
  assert.equal(afterInspect.data.customMods.find((m) => m.name === 'new-helper').enabled, true);

  const expectedHelperSha = createHash('sha256').update(newModZip).digest('hex');
  assert.equal(afterInspect.data.customMods.find((m) => m.name === 'new-helper').sha256, expectedHelperSha);
  assert.equal((await readFile(join(world, 'mods', 'mod-settings.dat'))).toString('utf8'), 'SETTINGS_BINARY_V1');

  // Verify pre-change backup is protected
  const backupsList = await api(`/api/servers/${id}/backups`);
  assert.equal(backupsList.status, 200);
  const preBackup = backupsList.data.backups.find((b) => b.id === op.preChangeBackupId);
  assert.equal(preBackup.protected, true);

  // Explicit rollback restores previous mods/
  const rbPreview = await api(`/api/servers/${id}/operations/${op.id}/rollback-preview`);
  assert.equal(rbPreview.status, 200);
  assert.deepEqual(rbPreview.data.currentState.map((s) => s.name), ['mods']);

  const rbExec = await api(`/api/servers/${id}/operations/rollback`, {
    method: 'POST',
    body: {
      token: rbPreview.data.token,
      previewToken: rbPreview.data.fingerprint,
      restoreOperationId: op.id,
      confirm: true,
    },
  });
  assert.equal(rbExec.status, 202);
  const rbOp = await waitOperation();
  assert.equal(rbOp.status, 'succeeded');

  const afterRollback = await api(`/api/servers/${id}/mods`);
  assert.equal(afterRollback.status, 200);
  assert.deepEqual(afterRollback.data.customMods.map((m) => m.filename).sort(), ['old-mod_1.0.0.zip', 'remove-me_0.9.0.zip']);
  assert.equal(afterRollback.data.bundledMods.find((d) => d.name === 'space-age').enabled, false);
  assert.equal((await readFile(join(world, 'mods', 'mod-settings.dat'))).toString('utf8'), 'SETTINGS_BINARY_V1');
});

test('API: refuses mod deployment when running, when ownership is unverified, or when preview is stale', async (t) => {
  const { world, docker, api } = await lab(t);

  const helperZip = makeModZip({
    name: 'helper-mod',
    version: '1.0.0',
    title: 'Helper Mod',
    author: 'Tester',
    factorio_version: '2.1',
  });
  assert.equal((await api('/api/mods', { method: 'POST', body: helperZip })).status, 201);
  await writeFile(join(world, 'mods', 'mod-list.json'), JSON.stringify({ mods: [{ name: 'base', enabled: true }] }));

  // 1. Stale preview check (modify mods/ between preview and apply)
  const plan = { install: [{ name: 'helper-mod', version: '1.0.0' }] };
  const preview = await api(`/api/servers/${id}/mods/preview`, { method: 'POST', body: plan });
  assert.equal(preview.status, 200);

  await writeFile(join(world, 'mods', 'extra.zip'), helperZip);
  const staleApply = await api(`/api/servers/${id}/operations/apply-mods`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, confirm: true, ...plan },
  });
  assert.equal(staleApply.status, 409);
  await rm(join(world, 'mods', 'extra.zip'));

  // 2. Running server refused for preview and apply (while GET /mods still works)
  docker.status = 'running';
  const whileRunningGet = await api(`/api/servers/${id}/mods`);
  assert.equal(whileRunningGet.status, 200);

  const whileRunningPreview = await api(`/api/servers/${id}/mods/preview`, { method: 'POST', body: plan });
  assert.equal(whileRunningPreview.status, 409);

  const whileRunningApply = await api(`/api/servers/${id}/operations/apply-mods`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, confirm: true, ...plan },
  });
  assert.equal(whileRunningApply.status, 409);

  // 3. Unverified ownership refused
  docker.status = 'exited';
  docker.ownershipValid = false;
  assert.equal((await api(`/api/servers/${id}/mods`)).status, 409);
  assert.equal((await api(`/api/servers/${id}/mods/preview`, { method: 'POST', body: plan })).status, 409);
});

test('API: allows upload, deployment, inspection, rollback, and deletion of mods with spaces/non-standard config while surfacing warnings', async (t) => {
  const { world, api, waitOperation } = await lab(t);
  await writeFile(join(world, 'mods', 'mod-list.json'), JSON.stringify({ mods: [{ name: 'base', enabled: true }] }));

  // Dependency parser handles mod names with spaces
  const dep = parseDependencySpec('? Some Mod >= 1.0.0');
  assert.equal(dep?.kind, 'optional');
  assert.equal(dep?.name, 'Some Mod');
  assert.equal(dep?.operator, '>=');
  assert.equal(dep?.version, '1.0.0');

  const someModZip = makeModZip({
    name: 'Some Mod',
    version: '1.0.0',
    title: 'Some Mod',
    author: 'Tester',
    factorio_version: '2.1',
    dependencies: ['base >= 2.0'],
  });

  // Upload returns 201 with non-blocking config warnings
  const up = await api('/api/mods', { method: 'POST', body: someModZip });
  assert.equal(up.status, 201);
  assert.equal(up.data.deduplicated, false);
  assert.equal(up.data.mod.name, 'Some Mod');
  assert.equal(up.data.mod.filename, 'Some Mod_1.0.0.zip');
  assert.ok(Array.isArray(up.data.warnings) && up.data.warnings.length > 0);
  assert.ok(up.data.warnings.some((w) => w.includes('non-standard characters')));

  // Duplicate upload returns 200 and preserves warnings
  const upDup = await api('/api/mods', { method: 'POST', body: someModZip });
  assert.equal(upDup.status, 200);
  assert.equal(upDup.data.deduplicated, true);
  assert.ok(upDup.data.warnings.some((w) => w.includes('non-standard characters')));

  // Library listing includes warnings
  const listed = await api('/api/mods');
  assert.equal(listed.status, 200);
  const libEntry = listed.data.mods.find((m) => m.name === 'Some Mod');
  assert.ok(libEntry);
  assert.ok(libEntry.warnings.some((w) => w.includes('non-standard characters')));

  // Preview and deploy to server
  const plan = { install: [{ name: 'Some Mod', version: '1.0.0' }] };
  const preview = await api(`/api/servers/${id}/mods/preview`, { method: 'POST', body: plan });
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.data.filesToAdd.map((f) => f.filename), ['Some Mod_1.0.0.zip']);
  assert.ok(preview.data.warnings.some((w) => w.includes('Some Mod') && w.includes('non-standard characters')));

  const applyRes = await api(`/api/servers/${id}/operations/apply-mods`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, confirm: true, ...plan },
  });
  assert.equal(applyRes.status, 202);
  const applyOp = await waitOperation();
  assert.equal(applyOp.status, 'succeeded');

  // Inspect live server mods surfaces configWarnings and top-level warnings
  const inspected = await api(`/api/servers/${id}/mods`);
  assert.equal(inspected.status, 200);
  const installedMod = inspected.data.customMods.find((m) => m.name === 'Some Mod');
  assert.ok(installedMod);
  assert.equal(installedMod.filename, 'Some Mod_1.0.0.zip');
  assert.equal(installedMod.enabled, true);
  assert.ok(installedMod.configWarnings.some((w) => w.includes('non-standard characters')));
  assert.ok(inspected.data.warnings.some((w) => w.includes('Some Mod')));

  // Toggle disabled and remove works cleanly with filename containing spaces
  const removePlan = { remove: ['Some Mod_1.0.0.zip'] };
  const removePreview = await api(`/api/servers/${id}/mods/preview`, { method: 'POST', body: removePlan });
  assert.equal(removePreview.status, 200);
  assert.deepEqual(removePreview.data.filesToRemove, ['Some Mod_1.0.0.zip']);

  // Rollback previous apply restores clean mods directory
  const rbPreview = await api(`/api/servers/${id}/operations/${applyOp.id}/rollback-preview`);
  assert.equal(rbPreview.status, 200);
  const rbExec = await api(`/api/servers/${id}/operations/rollback`, {
    method: 'POST',
    body: {
      token: rbPreview.data.token,
      previewToken: rbPreview.data.fingerprint,
      restoreOperationId: applyOp.id,
      confirm: true,
    },
  });
  assert.equal(rbExec.status, 202);
  const rbOp = await waitOperation();
  assert.equal(rbOp.status, 'succeeded');

  // Delete from mod library (URL-encoded space in name)
  const del = await api(`/api/mods/${encodeURIComponent('Some Mod')}/1.0.0`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(del.data.deleted.filename, 'Some Mod_1.0.0.zip');
});

test('API: allows applying mods and rolling back on a fresh unstarted server with empty saves and mods', async (t) => {
  const { world, docker, api, waitOperation } = await lab(t);
  await rm(join(world, 'saves', 'world.zip'));
  docker.status = 'created';
  docker.exitCode = null;

  const helperZip = makeModZip({
    name: 'starter-mod',
    version: '1.0.0',
    title: 'Starter Mod',
    author: 'Tester',
    factorio_version: '2.1',
  });
  assert.equal((await api('/api/mods', { method: 'POST', body: helperZip })).status, 201);

  const plan = { install: [{ name: 'starter-mod', version: '1.0.0' }] };
  const preview = await api(`/api/servers/${id}/mods/preview`, { method: 'POST', body: plan });
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.data.filesToAdd.map((f) => f.filename), ['starter-mod_1.0.0.zip']);

  const applyRes = await api(`/api/servers/${id}/operations/apply-mods`, {
    method: 'POST',
    body: { token: preview.data.token, previewToken: preview.data.fingerprint, confirm: true, ...plan },
  });
  assert.equal(applyRes.status, 202);
  const applyOp = await waitOperation();
  assert.equal(applyOp.status, 'succeeded', applyOp.message);
  assert.ok(applyOp.warnings.some((w) => /No save archive existed in saves\//.test(w)));
  assert.equal(applyOp.warnings.some((w) => /code null/.test(w)), false);

  await assert.doesNotReject(stat(join(world, 'mods', 'starter-mod_1.0.0.zip')));
  const modList = JSON.parse(await readFile(join(world, 'mods', 'mod-list.json'), 'utf8'));
  assert.ok(modList.mods.some((m) => m.name === 'starter-mod' && m.enabled === true));

  const backups = await api(`/api/servers/${id}/backups`);
  assert.equal(backups.status, 200);
  const preChange = backups.data.backups.find((b) => b.id === applyOp.preChangeBackupId);
  assert.ok(preChange);
  assert.equal(preChange.protected, true);
  assert.deepEqual(preChange.saves, []);

  // Rollback restores empty mods state cleanly.
  const rbPreview = await api(`/api/servers/${id}/operations/${applyOp.id}/rollback-preview`);
  assert.equal(rbPreview.status, 200);
  const rbExec = await api(`/api/servers/${id}/operations/rollback`, {
    method: 'POST',
    body: {
      token: rbPreview.data.token,
      previewToken: rbPreview.data.fingerprint,
      restoreOperationId: applyOp.id,
      confirm: true,
    },
  });
  assert.equal(rbExec.status, 202);
  const rbOp = await waitOperation();
  assert.equal(rbOp.status, 'succeeded', rbOp.message);
  await assert.rejects(stat(join(world, 'mods', 'starter-mod_1.0.0.zip')));
  await assert.rejects(stat(join(world, 'mods', 'mod-list.json')));
});
