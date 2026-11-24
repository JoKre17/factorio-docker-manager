import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, opendir, rename, rmdir, statfs, unlink } from 'node:fs/promises';
import { descriptorPath, mountId, openSaveMetadataDescriptor } from './saves.js';

const MiB = 1024 * 1024;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const createFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const backupIdPattern = /^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{16}$/;
const stagingPrefix = 'incomplete-';
const manifestName = 'manifest.json';
const smallModFiles = new Set(['mod-list.json', 'mod-settings.dat']);

export const backupLimits = {
  maxBytes: 16 * 1024 * 1024 * 1024,
  reserveBytes: 256 * MiB,
  maxBackups: 200,
  maxSaves: 500,
  maxConfigFiles: 64,
  maxModEntries: 2000,
  smallFileBytes: 8 * MiB,
};

// outcome is "failed" when nothing was committed for certain, "uncertain" when the result cannot be established.
export class BackupError extends Error {
  constructor(message, outcome = 'failed', statusCode = 409) {
    super(message);
    this.name = 'BackupError';
    this.outcome = outcome;
    this.statusCode = statusCode;
  }
}

const fail = (message, outcome) => new BackupError(message, outcome);
const validName = (name) => typeof name === 'string' && name.length > 0 && Buffer.byteLength(name) <= 200
  && name !== '.' && name !== '..' && !/[\u0000-\u001f\u007f\uFFFD/\\]/.test(name);
const key = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

