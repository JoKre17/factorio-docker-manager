import { constants } from 'node:fs';
import { mkdir, open, opendir, rmdir, statfs, unlink } from 'node:fs/promises';
import { posix } from 'node:path';
import {
  createWorldGenContainer,
  readWorldGenLogs,
  removeWorldGenContainer,
  startWorldGenContainer,
  waitWorldGenContainer,
} from './docker.js';
import { descriptorPath, mountId, openSaveMetadataDescriptor } from './saves.js';
import { stageUpload, uploadMaxBytes, UploadError, validUploadName } from './uploads.js';

const MiB = 1024 * 1024;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const createFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const allowedRequestKeys = new Set(['token', 'name', 'preset', 'seed', 'mapGenSettings', 'mapSettings']);
const maxSettingsBytes = 256 * 1024;
const maxModEntries = 2000;
const validModFileName = (name) => typeof name === 'string' && name.length > 0 && Buffer.byteLength(name) <= 200
  && name !== '.' && name !== '..' && !/[\u0000-\u001f\u007f\uFFFD/\\]/.test(name);

export const worldGenLimits = {
  timeoutSeconds: 120,
  memoryBytes: 2 * 1024 * MiB,
  nanoCpus: 2_000_000_000,
  pidsLimit: 256,
  maxModBytes: 1024 * MiB,
  reserveBytes: 256 * MiB,
};

export class WorldGenError extends Error {
  constructor(message, outcome = 'failed', statusCode = 409) {
    super(message);
    this.name = 'WorldGenError';
    this.outcome = outcome;
    this.statusCode = statusCode;
  }
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateWorldGenRequest(body) {
  if (!isPlainObject(body)) {
    throw new WorldGenError('World generation requires a JSON object body.', 'failed', 400);
  }
  for (const key of Object.keys(body)) {
    if (!allowedRequestKeys.has(key)) {
      throw new WorldGenError(`Unsupported world-generation field "${key}".`, 'failed', 400);
    }
  }
  if (!validUploadName(body.name)) {
    throw new WorldGenError('World name must be a simple ASCII filename ending in .zip.', 'failed', 400);
  }
  let preset = null;
  if (body.preset !== undefined && body.preset !== null && body.preset !== '') {
    if (typeof body.preset !== 'string' || Buffer.byteLength(body.preset) > 64
      || !/^[A-Za-z0-9][A-Za-z0-9._ -]*$/.test(body.preset)) {
      throw new WorldGenError('Preset must be a simple ASCII identifier up to 64 bytes.', 'failed', 400);
    }
    preset = body.preset;
  }
  let seed = null;
  if (body.seed !== undefined && body.seed !== null && body.seed !== '') {
    if (!Number.isInteger(body.seed) || body.seed < 0 || body.seed > 4294967295) {
      throw new WorldGenError('Seed must be an integer between 0 and 4294967295.', 'failed', 400);
    }
    seed = body.seed;
  }
  let mapGenSettingsJson = null;
  if (body.mapGenSettings !== undefined && body.mapGenSettings !== null) {
    if (!isPlainObject(body.mapGenSettings)) {
      throw new WorldGenError('mapGenSettings must be a JSON object.', 'failed', 400);
    }
    mapGenSettingsJson = JSON.stringify(body.mapGenSettings, null, 2);
    if (Buffer.byteLength(mapGenSettingsJson, 'utf8') > maxSettingsBytes) {
      throw new WorldGenError(`mapGenSettings exceeds the ${maxSettingsBytes}-byte limit.`, 'failed', 400);
    }
  }
  let mapSettingsJson = null;
  if (body.mapSettings !== undefined && body.mapSettings !== null) {
    if (!isPlainObject(body.mapSettings)) {
      throw new WorldGenError('mapSettings must be a JSON object.', 'failed', 400);
    }
    mapSettingsJson = JSON.stringify(body.mapSettings, null, 2);
    if (Buffer.byteLength(mapSettingsJson, 'utf8') > maxSettingsBytes) {
      throw new WorldGenError(`mapSettings exceeds the ${maxSettingsBytes}-byte limit.`, 'failed', 400);
    }
  }
  return { name: body.name, preset, seed, mapGenSettingsJson, mapSettingsJson };
}

async function openDir(parent, name, { create = false, mount = null, optional = false, privateDir = false } = {}) {
  const path = parent === null ? name : descriptorPath(parent, name);
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  let handle;
  try {
    handle = await open(path, directoryFlags);
    const info = await handle.stat();
    if (!info.isDirectory()) throw new WorldGenError('A required directory is not a directory.');
    if (privateDir && (info.uid !== process.geteuid() || (info.mode & 0o077))) {
      throw new WorldGenError('A private world-generation directory is not owned by the manager UID with mode 0700 or stricter.');
    }
    if (mount !== null && await mountId(handle) !== mount) {
      throw new WorldGenError('A directory is on a different mount than the dedicated data view.');
    }
    return handle;
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error instanceof WorldGenError) throw error;
    if (error.code === 'ENOENT' && optional) return null;
    if (error.code === 'ELOOP' || error.code === 'ENOTDIR') {
      throw new WorldGenError('A symlink or non-directory was found where a directory is required.');
    }
    throw error;
  }
}

async function removeTree(parent, name, expectedMount) {
  let directory;
  try {
    directory = await openDir(parent, name, { mount: expectedMount, optional: true });
    if (!directory) return;
    const listing = await opendir(descriptorPath(directory));
    const children = [];
    try {
      for await (const entry of listing) children.push(entry.name);
    } finally {
      await listing.close().catch(() => {});
    }
    for (const child of children) {
      let pin;
      let isDir = false;
      try {
        pin = await openSaveMetadataDescriptor(directory, child);
        const info = await pin.stat({ bigint: true });
        if (await mountId(pin) !== expectedMount) {
          throw new WorldGenError('A staging entry is on an unexpected mount during cleanup.');
        }
        isDir = info.isDirectory();
      } finally {
        await pin?.close().catch(() => {});
      }
      if (isDir) await removeTree(directory, child, expectedMount);
      else await unlink(descriptorPath(directory, child));
    }
  } finally {
    await directory?.close().catch(() => {});
  }
  await rmdir(descriptorPath(parent, name));
}

async function copyVerifiedMods(liveModsDir, stagedModsDir, mount, maxModBytes) {
  const listing = await opendir(descriptorPath(liveModsDir));
  const entries = [];
  let totalBytes = 0;
  try {
    for await (const dirent of listing) {
      if (entries.length >= maxModEntries) {
        throw new WorldGenError(`The server mods directory exceeds the ${maxModEntries}-entry limit.`);
      }
      if (!validModFileName(dirent.name)) {
        throw new WorldGenError('The server mods directory contains an unsupported file name.');
      }
      let pin;
      try {
        pin = await openSaveMetadataDescriptor(liveModsDir, dirent.name);
        const info = await pin.stat({ bigint: true });
        if (!info.isFile() || await mountId(pin) !== mount) {
          throw new WorldGenError('The server mods directory contains a symlink, subdirectory, special file or foreign mount; these are unsupported.');
        }
        if (info.size > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new WorldGenError('A mod file is too large to represent safely.');
        }
        const size = Number(info.size);
        totalBytes += size;
        if (totalBytes > maxModBytes) {
          throw new WorldGenError(`Server mods exceed the ${maxModBytes}-byte world-generation staging limit.`);
        }
        entries.push({ name: dirent.name, size, key: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') });
      } finally {
        await pin?.close().catch(() => {});
      }
    }
  } finally {
    await listing.close().catch(() => {});
  }

  for (const entry of entries) {
    let pin;
    let reader;
    let writer;
    try {
      pin = await openSaveMetadataDescriptor(liveModsDir, entry.name);
      const first = await pin.stat({ bigint: true });
      const firstKey = [first.dev, first.ino, first.size, first.mtimeNs, first.ctimeNs].join(':');
      if (!first.isFile() || await mountId(pin) !== mount || firstKey !== entry.key) {
        throw new WorldGenError(`Mod file "${entry.name}" changed while preparing isolated world generation.`);
      }
      reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
      writer = await open(descriptorPath(stagedModsDir, entry.name), createFlags, 0o600);
      const buffer = Buffer.allocUnsafe(MiB);
      let copied = 0;
      for (;;) {
        const { bytesRead } = await reader.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        copied += bytesRead;
        if (copied > entry.size) {
          throw new WorldGenError(`Mod file "${entry.name}" grew while preparing isolated world generation.`);
        }
        for (let written = 0; written < bytesRead;) {
          written += (await writer.write(buffer, written, bytesRead - written)).bytesWritten;
        }
      }
      const after = await reader.stat({ bigint: true });
      const afterKey = [after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs].join(':');
      if (copied !== entry.size || afterKey !== entry.key) {
        throw new WorldGenError(`Mod file "${entry.name}" changed while preparing isolated world generation.`);
      }
      await writer.sync();
    } finally {
      await writer?.close().catch(() => {});
      await reader?.close().catch(() => {});
      await pin?.close().catch(() => {});
    }
  }
  await stagedModsDir.sync();
  return { count: entries.length, bytes: totalBytes };
}

async function writePrivateFile(directory, name, content) {
  const handle = await open(descriptorPath(directory, name), createFlags, 0o600);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function* readFileChunks(handle, expectedSize) {
  const buffer = Buffer.allocUnsafe(MiB);
  let total = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (!bytesRead) break;
    total += bytesRead;
    if (total > expectedSize) {
      throw new WorldGenError('The generated archive grew during staging verification.');
    }
    yield Buffer.from(buffer.subarray(0, bytesRead));
  }
  if (total !== expectedSize) {
    throw new WorldGenError('The generated archive ended unexpectedly during staging verification.');
  }
}

export async function generateIsolatedWorld({
  socketPath,
  view,
  hostRoot,
  child,
  serverId,
  operationId,
  imageId,
  params,
  limits = worldGenLimits,
  recheck,
  onPhase = () => {},
  statfsFn = statfs,
  hooks = null,
}) {
  if (process.platform !== 'linux') {
    throw new WorldGenError('Isolated world generation requires Linux descriptor checks.');
  }
  if (!/^[a-f0-9]{64}$/.test(serverId) || !/^[a-f0-9-]{36}$/.test(operationId)) {
    throw new WorldGenError('Invalid server or operation identifier.');
  }
  if (typeof hostRoot !== 'string' || !posix.isAbsolute(hostRoot) || posix.normalize(hostRoot) !== hostRoot) {
    throw new WorldGenError('The verified host data root is unavailable.');
  }
  const uid = process.geteuid();
  const gid = process.getegid();
  if (uid === 0) {
    throw new WorldGenError('Isolated world generation requires a non-root manager UID.');
  }

  const handles = [];
  const track = (handle) => { if (handle) handles.push(handle); return handle; };
  let serverGenParent = null;
  let stagingCreated = false;
  let mount = null;
  let containerId = null;
  let containerRemoved = true;

  try {
    const root = track(await openDir(null, view, { privateDir: true }));
    mount = await mountId(root);
    const managerDir = track(await openDir(root, '.manager', { create: true, mount, privateDir: true }));
    await root.sync();
    const worldgenDir = track(await openDir(managerDir, 'worldgen', { create: true, mount, privateDir: true }));
    await managerDir.sync();
    serverGenParent = track(await openDir(worldgenDir, serverId, { create: true, mount, privateDir: true }));
    await worldgenDir.sync();

    const space = await statfsFn(descriptorPath(serverGenParent));
    const free = Number(space.bavail) * Number(space.bsize);
    const needed = uploadMaxBytes + limits.reserveBytes + MiB;
    if (!Number.isFinite(free) || free < needed) {
      throw new WorldGenError('Insufficient free disk space for isolated world generation and reserve.');
    }

    onPhase('staging', 'Preparing isolated world-generation staging directory and copying verified mods.');
    await mkdir(descriptorPath(serverGenParent, operationId), { mode: 0o700 });
    stagingCreated = true;
    const opDir = track(await openDir(serverGenParent, operationId, { mount, privateDir: true }));
    await serverGenParent.sync();
    const factorioDir = track(await openDir(opDir, 'factorio', { create: true, mount, privateDir: true }));
    const stagedSaves = track(await openDir(factorioDir, 'saves', { create: true, mount, privateDir: true }));
    const stagedConfig = track(await openDir(factorioDir, 'config', { create: true, mount, privateDir: true }));
    const stagedMods = track(await openDir(factorioDir, 'mods', { create: true, mount, privateDir: true }));
    track(await openDir(factorioDir, 'scenarios', { create: true, mount, privateDir: true }));
    track(await openDir(factorioDir, 'script-output', { create: true, mount, privateDir: true }));

    // Copy verified mods from live server (read-only traversal; never mount live directory into container).
    const serverData = track(await openDir(root, child, { mount }));
    const liveMods = track(await openDir(serverData, 'mods', { mount, optional: true }));
    let modSummary = { count: 0, bytes: 0 };
    if (liveMods) {
      modSummary = await copyVerifiedMods(liveMods, stagedMods, mount, limits.maxModBytes);
      const afterSpace = await statfsFn(descriptorPath(serverGenParent));
      const afterFree = Number(afterSpace.bavail) * Number(afterSpace.bsize);
      if (!Number.isFinite(afterFree) || afterFree < uploadMaxBytes + limits.reserveBytes) {
        throw new WorldGenError('Insufficient free disk space remaining after copying server mods.');
      }
    }

    await writePrivateFile(stagedConfig, 'config.ini', '[path]\nread-data=/opt/factorio/data\nwrite-data=/factorio\n');
    const args = [
      '--config', '/factorio/config/config.ini',
      '--create', '/factorio/saves/generated.zip',
      '--mod-directory', '/factorio/mods',
    ];
    if (params.preset) args.push('--preset', params.preset);
    if (params.seed !== null) args.push('--map-gen-seed', String(params.seed));
    if (params.mapGenSettingsJson !== null) {
      await writePrivateFile(stagedConfig, 'map-gen-settings.json', `${params.mapGenSettingsJson}\n`);
      args.push('--map-gen-settings', '/factorio/config/map-gen-settings.json');
    }
    if (params.mapSettingsJson !== null) {
      await writePrivateFile(stagedConfig, 'map-settings.json', `${params.mapSettingsJson}\n`);
      args.push('--map-settings', '/factorio/config/map-settings.json');
    }
    await stagedConfig.sync();
    await factorioDir.sync();
    await opDir.sync();

    await recheck();
    await hooks?.beforeCreateContainer?.({ operationId, stagingPath: `${view}/.manager/worldgen/${serverId}/${operationId}/factorio` });

    const hostFactorioDir = `${hostRoot}/.manager/worldgen/${serverId}/${operationId}/factorio`;
    onPhase('generating', 'Running disposable network-isolated Factorio container to generate the world.');
    const created = await createWorldGenContainer(socketPath, {
      imageId,
      hostFactorioDir,
      args,
      user: `${uid}:${gid}`,
      serverId,
      operationId,
      memoryBytes: limits.memoryBytes,
      nanoCpus: limits.nanoCpus,
      pidsLimit: limits.pidsLimit,
    });
    containerId = created.id;
    containerRemoved = false;
    await hooks?.afterCreateContainer?.({ containerId, operationId });

    await startWorldGenContainer(socketPath, containerId);
    const waitResult = await waitWorldGenContainer(socketPath, containerId, {
      timeoutMs: limits.timeoutSeconds * 1000,
    });
    if (waitResult.statusCode !== 0) {
      const logs = await readWorldGenLogs(socketPath, containerId);
      const excerpt = logs ? ` Container output tail: ${logs.trim().slice(-400)}` : '';
      throw new WorldGenError(`Disposable Factorio world generation exited with code ${waitResult.statusCode}.${excerpt}`);
    }

    // Remove the disposable container before final staging so it does not linger during upload validation.
    try {
      await removeWorldGenContainer(socketPath, containerId);
      containerRemoved = true;
    } catch {
      onPhase('cleanup-warning', `Disposable world-generation container ${containerId.slice(0, 12)} could not be removed automatically; inspect and remove it manually.`);
    }

    onPhase('validating', 'Validating generated archive structure and staging it for feature 8 activation.');
    await recheck();
    let pin;
    let reader;
    let upload;
    try {
      pin = await openSaveMetadataDescriptor(stagedSaves, 'generated.zip');
      const info = await pin.stat({ bigint: true });
      if (!info.isFile() || await mountId(pin) !== mount) {
        throw new WorldGenError('Generated save is not a regular file on the verified data mount.');
      }
      if (info.size < 22n || info.size > BigInt(uploadMaxBytes)) {
        throw new WorldGenError(`Generated save size (${info.size} bytes) is outside the upload limit.`);
      }
      const size = Number(info.size);
      reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
      const opened = await reader.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
        throw new WorldGenError('Generated save changed before validation.');
      }
      upload = await stageUpload({
        view,
        serverId,
        name: params.name,
        stream: readFileChunks(reader, size),
        recheck,
      });
    } catch (error) {
      if (error instanceof WorldGenError) throw error;
      if (error instanceof UploadError) {
        throw new WorldGenError(`Generated archive failed structural validation: ${error.message}`);
      }
      throw new WorldGenError('Generated save archive was not produced or could not be read.');
    } finally {
      await reader?.close().catch(() => {});
      await pin?.close().catch(() => {});
    }

    return { upload, modSummary };
  } catch (error) {
    if (error instanceof WorldGenError) throw error;
    throw new WorldGenError(error?.message || 'Isolated world generation failed.', 'failed');
  } finally {
    let cleanupWarning = null;
    if (containerId && !containerRemoved) {
      try {
        await removeWorldGenContainer(socketPath, containerId);
        containerRemoved = true;
      } catch {
        cleanupWarning = `Disposable world-generation container ${containerId.slice(0, 12)} could not be removed automatically; inspect and remove it manually.`;
      }
    }
    if (stagingCreated && serverGenParent && mount !== null) {
      try {
        await removeTree(serverGenParent, operationId, mount);
        await serverGenParent.sync().catch(() => {});
      } catch {
        const stagingNote = `Isolated staging directory .manager/worldgen/${serverId}/${operationId} could not be removed automatically.`;
        cleanupWarning = cleanupWarning ? `${cleanupWarning} ${stagingNote}` : stagingNote;
      }
    }
    await Promise.all(handles.reverse().map((handle) => handle.close().catch(() => {})));
    if (cleanupWarning) {
      // Surface cleanup warning via callback or console without masking original outcome.
      onPhase('cleanup-warning', cleanupWarning);
    }
  }
}