export function newBackupId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${randomBytes(8).toString('hex')}`;
}

function describe(error) {
  if (error instanceof BackupError) return error;
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') {
    return fail('The disk is full or over quota; the backup was not created and no recovery point was replaced.');
  }
  return fail(`A file operation failed (${error?.code ?? 'unknown error'}); the backup was not created and no recovery point was replaced.`);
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
    if (!info.isDirectory()) throw fail('A required directory is not a directory; backups were blocked.');
    if (privateDir && (info.uid !== process.geteuid() || (info.mode & 0o077))) {
      throw fail('A backup directory is not owned by the manager UID with mode 0700 or stricter; backups were blocked.');
    }
    if (mount !== null && await mountId(handle) !== mount) {
      throw fail('A directory is on a different mount than the dedicated data view; backups were blocked.');
    }
    return handle;
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error instanceof BackupError) throw error;
    if (error.code === 'ENOENT' && optional) return null;
    if (error.code === 'ELOOP' || error.code === 'ENOTDIR') {
      throw fail('A symlink or non-directory was found where a directory is required; backups were blocked.');
    }
    throw error;
  }
}

async function directorySignature(handle) {
  const info = await handle.stat({ bigint: true });
  return [info.dev, info.ino, info.mtimeNs, info.ctimeNs, await mountId(handle)].join(':');
}

// Every entry must be a regular file on the verified mount; anything else makes the backup unsupported.
async function scan(dir, label, maxEntries, mount) {
  const before = await directorySignature(dir);
  const entries = [];
  const directory = await opendir(descriptorPath(dir));
  try {
    for await (const dirent of directory) {
      if (entries.length >= maxEntries) throw fail(`The ${label} directory exceeds the ${maxEntries}-entry backup limit.`);
      if (!validName(dirent.name)) throw fail(`The ${label} directory contains an unsupported file name.`);
      let pin;
      try {
        pin = await openSaveMetadataDescriptor(dir, dirent.name);
        const stat = await pin.stat({ bigint: true });
        if (!stat.isFile() || await mountId(pin) !== mount) {
          throw fail(`The ${label} directory contains a symlink, directory, special file or foreign mount; these are unsupported.`);
        }
        if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw fail(`A ${label} file is too large to represent safely.`);
        entries.push({ name: dirent.name, key: key(stat), size: Number(stat.size) });
      } catch (error) {
        if (error instanceof BackupError) throw error;
        throw fail(`A ${label} entry changed or became inaccessible while it was scanned.`);
      } finally {
        await pin?.close().catch(() => {});
      }
    }
  } finally {
    await directory.close().catch(() => {});
  }
  const after = await directorySignature(dir);
  if (before !== after) throw fail(`The ${label} directory changed while it was scanned.`);
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, signature: JSON.stringify([after, entries.map((entry) => [entry.name, entry.key])]) };
}

async function readFully(handle, buffer, position) {
  let done = 0;
  while (done < buffer.length) {
    const { bytesRead } = await handle.read(buffer, done, buffer.length - done, position + done);
    if (!bytesRead) throw fail('A file ended unexpectedly while it was verified.');
    done += bytesRead;
  }
}

// Minimal structural check only: it does not read entries or establish that Factorio can load the save.
async function checkZip(handle, size) {
  const invalid = (reason) => fail(`The ZIP archive is structurally invalid (${reason}); the backup was not created.`);
  if (size < 22) throw invalid('too small');
  const tailLength = Math.min(size, 22 + 65535);
  const tail = Buffer.alloc(tailLength);
  await readFully(handle, tail, size - tailLength);
  const at = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (at < 0 || at + 22 > tailLength || at + 22 + tail.readUInt16LE(at + 20) !== tailLength) throw invalid('end record');
  const [disk, cdDisk, entriesDisk, count] = [4, 6, 8, 10].map((offset) => tail.readUInt16LE(at + offset));
  const cdSize = tail.readUInt32LE(at + 12);
  const cdOffset = tail.readUInt32LE(at + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff
    || (at >= 20 && tail.readUInt32LE(at - 20) === 0x07064b50)) {
    throw fail('The ZIP archive uses ZIP64, which cannot be structurally validated here and is unsupported; the backup was not created.');
  }
  const endPosition = size - tailLength + at;
  if (disk || cdDisk || entriesDisk !== count || !count || cdOffset + cdSize !== endPosition || cdSize > 32 * MiB) {
    throw invalid('central directory');
  }
  const directory = Buffer.alloc(cdSize);
  await readFully(handle, directory, cdOffset);
  let position = 0;
  const signature = Buffer.alloc(4);
  for (let i = 0; i < count; i++) {
    if (position + 46 > cdSize || directory.readUInt32LE(position) !== 0x02014b50) throw invalid('central entry');
    const localOffset = directory.readUInt32LE(position + 42);
    position += 46 + directory.readUInt16LE(position + 28) + directory.readUInt16LE(position + 30)
      + directory.readUInt16LE(position + 32);
    if (position > cdSize || localOffset >= cdOffset) throw invalid('entry offset');
    await readFully(handle, signature, localOffset);
    if (signature.readUInt32LE(0) !== 0x04034b50) throw invalid('local header');
  }
  if (position !== cdSize) throw invalid('central directory size');
  return 'central-directory-ok';
}

async function copyFile(sourceDir, entry, destinationDir, keep, hooks) {
  const changed = () => fail(`${entry.name} changed while it was copied; the backup was not created.`);
  let pin;
  let reader;
  let writer;
  try {
    pin = await openSaveMetadataDescriptor(sourceDir, entry.name);
    const first = await pin.stat({ bigint: true });
    if (!first.isFile() || key(first) !== entry.key) throw changed();
    // Reopening the pinned, already-checked inode cannot follow a replacement or open a special file.
    reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
    const opened = await reader.stat({ bigint: true });
    if (!opened.isFile() || key(opened) !== entry.key) throw changed();
    if (destinationDir) writer = await open(descriptorPath(destinationDir, entry.name), createFlags, 0o600);
    const hash = createHash('sha256');
    const chunks = keep ? [] : null;
    const buffer = Buffer.allocUnsafe(MiB);
    let total = 0;
    for (;;) {
      const { bytesRead } = await reader.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > entry.size) throw changed();
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      chunks?.push(Buffer.from(chunk));
      for (let written = 0; writer && written < bytesRead;) {
        written += (await writer.write(chunk, written, bytesRead - written)).bytesWritten;
      }
      await hooks?.afterChunk?.(entry.name, total);
    }
    if (total !== entry.size || key(await reader.stat({ bigint: true })) !== entry.key) throw changed();
    if (writer) {
      await writer.sync();
      await writer.close();
      writer = undefined;
    }
    return { name: entry.name, size: entry.size, sha256: hash.digest('hex'), content: chunks ? Buffer.concat(chunks) : null };
  } finally {
    await writer?.close().catch(() => {});
    await reader?.close().catch(() => {});
    await pin?.close().catch(() => {});
  }
}

async function verifyCopy(directory, file, checkArchive) {
  let pin;
  let handle;
  try {
    pin = await openSaveMetadataDescriptor(directory, file.name);
    const pinned = await pin.stat({ bigint: true });
    if (!pinned.isFile()) throw fail(`The copy of ${file.name} is not a regular file; the backup was not created.`);
    // Only the pinned, already-checked inode is reopened, so a swapped-in special file is never opened.
    handle = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || key(stat) !== key(pinned) || stat.size !== BigInt(file.size)) throw fail(`The copy of ${file.name} has the wrong size; the backup was not created.`);
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(MiB);
    for (let position = 0; position < file.size;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, file.size - position), position);
      if (!bytesRead) throw fail(`The copy of ${file.name} is truncated; the backup was not created.`);
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    if (hash.digest('hex') !== file.sha256) throw fail(`The copy of ${file.name} does not match its source; the backup was not created.`);
    return checkArchive ? await checkZip(handle, file.size) : 'not-checked';
  } finally {
    await pin?.close().catch(() => {});
    await handle?.close().catch(() => {});
  }
}

async function removeTree(parent, name, depth = 0) {
  let directory;
  try {
    directory = await open(descriptorPath(parent, name), directoryFlags);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  try {
    const names = [];
    const listing = await opendir(descriptorPath(directory));
    for await (const entry of listing) names.push([entry.name, entry.isDirectory()]);
    for (const [child, isDirectory] of names) {
      if (isDirectory && depth < 2) await removeTree(directory, child, depth + 1);
      else await unlink(descriptorPath(directory, child));
    }
  } finally {
    await directory.close().catch(() => {});
  }
  await rmdir(descriptorPath(parent, name));
}

function modList(content) {
  try {
    const parsed = JSON.parse(content.toString('utf8'));
    if (!Array.isArray(parsed?.mods) || parsed.mods.length > 5000) return null;
    const names = [];
    for (const mod of parsed.mods) {
      if (typeof mod?.name !== 'string' || typeof mod.enabled !== 'boolean') return null;
      if (mod.enabled) names.push(mod.name);
    }
    return names.sort();
  } catch {
    return null;
  }
}

// Configuration hashes and contents are deliberately not exposed.
function publicView(manifest) {
  return {
    id: manifest.id,
    status: 'complete',
    createdAt: manifest.createdAt,
    completedAt: manifest.completedAt,
    consistency: manifest.consistency,
    source: manifest.source,
    saves: manifest.saves.map(({ name, size, sha256, archive }) => ({ name, size, sha256, archive })),
    config: { present: manifest.config.present, files: manifest.config.files.map(({ name, size }) => ({ name, size })) },
    mods: { present: manifest.mods.present, files: manifest.mods.files, enabled: manifest.mods.enabled, archivesIncluded: false, selfContained: false },
    totalBytes: manifest.totalBytes,
    notes: manifest.notes,
  };
}

function validManifest(manifest, id, serverId) {
  const files = (list) => Array.isArray(list) && list.every((file) => validName(file?.name) && Number.isSafeInteger(file.size)
    && file.size >= 0 && /^[a-f0-9]{64}$/.test(file.sha256));
  return manifest?.version === 1 && manifest.id === id && manifest.serverId === serverId
    && typeof manifest.createdAt === 'string' && typeof manifest.completedAt === 'string'
    && files(manifest.saves) && manifest.saves.length > 0 && files(manifest.config?.files) && manifest.mods
    && files(manifest.mods.files) && files(manifest.mods.copied) && manifest.mods.selfContained === false && Number.isSafeInteger(manifest.totalBytes) && manifest.source
    && Array.isArray(manifest.notes);
}

async function readManifest(directory) {
  const pin = await openSaveMetadataDescriptor(directory, manifestName);
  let reader;
  try {
    const stat = await pin.stat({ bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MiB)) throw new Error('unsupported manifest');
    reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
    const buffer = Buffer.alloc(Number(stat.size));
    await readFully(reader, buffer, 0);
    return JSON.parse(buffer.toString('utf8'));
  } finally {
    await reader?.close().catch(() => {});
    await pin.close().catch(() => {});
  }
}

async function sameDirectory(a, b) {
  const [first, second] = await Promise.all([a.stat({ bigint: true }), b.stat({ bigint: true })]);
  return first.dev === second.dev && first.ino === second.ino && await mountId(a) === await mountId(b);
}

async function closeAll(handles) {
  await Promise.all(handles.filter(Boolean).map((handle) => handle.close().catch(() => {})));
}

export class BackupStore {
  #limits;
  #hooks;
  #statfs;

  constructor({ limits = {}, hooks = null, statfsFn = statfs } = {}) {
    this.#limits = { ...backupLimits, ...limits };
    this.#hooks = hooks;
    this.#statfs = statfsFn;
  }

  async #open(view, serverId, create) {
    const root = await openDir(null, view);
    const opened = [root];
    try {
      const info = await root.stat();
      if (info.uid !== process.geteuid() || (info.mode & 0o077)) {
        throw fail('The dedicated data view permissions changed; backups were blocked.');
      }
      const mount = await mountId(root);
      let parent = root;
      for (const name of ['.manager', 'backups', serverId]) {
        const handle = await openDir(parent, name, { create, mount, optional: !create, privateDir: true });
        if (!handle) return { mount, root, handles: opened, directory: null };
        opened.push(handle);
        parent = handle;
      }
      return { mount, root, handles: opened, directory: parent };
    } catch (error) {
      await closeAll(opened);
      throw error;
    }
  }

  async list(view, serverId) {
    let context;
    try {
      context = await this.#open(view, serverId, false);
    } catch (error) {
      throw describe(error);
    }
    try {
      const backups = [];
      const incomplete = [];
      let unrecognized = 0;
      if (!context.directory) return { backups, incomplete, unrecognized };
      let seen = 0;
      const listing = await opendir(descriptorPath(context.directory));
      try {
        for await (const entry of listing) {
          if (++seen > this.#limits.maxBackups + 100) throw fail('The backup directory has too many entries to list safely.');
          if (entry.name.startsWith(stagingPrefix) && backupIdPattern.test(entry.name.slice(stagingPrefix.length))) {
            incomplete.push({ id: entry.name.slice(stagingPrefix.length), status: 'incomplete' });
          } else if (backupIdPattern.test(entry.name) && entry.isDirectory()) {
            backups.push(await this.#summary(context, entry.name, serverId));
          } else {
            unrecognized++;
          }
        }
      } finally {
        await listing.close().catch(() => {});
      }
      backups.sort((a, b) => (a.id < b.id ? 1 : -1));
      incomplete.sort((a, b) => (a.id < b.id ? 1 : -1));
      return { backups, incomplete, unrecognized };
    } catch (error) {
      throw describe(error);
    } finally {
      await closeAll(context.handles);
    }
  }

  async #summary(context, id, serverId) {
    let directory;
    try {
      directory = await openDir(context.directory, id, { mount: context.mount, privateDir: true });
      const manifest = await readManifest(directory);
      if (!validManifest(manifest, id, serverId)) throw new Error('invalid manifest');
      for (const [group, files] of [['saves', manifest.saves], ['config', manifest.config.files], ['mods', manifest.mods.copied]]) {
        const folder = await openDir(directory, group, { mount: context.mount, privateDir: true });
        try {
          for (const file of files) {
            const pin = await openSaveMetadataDescriptor(folder, file.name);
            try {
              const stat = await pin.stat();
              if (!stat.isFile() || stat.size !== file.size) throw new Error('size mismatch');
            } finally {
              await pin.close();
            }
          }
        } finally {
          await folder.close();
        }
      }
      return publicView(manifest);
    } catch {
      return { id, status: 'invalid', reason: 'The manifest or a saved file is missing, unreadable or inconsistent; do not rely on this backup.' };
    } finally {
      await directory?.close().catch(() => {});
    }
  }

  // Reopens every path from the root and requires the same directories (and the same optional absences)
  // as the pinned handles, so a renamed or newly created directory cannot hide behind old descriptors.
  async #revalidate({ view, child, serverId, mount, original, scanLimits }) {
    const changed = () => fail('The data directories were replaced, created or removed during the backup; it is not a consistent offline snapshot.');
    const opened = [];
    try {
      const context = await this.#open(view, serverId, false);
      opened.push(...context.handles);
      if (!context.directory || context.mount !== mount || !await sameDirectory(context.root, original.root)
        || !await sameDirectory(context.directory, original.backupDir)) throw changed();
      const data = await openDir(context.root, child, { mount });
      opened.push(data);
      if (!await sameDirectory(data, original.data)) throw changed();
      const result = {};
      for (const [name, label, max, required] of [['saves', 'saves', scanLimits.maxSaves, true],
        ['config', 'config', scanLimits.maxConfigFiles, false], ['mods', 'mods', scanLimits.maxModEntries, false]]) {
        const handle = await openDir(data, name, { mount, optional: !required });
        if (handle) opened.push(handle);
        if (Boolean(handle) !== Boolean(original[name]) || (handle && !await sameDirectory(handle, original[name]))) throw changed();
        result[name] = handle ? await scan(handle, label, max, mount) : null;
      }
      return result;
    } finally {
      await closeAll(opened);
    }
  }

  // Copies into a private staging directory, verifies it, re-checks the source, and only then commits with a rename.
  async create({ view, child, serverId, backupId, metadata, recheck, onPhase = () => {} }) {
    if (!backupIdPattern.test(backupId)) throw fail('Invalid backup identifier.');
    const handles = [];
    const track = (handle) => { handles.push(handle); return handle; };
    let backupDir = null;
    let stagingName = null;
    let committed = false;
    try {
      const context = await this.#open(view, serverId, true);
      handles.push(...context.handles);
      backupDir = context.directory;
      const mount = context.mount;
      const data = track(await openDir(context.root, child, { mount }));
      if ((await data.stat()).uid !== process.geteuid()) {
        throw fail('The server data directory ownership changed; backups were blocked.');
      }
      const saves = track(await openDir(data, 'saves', { mount }));
      const config = await openDir(data, 'config', { mount, optional: true });
      if (config) track(config);
      const mods = await openDir(data, 'mods', { mount, optional: true });
      if (mods) track(mods);

      onPhase('scanning', 'Scanning saves, configuration and mod metadata.');
      const limits = this.#limits;
      const scanAll = async () => ({
        saves: await scan(saves, 'saves', limits.maxSaves, mount),
        config: config ? await scan(config, 'config', limits.maxConfigFiles, mount) : null,
        mods: mods ? await scan(mods, 'mods', limits.maxModEntries, mount) : null,
      });
      const sources = await scanAll();
      if (!sources.saves.entries.some((entry) => /\.zip$/i.test(entry.name))) {
        throw fail('The saves directory contains no save archive to back up.');
      }
      const modCopies = (sources.mods?.entries ?? []).filter((entry) => smallModFiles.has(entry.name));
      if ([...(sources.config?.entries ?? []), ...modCopies].some((entry) => entry.size > limits.smallFileBytes)) {
        throw fail('A configuration or mod settings file is too large to back up safely.');
      }
      const copies = [
        ...sources.saves.entries.map((entry) => ['saves', saves, entry]),
        ...(sources.config?.entries ?? []).map((entry) => ['config', config, entry]),
        ...modCopies.map((entry) => ['mods', mods, entry]),
      ];
      const hashOnly = (sources.mods?.entries ?? []).filter((entry) => !smallModFiles.has(entry.name));
      const hashedBytes = hashOnly.reduce((sum, entry) => sum + entry.size, 0);
      if (hashedBytes > limits.maxBytes) throw fail(`The mod files to hash exceed the ${limits.maxBytes}-byte limit.`);
      const totalBytes = copies.reduce((sum, [, , entry]) => sum + entry.size, 0);
      if (totalBytes > limits.maxBytes) throw fail(`The data to back up exceeds the ${limits.maxBytes}-byte backup limit.`);

      let existing = 0;
      const listing = await opendir(descriptorPath(backupDir));
      try {
        for await (const entry of listing) {
          existing++;
          if (entry.name === backupId || entry.name === `${stagingPrefix}${backupId}`) throw fail('Backup identifier collision.');
        }
      } finally {
        await listing.close().catch(() => {});
      }
      if (existing >= limits.maxBackups) {
        throw fail(`This server already has ${limits.maxBackups} backup entries; remove old ones manually (retention is not implemented).`);
      }
      const space = await this.#statfs(descriptorPath(backupDir));
      const free = Number(space.bavail) * Number(space.bsize);
      if (!Number.isFinite(free) || free < totalBytes + limits.reserveBytes + MiB) {
        throw fail(`Insufficient free space for the backup (${totalBytes} bytes plus a ${limits.reserveBytes}-byte reserve are required); nothing was written.`);
      }

      stagingName = `${stagingPrefix}${backupId}`;
      await mkdir(descriptorPath(backupDir, stagingName), { mode: 0o700 });
      const staging = track(await openDir(backupDir, stagingName, { mount, privateDir: true }));
      const targets = {};
      for (const name of ['saves', 'config', 'mods']) {
        await mkdir(descriptorPath(staging, name), { mode: 0o700 });
        targets[name] = track(await openDir(staging, name, { mount, privateDir: true }));
      }

      onPhase('copying', `Copying ${copies.length} files (${totalBytes} bytes) into a private staging directory.`);
      const results = { saves: [], config: [], mods: [] };
      for (const [group, directory, entry] of copies) {
        results[group].push(await copyFile(directory, entry, targets[group], group === 'mods', this.#hooks));
      }
      const modHashes = [];
      for (const entry of hashOnly) {
        const { sha256 } = await copyFile(mods, entry, null, false, this.#hooks);
        modHashes.push({ name: entry.name, size: entry.size, sha256 });
      }
      onPhase('verifying', 'Reading the copies back and checking their integrity.');
      for (const group of ['saves', 'config', 'mods']) {
        for (const file of results[group]) {
          file.archive = await verifyCopy(targets[group], file, group === 'saves' && /\.zip$/i.test(file.name));
        }
        await targets[group].sync();
      }
      await this.#hooks?.beforeCommit?.();

      const modListFile = results.mods.find((file) => file.name === 'mod-list.json');
      const manifest = {
        version: 1,
        id: backupId,
        serverId,
        createdAt: metadata.createdAt,
        completedAt: new Date().toISOString(),
        operationId: metadata.operationId,
        consistency: 'offline-container-exited-before-and-after-copy',
        source: metadata.source,
        saves: results.saves.map(({ name, size, sha256, archive }) => ({ name, size, sha256, archive })),
        config: {
          present: Boolean(config),
          files: results.config.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
        },
        mods: {
          present: Boolean(mods),
          files: [...results.mods.map(({ name, size, sha256 }) => ({ name, size, sha256 })), ...modHashes]
            .sort((a, b) => (a.name < b.name ? -1 : 1)),
          archivesIncluded: false,
          selfContained: false,
          copied: results.mods.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
          enabled: modListFile ? modList(modListFile.content) : null,
        },
        totalBytes,
        notes: [
          'Archive checks are structural only and do not establish that Factorio can load a save.',
          'Mod archives are NOT copied; only their sha256 hashes are recorded. This backup is not self-contained for modded worlds, and a restore must fail closed unless every listed mod file with an identical hash is available.',
          'Configuration files are copied privately; their contents and the container environment are never exposed.',
        ],
      };
      const manifestHandle = await open(descriptorPath(staging, manifestName), createFlags, 0o600);
      try {
        await manifestHandle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        await manifestHandle.sync();
      } finally {
        await manifestHandle.close();
      }
      await staging.sync();
      onPhase('committing', 'Rechecking the container and data before committing the backup.');
      await recheck();
      const rescanned = await scanAll();
      const fresh = await this.#revalidate({ view, child, serverId, mount, original: { root: context.root, backupDir, data, saves, config, mods }, scanLimits: limits });
      for (const group of ['saves', 'config', 'mods']) {
        if (rescanned[group]?.signature !== sources[group]?.signature || fresh[group]?.signature !== sources[group]?.signature) {
          throw fail(`The ${group} directory changed during the backup; it is not a consistent offline snapshot.`);
        }
      }
      await recheck();
      await rename(descriptorPath(backupDir, stagingName), descriptorPath(backupDir, backupId));
      committed = true;
      try {
        await backupDir.sync();
      } catch {
        throw fail(`Backup ${backupId} was committed but its directory entry could not be made durable; verify it before relying on it.`, 'uncertain');
      }
      return publicView(manifest);
    } catch (error) {
      const result = describe(error);
      if (stagingName && !committed) {
        try {
          await removeTree(backupDir, stagingName);
        } catch {
          result.message += ` An incomplete staging directory (${stagingName}) could not be removed; it is not a usable backup.`;
        }
      }
      throw result;
    } finally {
      await closeAll(handles);
    }
  }
}
