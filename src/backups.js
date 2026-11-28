import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, opendir, rename, rmdir, statfs, unlink, utimes } from 'node:fs/promises';
import { descriptorPath, mountId, openSaveMetadataDescriptor } from './saves.js';
import { UploadError, validUploadName, validateUploadZip } from './uploads.js';
import {
  credentialsStatusFromConfig,
  parsePlayerListContent,
  playerListFiles,
  redactSecrets,
  renderConfigWithPreservedSecrets,
  stripAllSecrets,
  supportedConfigFiles,
  validateCredentialsInput,
  validateOverrides,
  validatePlayerListsInput,
} from './config-templates.js';
import {
  BUNDLED_DLC_MODS,
  BUNDLED_DLC_MOD_SET,
  checkModCompatibility,
  checkModDependencies,
  ModError,
  readModInfoFromZipHandle,
  validModFilename,
  validModName,
  validModVersion,
} from './mods.js';

const MiB = 1024 * 1024;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const createFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const backupIdPattern = /^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{16}$/;
const stagingPrefix = 'incomplete-';
const manifestName = 'manifest.json';
const smallModFiles = new Set(['mod-list.json', 'mod-settings.dat']);
const rollbackSnapshot = Symbol('rollbackSnapshot');
export const rollbackSnapshotSymbol = rollbackSnapshot;
const configApplyPlan = Symbol('configApplyPlan');
const allowedRecoveryDirectories = new Set(['saves', 'config', 'mods']);

function recoveryDirectories(recovery) {
  const dirs = recovery?.directories;
  if (dirs === undefined) return ['saves', 'config', 'mods'];
  if (!Array.isArray(dirs) || dirs.length === 0 || dirs.length > 3
    || new Set(dirs).size !== dirs.length || dirs.some((name) => !allowedRecoveryDirectories.has(name))) {
    return null;
  }
  return dirs;
}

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

async function directoryIdentity(handle) {
  const info = await handle.stat({ bigint: true });
  return JSON.stringify([String(info.dev), String(info.ino), await mountId(handle)]);
}
const contentSignature = (snapshot) => JSON.stringify(snapshot.entries.map((entry) => [entry.name, entry.key]));
const compareNs = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const timestampSeconds = (nanoseconds) => {
  const seconds = nanoseconds / 1_000_000_000n;
  const remainder = nanoseconds % 1_000_000_000n;
  return Number(seconds) + Number(remainder) / 1_000_000_000;
};

function latestArchive(files, label) {
  const archives = files.filter((file) => /\.zip$/i.test(file.name)).map((file) => {
    if (file.mtimeNs === undefined || !/^-?\d+$/.test(file.mtimeNs)) {
      throw fail(`The ${label} lacks save timestamps required to preserve LOAD_LATEST_SAVE behavior.`);
    }
    return { name: file.name, mtimeNs: BigInt(file.mtimeNs) };
  });
  if (!archives.length) throw fail(`The ${label} contains no ZIP save for the upstream latest-save mode.`);
  archives.sort((a, b) => compareNs(b.mtimeNs, a.mtimeNs));
  if (archives.length > 1 && archives[0].mtimeNs === archives[1].mtimeNs) {
    throw fail(`The ${label} contains tied save timestamps; the upstream latest-save selection cannot be preserved safely.`);
  }
  return archives;
}

function verifyArchiveOrder(original, actual, selected) {
  const actualTimes = new Map(actual.map((file) => [file.name, BigInt(file.mtimeNs)]));
  for (let left = 0; left < original.length; left++) {
    for (let right = left + 1; right < original.length; right++) {
      const expectedOrder = compareNs(original[left].mtimeNs, original[right].mtimeNs);
      const actualOrder = compareNs(actualTimes.get(original[left].name), actualTimes.get(original[right].name));
      if (expectedOrder !== actualOrder) {
        throw fail('Staging could not preserve the save timestamp order at this filesystem precision; no live data was changed.');
      }
    }
  }
  const stagedLatest = latestArchive(actual, 'staged restore');
  if (stagedLatest[0].name !== selected) {
    throw fail('The staged restore would change the upstream latest-save selection; no live data was changed.');
  }
}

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
        entries.push({ name: dirent.name, key: key(stat), size: Number(stat.size), mtimeNs: String(stat.mtimeNs) });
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

async function copyFile(sourceDir, entry, destinationDir, keep, hooks, destinationName = entry.name) {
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
    if (destinationDir) writer = await open(descriptorPath(destinationDir, destinationName), createFlags, 0o600);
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

async function removeTree(parent, name, depth = 0, expectedMount = null) {
  let directory;
  try {
    directory = await open(descriptorPath(parent, name), directoryFlags);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  try {
    if (expectedMount !== null && await mountId(directory) !== expectedMount) {
      throw fail('A backup directory is on a different mount; deletion was blocked.');
    }
    const names = [];
    const listing = await opendir(descriptorPath(directory));
    for await (const entry of listing) names.push([entry.name, entry.isDirectory()]);
    for (const [child, isDirectory] of names) {
      if (isDirectory && depth < 2) await removeTree(directory, child, depth + 1, expectedMount);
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
    protected: manifest.protected === true,
    notes: manifest.notes,
  };
}

function validManifest(manifest, id, serverId) {
  const files = (list) => Array.isArray(list) && list.every((file) => validName(file?.name) && Number.isSafeInteger(file.size)
    && file.size >= 0 && /^[a-f0-9]{64}$/.test(file.sha256))
    && new Set(list.map((file) => file.name)).size === list.length;
  const valid = manifest?.version === 1 && manifest.id === id && manifest.serverId === serverId
    && typeof manifest.createdAt === 'string' && typeof manifest.completedAt === 'string'
    && (manifest.allowEmptySaves === undefined || typeof manifest.allowEmptySaves === 'boolean')
    && files(manifest.saves) && (manifest.saves.length > 0 || manifest.allowEmptySaves === true) && files(manifest.config?.files) && manifest.mods
    && files(manifest.mods.files) && files(manifest.mods.copied) && manifest.mods.selfContained === false && Number.isSafeInteger(manifest.totalBytes) && manifest.source
    && Array.isArray(manifest.notes)
    && (manifest.protected === undefined || typeof manifest.protected === 'boolean')
    && manifest.saves.every((file) => file.mtimeNs === undefined || /^-?\d+$/.test(file.mtimeNs));
  return valid && manifest.mods.copied.every((copy) => {
    const stored = manifest.mods.files.find((file) => file.name === copy.name);
    return stored && stored.size === copy.size && stored.sha256 === copy.sha256;
  });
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
  #utimes;

  constructor({ limits = {}, hooks = null, statfsFn = statfs, utimesFn = utimes } = {}) {
    this.#limits = { ...backupLimits, ...limits };
    this.#hooks = hooks;
    this.#statfs = statfsFn;
    this.#utimes = utimesFn;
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

  async diskStatus(view, lowDiskBytes = 0) {
    let root;
    try {
      root = await openDir(null, view);
      const info = await root.stat();
      if (info.uid !== process.geteuid() || (info.mode & 0o077)) {
        throw fail('The dedicated data view permissions changed; disk status is unavailable.');
      }
      const stat = await this.#statfs(descriptorPath(root));
      const availableBytes = Number(stat.bavail) * Number(stat.bsize);
      const totalBytes = Number(stat.blocks) * Number(stat.bsize);
      const reserveBytes = this.#limits.reserveBytes;
      const threshold = Math.max(Number.isSafeInteger(lowDiskBytes) && lowDiskBytes >= 0 ? lowDiskBytes : 0, reserveBytes);
      const lowDiskWarning = !Number.isFinite(availableBytes) || availableBytes < threshold;
      return {
        availableBytes: Number.isFinite(availableBytes) ? availableBytes : null,
        totalBytes: Number.isFinite(totalBytes) ? totalBytes : null,
        reserveBytes,
        lowDiskThresholdBytes: threshold,
        lowDiskWarning,
        warningMessage: lowDiskWarning
          ? `Low free disk space on the backup volume: ${Number.isFinite(availableBytes) ? availableBytes : 'unknown'} bytes available (threshold ${threshold} bytes, reserve ${reserveBytes} bytes).`
          : null,
      };
    } catch (error) {
      throw describe(error);
    } finally {
      await root?.close().catch(() => {});
    }
  }

  async inspectBackupProtection(view, serverId, backupId) {
    if (!backupIdPattern.test(backupId)) throw fail('Invalid backup identifier.');
    let context;
    let directory;
    try {
      context = await this.#open(view, serverId, false);
      if (!context.directory) return { exists: false, manifestProtected: false, status: 'missing' };
      directory = await openDir(context.directory, backupId, { mount: context.mount, optional: true, privateDir: true });
      if (!directory) return { exists: false, manifestProtected: false, status: 'missing' };
      const manifest = await readManifest(directory);
      if (!validManifest(manifest, backupId, serverId)) {
        return { exists: true, manifestProtected: false, status: 'invalid' };
      }
      return { exists: true, manifestProtected: manifest.protected === true, status: 'complete' };
    } catch (error) {
      throw describe(error);
    } finally {
      await directory?.close().catch(() => {});
      await closeAll(context?.handles ?? []);
    }
  }

  async deleteBackups({ view, serverId, backupIds, recheck = async () => {} }) {
    let context;
    try {
      context = await this.#open(view, serverId, false);
    } catch (error) {
      throw describe(error);
    }
    const deleted = [];
    const failed = [];
    try {
      if (!context.directory) {
        for (const id of backupIds) {
          failed.push({ id, error: 'Backup directory is missing.' });
        }
        return { deleted, failed, reclaimedBytes: 0 };
      }
      for (let index = 0; index < backupIds.length; index++) {
        const backupId = backupIds[index];
        try {
          await recheck();
        } catch (error) {
          const reason = error?.message ?? 'Server or ownership state changed during retention prune.';
          for (let rest = index; rest < backupIds.length; rest++) {
            failed.push({ id: backupIds[rest], error: reason });
          }
          break;
        }
        let directory;
        try {
          if (!backupIdPattern.test(backupId)) throw fail('Invalid backup identifier.');
          directory = await openDir(context.directory, backupId, { mount: context.mount, privateDir: true });
          const manifest = await readManifest(directory);
          if (!validManifest(manifest, backupId, serverId)) {
            throw fail('Backup manifest is invalid or unreadable; refusing to delete.');
          }
          if (manifest.protected === true) {
            throw fail('Backup is protected in its manifest and cannot be deleted by retention.');
          }
          const bytes = Number.isSafeInteger(manifest.totalBytes) ? manifest.totalBytes : 0;
          await directory.close();
          directory = undefined;
          await this.#hooks?.beforeDeleteBackup?.(backupId);
          await removeTree(context.directory, backupId, 0, context.mount);
          await context.directory.sync();
          deleted.push({ id: backupId, bytes });
        } catch (error) {
          await directory?.close().catch(() => {});
          failed.push({ id: backupId, error: error?.message ?? `Deletion failed (${error?.code ?? 'unknown error'}).` });
        }
      }
      const reclaimedBytes = deleted.reduce((sum, item) => sum + item.bytes, 0);
      return { deleted, failed, reclaimedBytes };
    } finally {
      await closeAll(context.handles);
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

  async #verifiedBackup(context, backupId, serverId, { requireModList = true } = {}) {
    let directory;
    const folders = [];
    try {
      if (!backupIdPattern.test(backupId)) throw fail('Invalid backup identifier.');
      directory = await openDir(context.directory, backupId, { mount: context.mount, privateDir: true });
      const manifest = await readManifest(directory);
      if (!validManifest(manifest, backupId, serverId)) throw fail('The selected backup manifest is invalid; restore was blocked.');
      const expected = {
        saves: manifest.saves,
        config: manifest.config.files,
        mods: manifest.mods.copied,
      };
      const snapshots = {};
      for (const group of ['saves', 'config', 'mods']) {
        const folder = await openDir(directory, group, { mount: context.mount, privateDir: true });
        folders.push(folder);
        const scanned = await scan(folder, `backup ${group}`, this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, context.mount);
        const list = expected[group];
        if (scanned.entries.length !== list.length
          || scanned.entries.some((entry, index) => entry.name !== list[index]?.name || entry.size !== list[index]?.size)) {
          throw fail(`The backup ${group} directory does not match its manifest; restore was blocked.`);
        }
        for (const file of list) {
          await verifyCopy(folder, file, group === 'saves' && /\.zip$/i.test(file.name));
        }
        snapshots[group] = { folder, scanned };
      }
      const modListFile = manifest.mods.copied.find((file) => file.name === 'mod-list.json');
      const modEntry = snapshots.mods.scanned.entries.find((file) => file.name === 'mod-list.json');
      if (requireModList && (!modListFile || !modEntry)) {
        throw fail('The backup has no verifiable mod-list.json; restore was blocked.');
      }
      if (modListFile || modEntry) {
        if (!modListFile || !modEntry) {
          throw fail('The backup has no verifiable mod-list.json; restore was blocked.');
        }
        const modListCopy = await copyFile(snapshots.mods.folder, modEntry, null, true, this.#hooks);
        if (!Array.isArray(manifest.mods.enabled)
          || JSON.stringify(modList(modListCopy.content)) !== JSON.stringify(manifest.mods.enabled)) {
          throw fail('The backup mod-list does not match its manifest; restore was blocked.');
        }
      }
      return { directory, folders, manifest, snapshots };
    } catch (error) {
      await closeAll(folders);
      await directory?.close().catch(() => {});
      throw error;
    }
  }

  async #verifiedUpload(root, mount, serverId, uploadId) {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(uploadId ?? '')) {
      throw fail('The upload identifier is invalid.');
    }
    const handles = [];
    try {
      let directory = root;
      for (const component of ['.manager', 'uploads', serverId, uploadId]) {
        directory = await openDir(directory, component, { mount, privateDir: true });
        handles.push(directory);
      }
      const before = await scan(directory, 'staged upload', 2, mount);
      const entry = before.entries.find((item) => item.name === 'archive.zip');
      if (before.entries.length !== 2 || !entry || !before.entries.some((item) => item.name === 'manifest.json')) {
        throw fail('The staged upload contains unexpected or missing entries.');
      }
      const manifest = await readManifest(directory);
      if (manifest.version !== 1 || manifest.id !== uploadId || manifest.serverId !== serverId
        || !validUploadName(manifest.name) || !Number.isSafeInteger(manifest.size)
        || manifest.size !== entry.size || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
        throw fail('The staged upload manifest is invalid.');
      }
      const copy = await copyFile(directory, entry, null, false, this.#hooks);
      if (copy.sha256 !== manifest.sha256) throw fail('The staged upload no longer matches its integrity hash.');
      const pin = await openSaveMetadataDescriptor(directory, 'archive.zip');
      let reader;
      try {
        const info = await pin.stat({ bigint: true });
        if (!info.isFile() || key(info) !== entry.key || await mountId(pin) !== mount) {
          throw fail('The staged upload changed during verification.');
        }
        reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
        await validateUploadZip(reader, entry.size);
        if (key(await reader.stat({ bigint: true })) !== entry.key) {
          throw fail('The staged upload changed during archive verification.');
        }
      } finally {
        await reader?.close().catch(() => {});
        await pin.close().catch(() => {});
      }
      const after = await scan(directory, 'staged upload', 2, mount);
      if (after.signature !== before.signature) throw fail('The staged upload changed during verification.');
      return { handles, directory, entry, manifest };
    } catch (error) {
      await closeAll(handles);
      if (error instanceof UploadError) throw fail(`The staged upload is invalid: ${error.message}`);
      throw error;
    }
  }

  async previewUploadSelection({ view, child, serverId, uploadId, loadingMode, imageId }) {
    let root;
    let data;
    const folders = [];
    let upload;
    try {
      if (!loadingMode || loadingMode.loadLatestSave || loadingMode.generateNewSave || !loadingMode.saveName) {
        throw fail('Upload selection requires fixed SAVE_NAME mode with generation disabled; latest mode is unsupported.');
      }
      const target = loadingMode.saveName.endsWith('.zip') ? loadingMode.saveName : `${loadingMode.saveName}.zip`;
      if (!validName(target)) throw fail('The configured fixed save filename is unsupported.');
      root = await openDir(null, view);
      const rootStat = await root.stat();
      if (rootStat.uid !== process.geteuid() || rootStat.mode & 0o077) throw fail('The dedicated data view is not private.');
      const mount = await mountId(root);
      data = await openDir(root, child, { mount });
      if ((await data.stat()).uid !== process.geteuid()) throw fail('The server data directory ownership changed.');
      for (const name of ['saves', 'config', 'mods']) folders.push(await openDir(data, name, { mount }));
      const snapshots = [];
      let targetEntry;
      let totalBytes = 0;
      for (let index = 0; index < folders.length; index++) {
        const label = ['saves', 'config', 'mods'][index];
        const limit = [this.#limits.maxSaves, this.#limits.maxConfigFiles, this.#limits.maxModEntries][index];
        const snapshot = await scan(folders[index], `selection ${label}`, limit, mount);
        if (index === 0) targetEntry = snapshot.entries.find((entry) => entry.name === target);
        const hashes = await this.#hashSnapshotFiles(folders[index], snapshot, `selection ${label}`, mount);
        totalBytes += snapshot.entries.reduce((sum, entry) => sum + entry.size, 0);
        if (!Number.isSafeInteger(totalBytes) || totalBytes > this.#limits.maxBytes) {
          throw fail('The live data exceeds the selection snapshot limit.');
        }
        snapshots.push({ signature: snapshot.signature, hashes });
      }
      const current = snapshots[0].hashes.find((file) => file.name === target);
      const warnings = [];
      if (current && targetEntry) {
        const pin = await openSaveMetadataDescriptor(folders[0], target);
        let reader;
        try {
          const info = await pin.stat({ bigint: true });
          if (!info.isFile() || key(info) !== targetEntry.key || await mountId(pin) !== mount) {
            throw fail('The current fixed save changed during validation.');
          }
          reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
          try { await validateUploadZip(reader, targetEntry.size); } catch (error) {
            if (error instanceof UploadError) throw fail(`The current fixed save is unsupported or invalid: ${error.message}`);
            throw error;
          }
          if (key(await reader.stat({ bigint: true })) !== targetEntry.key) {
            throw fail('The current fixed save changed during validation.');
          }
        } finally {
          await reader?.close().catch(() => {});
          await pin.close().catch(() => {});
        }
      } else {
        warnings.push(`No existing save "${target}" was found; activating this upload will create it as the initial save without overwriting anything.`);
      }
      upload = await this.#verifiedUpload(root, mount, serverId, uploadId);
      const freshData = await openDir(root, child, { mount });
      try {
        if (!await sameDirectory(data, freshData)) throw fail('The server data mapping changed during selection preview.');
        for (let index = 0; index < folders.length; index++) {
          const currentFolder = await openDir(freshData, ['saves', 'config', 'mods'][index], { mount });
          try {
            if (!await sameDirectory(folders[index], currentFolder)
              || (await scan(currentFolder, 'selection recheck', this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount)).signature !== snapshots[index].signature) {
              throw fail('Live data changed during selection preview.');
            }
          } finally { await currentFolder.close(); }
        }
      } finally { await freshData.close(); }
      const fingerprint = createHash('sha256').update(JSON.stringify({
        serverId, uploadId, imageId, loadingMode, target, snapshots, upload: upload.manifest,
      })).digest('hex');
      return {
        uploadId, uploadName: upload.manifest.name, target, uploadSha256: upload.manifest.sha256,
        currentSha256: current?.sha256 ?? null, liveCounts: snapshots.map((snapshot) => snapshot.hashes.length),
        totalBytes, warnings, fingerprint,
      };
    } catch (error) {
      throw describe(error);
    } finally {
      await closeAll(upload?.handles ?? []);
      await closeAll(folders);
      await data?.close().catch(() => {});
      await root?.close().catch(() => {});
    }
  }

  async #verifyDirectoryFiles(directory, files, group, mount) {
    const scanned = await scan(directory, `${group} recovery`, this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount);
    if (scanned.entries.length !== files.length
      || scanned.entries.some((entry, index) => entry.name !== files[index]?.name || entry.size !== files[index]?.size)) {
      throw fail(`The ${group} recovery directory changed or no longer matches its protected backup.`);
    }
    for (const file of files) {
      const entry = scanned.entries.find((candidate) => candidate.name === file.name);
      if (!entry || (await copyFile(directory, entry, null, false, this.#hooks)).sha256 !== file.sha256) {
        throw fail(`The ${group} recovery file "${file.name}" does not match the protected backup.`);
      }
    }
    return scanned.signature;
  }

  async #restoreInputs({ view, child, serverId, backupId, loadingMode, imageId, uploadId = null, isBundledMod = async () => false }) {
    const context = await this.#open(view, serverId, false);
    if (!context.directory) {
      await closeAll(context.handles);
      throw fail('No verified backup directory exists for this server.');
    }
    let data;
    const liveFolders = [];
    let saved;
    let upload;
    try {
      data = await openDir(context.root, child, { mount: context.mount });
      for (const name of ['saves', 'config', 'mods']) {
        liveFolders.push(await openDir(data, name, { mount: context.mount }));
      }
      const [saves, config, mods] = liveFolders;
      const live = {
        saves: await scan(saves, 'live saves', this.#limits.maxSaves, context.mount),
        config: await scan(config, 'live configuration', this.#limits.maxConfigFiles, context.mount),
        mods: await scan(mods, 'live mods', this.#limits.maxModEntries, context.mount),
      };
      saved = await this.#verifiedBackup(context, backupId, serverId, { requireModList: !uploadId });
      let manifest = saved.manifest;
      if (typeof imageId !== 'string' || imageId.length === 0 || manifest.source.imageId !== imageId) {
        throw fail('The backup was created from a different or unidentified Factorio image; restore requires an exact image ID match.');
      }
      const emptyFreshMods = Boolean(uploadId && manifest.mods.files.length === 0
        && !manifest.mods.copied.some((file) => file.name === 'mod-list.json'));
      if (!manifest.config.present || !manifest.mods.present
        || (!emptyFreshMods && (!manifest.mods.copied.some((file) => file.name === 'mod-list.json')
          || !Array.isArray(manifest.mods.enabled)))) {
        throw fail('This backup lacks the required configuration or mod-list metadata; restore was blocked.');
      }

      const copiedNames = new Set(manifest.mods.copied.map((file) => file.name));
      const modFiles = new Map(live.mods.entries.map((file) => [file.name, file]));
      const archivedModNames = new Set(manifest.mods.files.map((file) => file.name));
      if (live.mods.entries.some((file) => !archivedModNames.has(file.name))) {
        throw fail('The live mods directory contains files not recorded in this backup; restore was blocked to avoid changing mod selection.');
      }
      const hashOnly = manifest.mods.files.filter((file) => !copiedNames.has(file.name));
      const presentHashes = [];
      for (const required of hashOnly) {
        const current = modFiles.get(required.name);
        if (!current || current.size !== required.size) {
          throw fail(`Required mod file "${required.name}" is missing or changed; every mod hash must match before restore.`);
        }
        const copied = await copyFile(mods, current, null, false, this.#hooks);
        if (copied.sha256 !== required.sha256) {
          throw fail(`Required mod file "${required.name}" has a different hash; every mod hash must match before restore.`);
        }
        presentHashes.push(required.name);
      }
      for (const name of manifest.mods.enabled ?? []) {
        if (BUNDLED_DLC_MOD_SET.has(name)) continue;
        const prefix = `${name}_`;
        if (hashOnly.some((file) => file.name.startsWith(prefix) && /\.zip$/i.test(file.name))) continue;
        if (await isBundledMod(name)) continue;
        throw fail(`Enabled mod "${name}" has no archived hash in this backup; restore was blocked.`);
      }

      const saveNames = manifest.saves.map((file) => file.name);
      let willLoad;
      let latestSaveOrder = null;
      if (loadingMode.generateNewSave) {
        throw fail('GENERATE_NEW_SAVE=true can create or mutate a world on startup; restore is not supported in that mode.');
      }
      if (loadingMode.loadLatestSave) {
        latestSaveOrder = latestArchive(manifest.saves, 'selected backup');
        willLoad = latestSaveOrder[0].name;
      } else {
        if (!loadingMode.saveName) throw fail('The upstream fixed-save mode has no SAVE_NAME; restore was blocked.');
        const filename = loadingMode.saveName.endsWith('.zip')
          ? loadingMode.saveName : `${loadingMode.saveName}.zip`;
        if (!uploadId && !saveNames.includes(filename)) {
          throw fail(`The backup does not contain the configured fixed save "${filename}"; restore was blocked.`);
        }
        willLoad = filename;
      }

      if (uploadId) {
        if (loadingMode.loadLatestSave) throw fail('Uploaded save activation requires fixed-name mode.');
        upload = await this.#verifiedUpload(context.root, context.mount, serverId, uploadId);
        const uploadedEntry = {
          name: willLoad, size: upload.manifest.size, sha256: upload.manifest.sha256, archive: 'central-directory-ok',
        };
        const updatedSaves = manifest.saves.some((file) => file.name === willLoad)
          ? manifest.saves.map((file) => (file.name === willLoad ? uploadedEntry : file))
          : [...manifest.saves, uploadedEntry].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        manifest = { ...manifest, saves: updatedSaves };
      }

      const stageBytes = manifest.saves.concat(manifest.config.files, manifest.mods.copied)
        .reduce((sum, file) => sum + file.size, 0)
        + live.mods.entries.filter((file) => !copiedNames.has(file.name))
          .reduce((sum, file) => sum + file.size, 0);
      if (!Number.isSafeInteger(stageBytes) || stageBytes > this.#limits.maxBytes) {
        throw fail(`Restore staging exceeds the ${this.#limits.maxBytes}-byte staging limit.`);
      }
      const stat = await this.#statfs(descriptorPath(context.root));
      const free = Number(stat.bavail) * Number(stat.bsize);
      if (!Number.isFinite(free) || free < stageBytes + this.#limits.reserveBytes + MiB) {
        throw fail(`Insufficient free space to stage this restore (${stageBytes} bytes plus the configured reserve are required).`);
      }
      const fingerprint = createHash('sha256').update(JSON.stringify({
        serverId, backupId, backupCompletedAt: manifest.completedAt, imageId, uploadId,
        mode: loadingMode,
        liveSignatures: [live.saves.signature, live.config.signature, live.mods.signature],
        files: [manifest.saves, manifest.config.files, manifest.mods.files],
      })).digest('hex');
      return {
        context, data, liveFolders, live, saved, manifest, stageBytes, willLoad,
        presentHashes, latestSaveOrder, fingerprint, upload,
      };
    } catch (error) {
      await closeAll(liveFolders);
      await data?.close().catch(() => {});
      await closeAll(context.handles);
      await closeAll(saved?.folders ?? []);
      await saved?.directory?.close().catch(() => {});
      await closeAll(upload?.handles ?? []);
      throw error;
    }
  }

  async previewRestore(options) {
    let input;
    try {
      input = await this.#restoreInputs(options);
      return {
        backupId: options.backupId,
        target: input.willLoad,
        loadingMode: options.loadingMode,
        stageBytes: input.stageBytes,
        requiredModFiles: input.presentHashes,
        fingerprint: input.fingerprint,
      };
    } catch (error) {
      throw describe(error);
    } finally {
      if (input) await this.#closeRestoreInputs(input);
    }
  }

  async #closeRestoreInputs(input) {
    await closeAll(input.liveFolders);
    await input.data?.close().catch(() => {});
    await closeAll(input.context.handles);
    await closeAll(input.saved?.folders ?? []);
    await input.saved?.directory?.close().catch(() => {});
    await closeAll(input.upload?.handles ?? []);
  }

  async #setTimestampAndSync(directory, name, nanoseconds) {
    const path = descriptorPath(directory, name);
    const seconds = timestampSeconds(BigInt(nanoseconds));
    await this.#utimes(path, seconds, seconds);
    let handle;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) throw fail(`The staged save "${name}" is not a regular file.`);
      await handle.sync();
      const after = await handle.stat({ bigint: true });
      if (!after.isFile()) throw fail(`The staged save "${name}" changed type while its timestamp was synchronized.`);
      return String(after.mtimeNs);
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async #verifyInstalledData(view, child, input) {
    const root = await openDir(null, view);
    let data;
    const folders = [];
    try {
      const mount = await mountId(root);
      data = await openDir(root, child, { mount });
      for (const name of ['saves', 'config', 'mods']) {
        folders.push(await openDir(data, name, { mount }));
      }
      const expected = {
        saves: input.manifest.saves,
        config: input.manifest.config.files,
        mods: input.manifest.mods.copied,
      };
      for (let index = 0; index < folders.length; index++) {
        const group = ['saves', 'config', 'mods'][index];
        const scanned = await scan(folders[index], `restored ${group}`, this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount);
        const files = expected[group];
        if (scanned.entries.length !== files.length
          + (group === 'mods' ? input.live.mods.entries.filter((file) => !input.manifest.mods.copied.some((copy) => copy.name === file.name)).length : 0)) {
          throw fail(`The restored ${group} directory does not match the selected backup.`);
        }
        for (const file of files) {
          const entry = scanned.entries.find((candidate) => candidate.name === file.name);
          if (!entry || entry.size !== file.size) throw fail(`Restored ${group} file "${file.name}" is missing or has the wrong size.`);
          if (group === 'saves' && input.stagedMtimes?.has(file.name)
            && entry.mtimeNs !== input.stagedMtimes.get(file.name)) {
            throw fail(`Restored save "${file.name}" did not retain its synchronized timestamp.`);
          }
          const result = await copyFile(folders[index], entry, null, false, this.#hooks);
          if (result.sha256 !== file.sha256) throw fail(`Restored ${group} file "${file.name}" failed its hash check.`);
          if (group === 'saves' && /\.zip$/i.test(file.name)) await verifyCopy(folders[index], file, true);
        }
        if (group === 'mods') {
          const copied = new Set(input.manifest.mods.copied.map((file) => file.name));
          for (const required of input.manifest.mods.files.filter((file) => !copied.has(file.name))) {
            const entry = scanned.entries.find((candidate) => candidate.name === required.name);
            if (!entry || entry.size !== required.size
              || (await copyFile(folders[index], entry, null, false, this.#hooks)).sha256 !== required.sha256) {
              throw fail(`Restored mod dependency "${required.name}" failed its required hash check.`);
            }
          }
        }
        if (group === 'saves' && input.latestSaveOrder) {
          verifyArchiveOrder(input.latestSaveOrder, scanned.entries, input.willLoad);
        }
      }
      await this.#hooks?.afterInstalledDataVerification?.();
    } finally {
      await closeAll(folders);
      await data?.close().catch(() => {});
      await root.close().catch(() => {});
    }
  }

  async #restoreDirectory(view, serverId, operationId, mount) {
    const root = await openDir(null, view);
    const handles = [root];
    try {
      if (await mountId(root) !== mount) throw fail('The data mount changed; restore was blocked.');
      let parent = root;
      for (const name of ['.manager', 'restores', serverId, operationId]) {
        const handle = await openDir(parent, name, { create: true, mount, privateDir: true });
        handles.push(handle);
        parent = handle;
      }
      return { root, directory: parent, handles };
    } catch (error) {
      await closeAll(handles);
      throw error;
    }
  }

  async #hashSnapshotFiles(directory, snapshot, label, mount) {
    const files = [];
    for (const entry of snapshot.entries) {
      const copied = await copyFile(directory, entry, null, false, this.#hooks);
      files.push({ name: copied.name, size: copied.size, sha256: copied.sha256 });
    }
    const after = await scan(directory, label, this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount);
    if (contentSignature(after) !== contentSignature(snapshot)) {
      throw fail(`The ${label} directory changed while its rollback snapshot was verified.`);
    }
    return files;
  }

  async #verifySnapshotFiles(directory, signature, files, label, mount) {
    const before = await scan(directory, label, this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount);
    if (contentSignature(before) !== signature || before.entries.length !== files.length) {
      throw fail(`The ${label} directory changed from its confirmed rollback snapshot.`, 'uncertain');
    }
    for (const expected of files) {
      const entry = before.entries.find((candidate) => candidate.name === expected.name);
      if (!entry || entry.size !== expected.size
        || (await copyFile(directory, entry, null, false, this.#hooks)).sha256 !== expected.sha256) {
        throw fail(`The ${label} file set or contents changed from its confirmed rollback snapshot.`, 'uncertain');
      }
    }
    const after = await scan(directory, label, this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount);
    if (contentSignature(after) !== signature) {
      throw fail(`The ${label} directory changed while its rollback snapshot was verified.`, 'uncertain');
    }
  }

  async previewRollback({ view, serverId, restoreOperation }) {
    const recovery = restoreOperation?.recovery;
    if (!recovery || recovery.serverId !== serverId || recovery.restoreOperationId !== restoreOperation.id
      || !/^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{16}$/.test(recovery.backupId)) {
      throw fail('No durable rollback record is available for this restore.');
    }
    const handles = [];
    let data;
    let backupContext;
    let protectedBackup;
    const live = [];
    const originals = [];
    try {
      const root = await openDir(null, view);
      handles.push(root);
      const mount = await mountId(root);
      const manager = await openDir(root, '.manager', { mount, privateDir: true });
      handles.push(manager);
      const restores = await openDir(manager, 'restores', { mount, privateDir: true });
      handles.push(restores);
      const server = await openDir(restores, serverId, { mount, privateDir: true });
      handles.push(server);
      const directory = await openDir(server, restoreOperation.id, { mount, privateDir: true });
      handles.push(directory);
      const originalDir = await openDir(directory, 'original', { mount, privateDir: true });
      handles.push(originalDir);
      const serverData = await openDir(root, recovery.child, { mount });
      data = serverData;
      handles.push(serverData);
      backupContext = await this.#open(view, serverId, false);
      if (!backupContext.directory || backupContext.mount !== mount) throw fail('The protected pre-change backup is unavailable.');
      protectedBackup = await this.#verifiedBackup(backupContext, recovery.backupId, serverId, {
        requireModList: false,
      });
      const expectedFiles = {
        saves: protectedBackup.manifest.saves,
        config: protectedBackup.manifest.config.files,
        mods: protectedBackup.manifest.mods.files,
      };
      const names = recoveryDirectories(recovery);
      if (!names) throw fail('The rollback recovery directory list is invalid.');
      for (const name of names) {
        const current = await openDir(data, name, { mount, optional: true });
        live.push(current);
        const original = await openDir(originalDir, name, { mount, optional: true });
        originals.push(original);
      }
      const snapshots = [];
      const currentState = [];
      let totalCurrentBytes = 0;
      for (let index = 0; index < live.length; index++) {
        const name = names[index];
        const expected = recovery.original[index];
        const current = live[index];
        const saved = originals[index];
        if (!current && !saved) throw fail(`Rollback state for ${name} is missing; no data was changed.`);
        const currentId = current ? await directoryIdentity(current) : null;
        const savedId = saved ? await directoryIdentity(saved) : null;
        const allowedCurrent = currentId === null || currentId === expected || currentId === recovery.staged[index];
        if (!allowedCurrent || (savedId !== null && savedId !== expected)
          || (currentId !== expected && savedId !== expected)) {
          throw fail(`The ${name} directory changed outside this restore; rollback is blocked.`);
        }
        let currentSignature = null;
        let currentEntries = [];
        let currentHashes = [];
        if (currentId === expected) {
          const currentScan = await scan(current, `rollback live ${name}`,
            this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount);
          currentSignature = contentSignature(currentScan);
          currentEntries = currentScan.entries;
          currentHashes = await this.#hashSnapshotFiles(current, currentScan, `rollback live ${name}`, mount);
          if (currentSignature !== recovery.originalSignature[index]) {
            throw fail(`The live original ${name} directory changed; rollback is blocked.`);
          }
          await this.#verifyDirectoryFiles(current, expectedFiles[name], name, mount);
        } else if (currentId === recovery.staged[index]) {
          const currentScan = await scan(current, `rollback live ${name}`,
            this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount);
          currentSignature = contentSignature(currentScan);
          currentEntries = currentScan.entries;
          currentHashes = await this.#hashSnapshotFiles(current, currentScan, `rollback live ${name}`, mount);
        }
        if (savedId === expected) {
          const savedSignature = contentSignature(await scan(saved, `rollback original ${name}`,
            this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount));
          if (savedSignature !== recovery.originalSignature[index]) {
            throw fail(`The saved original ${name} directory changed; rollback is blocked.`);
          }
          await this.#verifyDirectoryFiles(saved, expectedFiles[name], name, mount);
        }
        const totalBytes = currentEntries.reduce((sum, entry) => sum + entry.size, 0);
        if (!Number.isSafeInteger(totalBytes) || totalBytes > this.#limits.maxBytes) {
          throw fail(`The current ${name} directory exceeds the safe rollback snapshot limit.`);
        }
        totalCurrentBytes += totalBytes;
        if (!Number.isSafeInteger(totalCurrentBytes) || totalCurrentBytes > this.#limits.maxBytes) {
          throw fail('The current rollback state exceeds the safe snapshot limit.');
        }
        const state = currentId === expected ? 'original-already-restored'
          : currentId === recovery.staged[index]
            ? currentSignature === recovery.stagedSignature[index] ? 'restored-data-unchanged' : 'restored-data-changed'
            : 'live-directory-missing';
        currentState.push({
          name, state, fileCount: currentEntries.length, totalBytes,
          changedSinceRestore: state === 'restored-data-changed',
        });
        snapshots.push({
          name, currentId, currentSignature, savedId,
          currentHashes,
          currentEntries: currentEntries.map(({ name: fileName, key: fileKey, size, mtimeNs }) =>
            [fileName, fileKey, size, mtimeNs]),
        });
      }
      const fingerprint = createHash('sha256').update(JSON.stringify({ recovery, snapshots })).digest('hex');
      return {
        operationId: restoreOperation.id, backupId: recovery.backupId,
        fingerprint,
        currentState,
        [rollbackSnapshot]: snapshots,
      };
    } catch (error) {
      throw describe(error);
    } finally {
      await closeAll(live);
      await closeAll(originals);
      await closeAll(handles);
      await closeAll(protectedBackup?.folders ?? []);
      await protectedBackup?.directory?.close().catch(() => {});
      await closeAll(backupContext?.handles ?? []);
    }
  }

  async restore({ view, child, serverId, backupId, operationId, loadingMode, imageId, uploadId = null, expectedFingerprint, preChangeBackupId,
    isBundledMod = async () => false, recheck = async () => {}, onState = async () => {} }) {
    let input;
    let tx;
    let stage;
    let originalDir;
    const handles = [];
    let swapped = false;
    const names = ['saves', 'config', 'mods'];
    const identity = [];
    try {
      input = await this.#restoreInputs({ view, child, serverId, backupId, loadingMode, imageId, uploadId, isBundledMod });
      if (input.fingerprint !== expectedFingerprint) {
        throw fail('The backup, live data or upstream loading mode changed after preview; no live data was changed.');
      }
      tx = await this.#restoreDirectory(view, serverId, operationId, input.context.mount);
      handles.push(...tx.handles);
      const stateRoot = tx.directory;
      await mkdir(descriptorPath(stateRoot, 'stage'), { mode: 0o700 });
      await mkdir(descriptorPath(stateRoot, 'original'), { mode: 0o700 });
      await mkdir(descriptorPath(stateRoot, 'replaced'), { mode: 0o700 });
      stage = await openDir(stateRoot, 'stage', { mount: input.context.mount, privateDir: true });
      originalDir = await openDir(stateRoot, 'original', { mount: input.context.mount, privateDir: true });
      handles.push(stage, originalDir);
      const stagedFolders = {};
      for (const name of names) {
        await mkdir(descriptorPath(stage, name), { mode: 0o700 });
        stagedFolders[name] = await openDir(stage, name, { mount: input.context.mount, privateDir: true });
        handles.push(stagedFolders[name]);
      }
      await onState({ phase: 'staging', restoreOperationId: operationId, backupId, preChangeBackupId });

      const manifest = input.manifest;
      const filesByGroup = {
        saves: manifest.saves,
        config: manifest.config.files,
        mods: manifest.mods.copied,
      };
      const copies = {};
      const stagedMtimes = new Map();
      for (const group of names) copies[group] = [];
      const copiedNames = new Set(manifest.mods.copied.map((file) => file.name));
      for (const file of input.live.mods.entries) {
        if (copiedNames.has(file.name)) continue;
        const result = await copyFile(input.liveFolders[2], file, stagedFolders.mods, false, this.#hooks);
        const expected = manifest.mods.files.find((candidate) => candidate.name === file.name);
        if (!expected || result.sha256 !== expected.sha256) {
          throw fail(`Required mod file "${file.name}" changed while staging; no live data was changed.`);
        }
        copies.mods.push({ ...result, archive: 'not-checked' });
      }
      for (const group of names) {
        const source = input.saved.snapshots[group].folder;
        const files = filesByGroup[group];
        for (const file of files) {
          const replacement = group === 'saves' && input.upload && file.name === input.willLoad;
          const entry = replacement ? input.upload.entry
            : input.saved.snapshots[group].scanned.entries.find((candidate) => candidate.name === file.name);
          if (!entry) throw fail(`The backup ${group} file "${file.name}" is missing; no live data was changed.`);
          const result = await copyFile(replacement ? input.upload.directory : source, entry,
            stagedFolders[group], false, this.#hooks, file.name);
          result.name = file.name;
          if (result.sha256 !== file.sha256) throw fail(`The backup ${group} file "${file.name}" failed its hash check.`);
          if (group === 'saves' && file.mtimeNs !== undefined) {
            stagedMtimes.set(file.name,
              await this.#setTimestampAndSync(stagedFolders[group], file.name, file.mtimeNs));
          }
          copies[group].push({ ...result, archive: file.archive ?? 'not-checked' });
        }
      }
      for (const group of names) {
        for (const file of copies[group]) {
          const expected = group === 'mods'
            ? manifest.mods.files.find((candidate) => candidate.name === file.name)
            : filesByGroup[group].find((candidate) => candidate.name === file.name);
          await verifyCopy(stagedFolders[group], { ...file, sha256: expected.sha256 }, group === 'saves' && /\.zip$/i.test(file.name));
        }
        await stagedFolders[group].sync();
      }
      await stage.sync();
      const stagedSignatures = await Promise.all(names.map((name, index) =>
        scan(stagedFolders[name], `staged ${name}`, this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, input.context.mount)
          .then(contentSignature)));
      if (input.latestSaveOrder) {
        const stagedSaves = await scan(stagedFolders.saves, 'staged saves for latest-save verification',
          this.#limits.maxSaves, input.context.mount);
        verifyArchiveOrder(input.latestSaveOrder, stagedSaves.entries, input.willLoad);
      }
      input.stagedMtimes = stagedMtimes;

      const fresh = await this.#restoreInputs({ view, child, serverId, backupId, loadingMode, imageId, uploadId, isBundledMod });
      try {
        if (fresh.fingerprint !== expectedFingerprint) {
          throw fail('Live data or the selected backup changed during staging; the server remains untouched.');
        }
      } finally {
        await this.#closeRestoreInputs(fresh);
      }
      await recheck();

      for (let index = 0; index < names.length; index++) {
        identity.push(await directoryIdentity(input.liveFolders[index]));
      }
      const stagedIdentity = await Promise.all(names.map((name) => directoryIdentity(stagedFolders[name])));
      const recovery = {
        serverId, restoreOperationId: operationId, backupId: preChangeBackupId,
        targetBackupId: backupId, child,
        original: identity, staged: stagedIdentity,
        originalSignature: [input.live.saves, input.live.config, input.live.mods].map(contentSignature),
        stagedSignature: stagedSignatures,
        state: 'staged',
      };
      await onState({ phase: 'staged', recovery });
      for (let index = 0; index < names.length; index++) {
        const name = names[index];
        await recheck();
        const currentIdentity = await directoryIdentity(input.liveFolders[index]);
        const currentScan = await scan(input.liveFolders[index], `live ${name}`, this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, input.context.mount);
        if (currentIdentity !== identity[index] || contentSignature(currentScan) !== recovery.originalSignature[index]) {
          throw fail(`The live ${name} directory changed immediately before replacement; restore was stopped.`);
        }
        await onState({ phase: `moving-original-${name}`, recovery: { ...recovery, state: `moving-original-${name}` } });
        await rename(descriptorPath(input.data, name), descriptorPath(originalDir, name));
        swapped = true;
        await Promise.all([input.data.sync(), originalDir.sync()]);
        await this.#hooks?.afterRestoreRename?.(name, 'original-moved');
        const moved = await openDir(originalDir, name, { mount: input.context.mount });
        try {
          if (await directoryIdentity(moved) !== identity[index]
            || contentSignature(await scan(moved, `original ${name}`, this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, input.context.mount)) !== recovery.originalSignature[index]) {
            throw fail(`The original ${name} directory changed while it was moved; recovery is required.`, 'uncertain');
          }
        } finally { await moved.close(); }
        await recheck();
        await onState({ phase: `installing-${name}`, recovery: { ...recovery, state: `installing-${name}` } });
        if (contentSignature(await scan(stagedFolders[name], `staged ${name}`, this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, input.context.mount)) !== recovery.stagedSignature[index]) {
          throw fail(`The staged ${name} directory changed before installation; recovery is required.`, 'uncertain');
        }
        await rename(descriptorPath(stage, name), descriptorPath(input.data, name));
        await Promise.all([input.data.sync(), stage.sync()]);
        await this.#hooks?.afterRestoreRename?.(name, 'replacement-installed');
        const installed = await openDir(input.data, name, { mount: input.context.mount, privateDir: true });
        try {
          if (await directoryIdentity(installed) !== stagedIdentity[index]
            || contentSignature(await scan(installed, `installed ${name}`, this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, input.context.mount)) !== recovery.stagedSignature[index]) {
            throw fail(`The staged ${name} directory could not be verified after replacement; recovery is required.`, 'uncertain');
          }
        } finally { await installed.close(); }
        await onState({ phase: `installed-${name}`, recovery: { ...recovery, state: `installed-${name}` } });
      }
      await recheck();
      await this.#verifyInstalledData(view, child, input);
      await recheck();
      const verified = await this.#restoreInputs({ view, child, serverId, backupId, loadingMode, imageId, uploadId, isBundledMod });
      try {
        await this.#closeRestoreInputs(verified);
      } catch (error) {
        throw fail(`The restored data could not be verified after replacement; recovery is required (${error.message}).`, 'uncertain');
      }
      await onState({ phase: 'restore-applied', recovery: { ...recovery, state: 'applied' } });
      await recheck();
      return { backupId, preChangeBackupId, target: input.willLoad, stageBytes: input.stageBytes, recovery };
    } catch (error) {
      const result = describe(error);
      if (swapped && result.outcome === 'failed') {
        result.outcome = 'uncertain';
        result.message += ' Some directories may already have been replaced; all originals and staged data are preserved for explicit rollback.';
      } else if (tx && !swapped && result.outcome === 'failed') {
        result.message += ' Incomplete restore staging was preserved under .manager/restores and is not live data.';
      }
      throw result;
    } finally {
      await closeAll(handles);
      if (input) await this.#closeRestoreInputs(input);
      await closeAll(tx?.handles ?? []);
    }
  }

  async rollbackRestore({ view, serverId, restoreOperation, rollbackOperationId, expectedFingerprint, expectedSnapshot,
    recheck = async () => {}, onState = async () => {} }) {
    if (typeof expectedFingerprint !== 'string' || !Array.isArray(expectedSnapshot)) {
      throw fail('The confirmed rollback preview is missing its state snapshot.');
    }
    const recovery = restoreOperation.recovery;
    const names = recoveryDirectories(recovery);
    if (!names) throw fail('The rollback recovery directory list is invalid.');
    const root = await openDir(null, view);
    const handles = [root];
    let mount;
    let data;
    let originalDir;
    let replacedDir;
    let changed = false;
    try {
      mount = await mountId(root);
      const openChild = async (parent, name, create = false) => {
        const handle = await openDir(parent, name, { mount, create, privateDir: true });
        handles.push(handle);
        return handle;
      };
      const manager = await openChild(root, '.manager');
      const restores = await openChild(manager, 'restores');
      const server = await openChild(restores, serverId);
      const directory = await openChild(server, restoreOperation.id);
      originalDir = await openChild(directory, 'original');
      const replacedRoot = await openChild(directory, 'replaced', true);
      replacedDir = await openChild(replacedRoot, rollbackOperationId, true);
      data = await openDir(root, recovery.child, { mount });
      handles.push(data);
      await onState({ phase: 'rollback-verifying', rollbackOf: restoreOperation.id });
      if (expectedSnapshot.length !== names.length) {
        throw fail('The confirmed rollback preview does not match the recovery state.');
      }
      for (let index = 0; index < names.length; index++) {
        const name = names[index];
        const snapshot = expectedSnapshot[index];
        if (snapshot.name !== name) throw fail('The confirmed rollback preview directory order is invalid.');
        await recheck();
        const current = await openDir(data, name, { mount, optional: true });
        let original;
        try {
          original = await openDir(originalDir, name, { mount, optional: true });
          const currentId = current ? await directoryIdentity(current) : null;
          const originalId = original ? await directoryIdentity(original) : null;
          if (currentId !== snapshot.currentId || originalId !== snapshot.savedId) {
            throw fail(`The ${name} directory changed after rollback preview; no data was moved.`, 'uncertain');
          }
          if (current) await this.#verifySnapshotFiles(current, snapshot.currentSignature, snapshot.currentHashes,
            `rollback preflight ${name}`, mount);
          if (original && contentSignature(await scan(original, `rollback preflight original ${name}`,
            this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount)) !== recovery.originalSignature[index]) {
            throw fail(`The saved original ${name} directory changed after rollback preview; no data was moved.`, 'uncertain');
          }
        } finally {
          await current?.close().catch(() => {});
          await original?.close().catch(() => {});
        }
      }
      for (let index = 0; index < names.length; index++) {
        const name = names[index];
        const snapshot = expectedSnapshot[index];
        await recheck();
        const expected = recovery.original[index];
        let current;
        let original;
        let hasCurrent;
        try {
          current = await openDir(data, name, { mount, optional: true });
          original = await openDir(originalDir, name, { mount, optional: true });
          if (!current && !original) throw fail(`Rollback stopped safely: both live and recovery ${name} directories are missing.`, 'uncertain');
          const currentId = current ? await directoryIdentity(current) : null;
          const originalId = original ? await directoryIdentity(original) : null;
          hasCurrent = current !== null;
          if (currentId !== snapshot.currentId || originalId !== snapshot.savedId) {
            throw fail(`The ${name} directory changed after rollback preview; rollback stopped safely.`, 'uncertain');
          }
          if (currentId === expected) {
            if (contentSignature(await scan(current, `rollback original ${name}`,
              this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount))
              !== recovery.originalSignature[index]) {
              throw fail(`The live original ${name} directory changed after rollback preview; rollback stopped safely.`, 'uncertain');
            }
            await this.#verifySnapshotFiles(current, snapshot.currentSignature, snapshot.currentHashes,
              `rollback original ${name}`, mount);
            continue;
          }
          if ((currentId !== null && currentId !== recovery.staged[index]) || originalId !== expected) {
            throw fail(`Rollback stopped safely: ${name} changed outside the restore and its original directory is not available.`, 'uncertain');
          }
          if (current) await this.#verifySnapshotFiles(current, snapshot.currentSignature, snapshot.currentHashes,
            `rollback preserved live ${name}`, mount);
          if (contentSignature(await scan(original, `rollback original ${name}`,
            this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount))
            !== recovery.originalSignature[index]) {
            throw fail(`The saved original ${name} directory changed after rollback preview; rollback stopped safely.`, 'uncertain');
          }
        } finally {
          await current?.close().catch(() => {});
          await original?.close().catch(() => {});
        }
        await onState({ phase: `rollback-${name}-preserving-current`, rollbackOf: restoreOperation.id, changed: true });
        if (hasCurrent) {
          await rename(descriptorPath(data, name), descriptorPath(replacedDir, name));
          changed = true;
          await Promise.all([data.sync(), replacedDir.sync()]);
          const preserved = await openDir(replacedDir, name, { mount });
          try {
            if (await directoryIdentity(preserved) !== snapshot.currentId) {
              throw fail(`The current ${name} directory could not be verified in rollback recovery; it remains preserved.`, 'uncertain');
            }
            await this.#verifySnapshotFiles(preserved, snapshot.currentSignature, snapshot.currentHashes,
              `preserved pre-rollback ${name}`, mount);
          } finally {
            await preserved.close();
          }
          await this.#hooks?.afterRollbackRename?.(name, 'current-preserved');
          await onState({ phase: `rollback-${name}-current-preserved`, rollbackOf: restoreOperation.id, changed: true });
        }
        await onState({ phase: `rollback-${name}-restoring-original`, rollbackOf: restoreOperation.id, changed: true });
        await rename(descriptorPath(originalDir, name), descriptorPath(data, name));
        changed = true;
        await Promise.all([data.sync(), originalDir.sync(), replacedDir.sync()]);
        const restored = await openDir(data, name, { mount });
        try {
          if (await directoryIdentity(restored) !== expected
            || contentSignature(await scan(restored, `restored original ${name}`,
              this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount)) !== recovery.originalSignature[index]) {
            throw fail(`The original ${name} directory could not be verified after rollback; recovery data remains preserved.`, 'uncertain');
          }
        } finally {
          await restored.close();
        }
      }
      for (let index = 0; index < names.length; index++) {
        await recheck();
        const name = names[index];
        const liveOriginal = await openDir(data, name, { mount });
        const identity = await directoryIdentity(liveOriginal);
        const signature = contentSignature(await scan(liveOriginal, `final rollback verification ${name}`,
          this.#limits.maxSaves + this.#limits.maxConfigFiles + this.#limits.maxModEntries, mount));
        await liveOriginal.close();
        if (identity !== recovery.original[index] || signature !== recovery.originalSignature[index]) {
          throw fail(`The restored original ${name} directory changed before rollback completed; all recovery directories remain preserved.`, 'uncertain');
        }
        const snapshot = expectedSnapshot[index];
        if (snapshot.currentId === recovery.staged[index]) {
          const preserved = await openDir(replacedDir, name, { mount, optional: true });
          if (!preserved) throw fail(`The pre-rollback ${name} directory is missing from recovery; rollback cannot be verified.`, 'uncertain');
          try {
            if (await directoryIdentity(preserved) !== snapshot.currentId) {
              throw fail(`The preserved pre-rollback ${name} directory changed before rollback completed.`, 'uncertain');
            }
            await this.#verifySnapshotFiles(preserved, snapshot.currentSignature, snapshot.currentHashes,
              `final preserved rollback verification ${name}`, mount);
          } finally {
            await preserved.close();
          }
        }
      }
      await onState({ phase: 'rollback-verified', rollbackOf: restoreOperation.id, changed });
      return { changed, backupId: recovery.backupId, previewFingerprint: expectedFingerprint,
        preservedCurrent: expectedSnapshot.filter((snapshot) => snapshot.currentId === recovery.staged[names.indexOf(snapshot.name)])
          .map((snapshot) => snapshot.name) };
    } catch (error) {
      const result = describe(error);
      if (changed && result.outcome === 'failed') {
        result.outcome = 'uncertain';
        result.message += ' Partial rollback state and every moved directory are preserved for explicit recovery.';
      }
      throw result;
    } finally {
      await closeAll(handles);
    }
  }

  // Reopens every path from the root and requires the same directories (and the same optional absences)
  // as the pinned handles, so a renamed or newly created directory cannot hide behind old descriptors.
  async #revalidate({ view, child, serverId, mount, original, scanLimits, allowEmptySaves = false }) {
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
      for (const [name, label, max, required] of [['saves', 'saves', scanLimits.maxSaves, !allowEmptySaves],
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
  async create({ view, child, serverId, backupId, metadata, recheck, onPhase = () => {}, allowEmptySaves = false }) {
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
      const saves = await openDir(data, 'saves', { mount, optional: allowEmptySaves });
      if (saves) track(saves);
      const config = await openDir(data, 'config', { mount, optional: true });
      if (config) track(config);
      const mods = await openDir(data, 'mods', { mount, optional: true });
      if (mods) track(mods);

      onPhase('scanning', 'Scanning saves, configuration and mod metadata.');
      const limits = this.#limits;
      const scanAll = async () => ({
        saves: saves ? await scan(saves, 'saves', limits.maxSaves, mount) : null,
        config: config ? await scan(config, 'config', limits.maxConfigFiles, mount) : null,
        mods: mods ? await scan(mods, 'mods', limits.maxModEntries, mount) : null,
      });
      const sources = await scanAll();
      const saveEntries = sources.saves?.entries ?? [];
      const hasSaveArchive = saveEntries.some((entry) => /\.zip$/i.test(entry.name));
      if (!hasSaveArchive && !allowEmptySaves) {
        throw fail('The saves directory contains no save archive to back up.');
      }
      const modCopies = (sources.mods?.entries ?? []).filter((entry) => smallModFiles.has(entry.name));
      if ([...(sources.config?.entries ?? []), ...modCopies].some((entry) => entry.size > limits.smallFileBytes)) {
        throw fail('A configuration or mod settings file is too large to back up safely.');
      }
      const copies = [
        ...saveEntries.map((entry) => ['saves', saves, entry]),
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
        throw fail(`This server already has ${limits.maxBackups} backup entries; run backup retention or remove old ones manually.`);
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
        protected: metadata.protected === true,
        ...(allowEmptySaves && !hasSaveArchive ? { allowEmptySaves: true } : {}),
        consistency: 'offline-container-exited-before-and-after-copy',
        source: metadata.source,
        saves: results.saves.map(({ name, size, sha256, archive }) => ({
          name, size, sha256, archive,
          mtimeNs: saveEntries.find((entry) => entry.name === name).mtimeNs,
        })),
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
          ...(!hasSaveArchive ? ['No save archive existed at backup time; this backup records configuration and mod metadata only.'] : []),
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
      const fresh = await this.#revalidate({
        view, child, serverId, mount, original: { root: context.root, backupDir, data, saves, config, mods }, scanLimits: limits, allowEmptySaves,
      });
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

  async #configApplyInputs({ view, child, serverId, targetFile, template, overrides, imageId, factorioVersion, profileFingerprint }) {
    if (!supportedConfigFiles.includes(targetFile)) {
      throw fail(`Unsupported target config file "${targetFile}".`);
    }
    const validOverrides = validateOverrides(overrides);
    const root = await openDir(null, view);
    const handles = [root];
    try {
      const rootStat = await root.stat();
      if (rootStat.uid !== process.geteuid() || (rootStat.mode & 0o077)) {
        throw fail('The dedicated data view permissions changed; configuration update was blocked.');
      }
      const mount = await mountId(root);
      const data = await openDir(root, child, { mount });
      handles.push(data);
      if ((await data.stat()).uid !== process.geteuid()) {
        throw fail('The server data directory ownership changed; configuration update was blocked.');
      }
      const configDir = await openDir(data, 'config', { mount });
      handles.push(configDir);
      const liveConfigScan = await scan(configDir, 'live configuration', this.#limits.maxConfigFiles, mount);
      if (liveConfigScan.entries.some((entry) => entry.size > this.#limits.smallFileBytes)) {
        throw fail('A live configuration file exceeds the safe size limit; configuration update was blocked.');
      }

      const targetEntry = liveConfigScan.entries.find((entry) => entry.name === targetFile) ?? null;
      let liveConfig = null;
      let liveFileSha256 = null;
      if (targetEntry) {
        if (targetEntry.size > 256 * 1024) {
          throw fail(`The live ${targetFile} exceeds the 256 KiB JSON config limit; configuration update was blocked.`);
        }
        const read = await copyFile(configDir, targetEntry, null, true, this.#hooks);
        liveFileSha256 = read.sha256;
        try {
          liveConfig = JSON.parse(read.content.toString('utf8'));
        } catch {
          throw fail(`The live ${targetFile} is not valid JSON; configuration update was blocked.`);
        }
        if (!liveConfig || typeof liveConfig !== 'object' || Array.isArray(liveConfig)) {
          throw fail(`The live ${targetFile} is not a JSON object; configuration update was blocked.`);
        }
      }

      const rendered = renderConfigWithPreservedSecrets(template, validOverrides, liveConfig);
      const renderedBytes = Buffer.byteLength(rendered.renderedText, 'utf8');
      if (renderedBytes > this.#limits.smallFileBytes) {
        throw fail(`The rendered ${targetFile} exceeds the safe size limit.`);
      }

      const preservedEntries = liveConfigScan.entries.filter((entry) => entry.name !== targetFile);
      const stageBytes = preservedEntries.reduce((sum, entry) => sum + entry.size, 0) + renderedBytes;
      if (!Number.isSafeInteger(stageBytes) || stageBytes > this.#limits.maxBytes) {
        throw fail(`Configuration staging exceeds the ${this.#limits.maxBytes}-byte staging limit.`);
      }
      const space = await this.#statfs(descriptorPath(root));
      const free = Number(space.bavail) * Number(space.bsize);
      if (!Number.isFinite(free) || free < stageBytes + this.#limits.reserveBytes + MiB) {
        throw fail(`Insufficient free space to stage configuration (${stageBytes} bytes plus the configured reserve are required).`);
      }

      const freshData = await openDir(root, child, { mount });
      try {
        if (!await sameDirectory(data, freshData)) {
          throw fail('The server data directory changed during configuration preview.');
        }
        const freshConfig = await openDir(freshData, 'config', { mount });
        try {
          if (!await sameDirectory(configDir, freshConfig)
            || (await scan(freshConfig, 'live configuration recheck', this.#limits.maxConfigFiles, mount)).signature !== liveConfigScan.signature) {
            throw fail('The live configuration directory changed during configuration preview.');
          }
        } finally {
          await freshConfig.close();
        }
      } finally {
        await freshData.close();
      }

      const overridesSha256 = createHash('sha256').update(JSON.stringify(validOverrides), 'utf8').digest('hex');
      const fingerprint = createHash('sha256').update(JSON.stringify({
        serverId,
        imageId,
        factorioVersion,
        profileFingerprint,
        targetFile,
        templateId: template.id,
        templateSha256: template.contentSha256,
        overridesSha256,
        configSignature: liveConfigScan.signature,
        liveFileSha256,
        renderedSha256: rendered.renderedSha256,
      })).digest('hex');

      const notes = [
        'Applying configuration requires a stopped server, creates a protected pre-change backup, and keeps the server stopped afterwards.',
        'Server-specific identity (server-id.json), player lists (server-adminlist.json, server-banlist.json, server-whitelist.json), rconpw, and existing live secret fields are preserved untouched.',
      ];
      if (targetFile === 'map-gen-settings.json' || targetFile === 'map-settings.json') {
        notes.push(`Changes to ${targetFile} affect newly generated worlds and do not retroactively modify existing saves.`);
      } else {
        notes.push('Changes to server-settings.json take effect on the next explicit server start.');
      }

      return {
        root,
        mount,
        data,
        configDir,
        handles,
        liveConfigScan,
        preservedEntries,
        targetEntry,
        rendered,
        renderedBytes,
        stageBytes,
        preservedConfigFiles: preservedEntries.map((entry) => entry.name),
        notes,
        fingerprint,
      };
    } catch (error) {
      await closeAll(handles);
      throw error;
    }
  }

  async readLiveConfig({ view, child, targetFile }) {
    if (!supportedConfigFiles.includes(targetFile)) {
      throw fail(`Unsupported target config file "${targetFile}".`);
    }
    const root = await openDir(null, view);
    const handles = [root];
    try {
      const rootStat = await root.stat();
      if (rootStat.uid !== process.geteuid() || (rootStat.mode & 0o077)) {
        throw fail('The dedicated data view permissions changed; configuration read was blocked.');
      }
      const mount = await mountId(root);
      const data = await openDir(root, child, { mount });
      handles.push(data);
      if ((await data.stat()).uid !== process.geteuid()) {
        throw fail('The server data directory ownership changed; configuration read was blocked.');
      }
      const configDir = await openDir(data, 'config', { mount });
      handles.push(configDir);
      const liveConfigScan = await scan(configDir, 'live configuration', this.#limits.maxConfigFiles, mount);
      if (liveConfigScan.entries.some((entry) => entry.size > this.#limits.smallFileBytes)) {
        throw fail('A live configuration file exceeds the safe size limit; configuration read was blocked.');
      }
      const targetEntry = liveConfigScan.entries.find((entry) => entry.name === targetFile) ?? null;
      if (!targetEntry) {
        return { exists: false, content: null, redactedContent: null, redactedSecretFields: [], sha256: null };
      }
      if (targetEntry.size > 256 * 1024) {
        throw fail(`The live ${targetFile} exceeds the 256 KiB JSON config limit; configuration read was blocked.`);
      }
      const read = await copyFile(configDir, targetEntry, null, true, this.#hooks);
      let liveConfig;
      try {
        liveConfig = JSON.parse(read.content.toString('utf8'));
      } catch {
        throw fail(`The live ${targetFile} is not valid JSON; configuration read was blocked.`);
      }
      if (!liveConfig || typeof liveConfig !== 'object' || Array.isArray(liveConfig)) {
        throw fail(`The live ${targetFile} is not a JSON object; configuration read was blocked.`);
      }
      const { cleaned, stripped } = stripAllSecrets(liveConfig);
      stripped.sort();
      const redactedContent = redactSecrets(liveConfig);
      const result = {
        exists: true,
        content: cleaned,
        redactedContent,
        redactedSecretFields: stripped,
        sha256: read.sha256,
      };
      if (targetFile === 'server-settings.json') {
        result.credentialsStatus = credentialsStatusFromConfig(liveConfig);
      }
      return result;
    } finally {
      await closeAll(handles);
    }
  }

  async readPlayerLists({ view, child }) {
    const root = await openDir(null, view);
    const handles = [root];
    try {
      const rootStat = await root.stat();
      if (rootStat.uid !== process.geteuid() || (rootStat.mode & 0o077)) {
        throw fail('The dedicated data view permissions changed; player lists read was blocked.');
      }
      const mount = await mountId(root);
      const data = await openDir(root, child, { mount });
      handles.push(data);
      if ((await data.stat()).uid !== process.geteuid()) {
        throw fail('The server data directory ownership changed; player lists read was blocked.');
      }
      const configDir = await openDir(data, 'config', { mount });
      handles.push(configDir);
      const liveConfigScan = await scan(configDir, 'live configuration', this.#limits.maxConfigFiles, mount);
      if (liveConfigScan.entries.some((entry) => entry.size > this.#limits.smallFileBytes)) {
        throw fail('A live configuration file exceeds the safe size limit; player lists read was blocked.');
      }
      const result = {};
      for (const [key, fileName] of Object.entries(playerListFiles)) {
        const entry = liveConfigScan.entries.find((item) => item.name === fileName) ?? null;
        if (!entry) {
          result[key] = { exists: false, entries: [] };
          continue;
        }
        if (entry.size > 256 * 1024) {
          throw fail(`The live ${fileName} exceeds the 256 KiB JSON config limit; player lists read was blocked.`);
        }
        const read = await copyFile(configDir, entry, null, true, this.#hooks);
        const entries = parsePlayerListContent(read.content.toString('utf8'), fileName);
        result[key] = { exists: true, entries };
      }
      return result;
    } catch (error) {
      if (error.name === 'ConfigTemplateError') throw error;
      throw describe(error);
    } finally {
      await closeAll(handles);
    }
  }

  async previewConfigApply(options) {
    let input;
    try {
      input = await this.#configApplyInputs(options);
      return {
        targetFile: options.targetFile,
        templateId: options.template.id,
        templateName: options.template.name,
        factorioVersion: options.template.factorioVersion,
        fileExisted: Boolean(input.targetEntry),
        changes: input.rendered.changes,
        unchangedCount: input.rendered.unchangedCount,
        hasChanges: input.rendered.hasChanges,
        preservedSecretFields: input.rendered.preservedSecretFields,
        preservedConfigFiles: input.preservedConfigFiles,
        stageBytes: input.stageBytes,
        notes: input.notes,
        fingerprint: input.fingerprint,
        [configApplyPlan]: {
          renderedText: input.rendered.renderedText,
          renderedSha256: input.rendered.renderedSha256,
          configSignature: input.liveConfigScan.signature,
        },
      };
    } catch (error) {
      if (error.name === 'ConfigTemplateError') throw error;
      throw describe(error);
    } finally {
      if (input) await closeAll(input.handles);
    }
  }

  async applyConfig({
    view, child, serverId, operationId, targetFile, template, overrides, imageId, factorioVersion, profileFingerprint,
    expectedFingerprint, preChangeBackupId, recheck = async () => {}, onState = async () => {},
  }) {
    let input;
    let tx;
    const handles = [];
    let swapped = false;
    try {
      input = await this.#configApplyInputs({
        view, child, serverId, targetFile, template, overrides, imageId, factorioVersion, profileFingerprint,
      });
      if (input.fingerprint !== expectedFingerprint) {
        throw fail('The live configuration, template or overrides changed after preview; no live data was changed.');
      }
      tx = await this.#restoreDirectory(view, serverId, operationId, input.mount);
      handles.push(...tx.handles);
      const stateRoot = tx.directory;
      await mkdir(descriptorPath(stateRoot, 'stage'), { mode: 0o700 });
      await mkdir(descriptorPath(stateRoot, 'original'), { mode: 0o700 });
      await mkdir(descriptorPath(stateRoot, 'replaced'), { mode: 0o700 });
      const stage = await openDir(stateRoot, 'stage', { mount: input.mount, privateDir: true });
      const originalDir = await openDir(stateRoot, 'original', { mount: input.mount, privateDir: true });
      handles.push(stage, originalDir);
      await mkdir(descriptorPath(stage, 'config'), { mode: 0o700 });
      const stagedConfig = await openDir(stage, 'config', { mount: input.mount, privateDir: true });
      handles.push(stagedConfig);

      await onState({ phase: 'staging', restoreOperationId: operationId, backupId: preChangeBackupId, preChangeBackupId });

      const expectedStaged = [];
      for (const entry of input.preservedEntries) {
        const copied = await copyFile(input.configDir, entry, stagedConfig, false, this.#hooks);
        expectedStaged.push({ name: copied.name, size: copied.size, sha256: copied.sha256 });
      }
      const renderedBuffer = Buffer.from(input.rendered.renderedText, 'utf8');
      let writer;
      try {
        writer = await open(descriptorPath(stagedConfig, targetFile), createFlags, 0o600);
        for (let written = 0; written < renderedBuffer.length;) {
          written += (await writer.write(renderedBuffer, written, renderedBuffer.length - written)).bytesWritten;
        }
        await writer.sync();
        await writer.close();
        writer = undefined;
      } finally {
        await writer?.close().catch(() => {});
      }
      expectedStaged.push({
        name: targetFile,
        size: renderedBuffer.length,
        sha256: input.rendered.renderedSha256,
      });
      expectedStaged.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      for (const file of expectedStaged) {
        await verifyCopy(stagedConfig, file, false);
      }
      await stagedConfig.sync();
      await stage.sync();

      const stagedScan = await scan(stagedConfig, 'staged configuration', this.#limits.maxConfigFiles, input.mount);
      const stagedContentSig = contentSignature(stagedScan);

      const fresh = await this.#configApplyInputs({
        view, child, serverId, targetFile, template, overrides, imageId, factorioVersion, profileFingerprint,
      });
      try {
        if (fresh.fingerprint !== expectedFingerprint) {
          throw fail('The live configuration changed during staging; no live data was changed.');
        }
      } finally {
        await closeAll(fresh.handles);
      }
      await recheck();

      const liveIdentity = await directoryIdentity(input.configDir);
      const stagedIdentity = await directoryIdentity(stagedConfig);
      const liveContentSig = contentSignature(input.liveConfigScan);
      const recovery = {
        serverId,
        restoreOperationId: operationId,
        backupId: preChangeBackupId,
        targetBackupId: preChangeBackupId,
        child,
        directories: ['config'],
        original: [liveIdentity],
        staged: [stagedIdentity],
        originalSignature: [liveContentSig],
        stagedSignature: [stagedContentSig],
        state: 'staged',
      };
      await onState({ phase: 'staged', recovery });

      await recheck();
      const currentIdentity = await directoryIdentity(input.configDir);
      const currentScan = await scan(input.configDir, 'live configuration', this.#limits.maxConfigFiles, input.mount);
      if (currentIdentity !== liveIdentity || contentSignature(currentScan) !== liveContentSig) {
        throw fail('The live configuration directory changed immediately before replacement; apply was stopped.');
      }

      await onState({ phase: 'moving-original-config', recovery: { ...recovery, state: 'moving-original-config' } });
      await rename(descriptorPath(input.data, 'config'), descriptorPath(originalDir, 'config'));
      swapped = true;
      await Promise.all([input.data.sync(), originalDir.sync()]);
      await this.#hooks?.afterRestoreRename?.('config', 'original-moved');

      const moved = await openDir(originalDir, 'config', { mount: input.mount });
      try {
        if (await directoryIdentity(moved) !== liveIdentity
          || contentSignature(await scan(moved, 'original configuration', this.#limits.maxConfigFiles, input.mount)) !== liveContentSig) {
          throw fail('The original configuration directory changed while it was moved; recovery is required.', 'uncertain');
        }
      } finally {
        await moved.close();
      }

      await recheck();
      await onState({ phase: 'installing-config', recovery: { ...recovery, state: 'installing-config' } });
      if (contentSignature(await scan(stagedConfig, 'staged configuration', this.#limits.maxConfigFiles, input.mount)) !== stagedContentSig) {
        throw fail('The staged configuration directory changed before installation; recovery is required.', 'uncertain');
      }
      await rename(descriptorPath(stage, 'config'), descriptorPath(input.data, 'config'));
      await Promise.all([input.data.sync(), stage.sync()]);
      await this.#hooks?.afterRestoreRename?.('config', 'replacement-installed');

      const installed = await openDir(input.data, 'config', { mount: input.mount, privateDir: true });
      try {
        const installedScan = await scan(installed, 'installed configuration', this.#limits.maxConfigFiles, input.mount);
        if (await directoryIdentity(installed) !== stagedIdentity || contentSignature(installedScan) !== stagedContentSig) {
          throw fail('The installed configuration directory could not be verified after replacement; recovery is required.', 'uncertain');
        }
        for (const file of expectedStaged) {
          await verifyCopy(installed, file, false);
        }
      } finally {
        await installed.close();
      }

      await recheck();
      await onState({ phase: 'config-applied', recovery: { ...recovery, state: 'applied' } });
      await recheck();

      return {
        targetFile,
        preChangeBackupId,
        preservedSecretFields: input.rendered.preservedSecretFields,
        preservedConfigFiles: input.preservedConfigFiles,
        changeCount: input.rendered.changes.length,
        recovery,
      };
    } catch (error) {
      if (error.name === 'ConfigTemplateError') throw error;
      const result = describe(error);
      if (swapped && result.outcome === 'failed') {
        result.outcome = 'uncertain';
        result.message += ' The configuration directory may already have been moved; originals and staged data are preserved for explicit rollback.';
      } else if (tx && !swapped && result.outcome === 'failed') {
        result.message += ' Incomplete staging was preserved under .manager/restores and is not live data.';
      }
      throw result;
    } finally {
      await closeAll(handles);
      if (input) await closeAll(input.handles);
      await closeAll(tx?.handles ?? []);
    }
  }

  async #stageAndSwapConfig({
    view, child, serverId, operationId, preChangeBackupId, prepareFiles, recheck = async () => {}, onState = async () => {},
  }) {
    const handles = [];
    let tx;
    let swapped = false;
    try {
      const root = await openDir(null, view);
      handles.push(root);
      const rootStat = await root.stat();
      if (rootStat.uid !== process.geteuid() || (rootStat.mode & 0o077)) {
        throw fail('The dedicated data view permissions changed; configuration update was blocked.');
      }
      const mount = await mountId(root);
      const data = await openDir(root, child, { mount });
      handles.push(data);
      if ((await data.stat()).uid !== process.geteuid()) {
        throw fail('The server data directory ownership changed; configuration update was blocked.');
      }
      const configDir = await openDir(data, 'config', { mount });
      handles.push(configDir);
      const liveConfigScan = await scan(configDir, 'live configuration', this.#limits.maxConfigFiles, mount);
      if (liveConfigScan.entries.some((entry) => entry.size > this.#limits.smallFileBytes)) {
        throw fail('A live configuration file exceeds the safe size limit; configuration update was blocked.');
      }

      const filesToWrite = await prepareFiles({ configDir, liveConfigScan });
      const writeNames = new Set(filesToWrite.map((file) => file.name));
      const preservedEntries = liveConfigScan.entries.filter((entry) => !writeNames.has(entry.name));
      const writeBytes = filesToWrite.reduce((sum, file) => sum + file.buffer.length, 0);
      for (const file of filesToWrite) {
        if (file.buffer.length > this.#limits.smallFileBytes) {
          throw fail(`The updated ${file.name} exceeds the safe size limit.`);
        }
      }
      const stageBytes = preservedEntries.reduce((sum, entry) => sum + entry.size, 0) + writeBytes;
      if (!Number.isSafeInteger(stageBytes) || stageBytes > this.#limits.maxBytes) {
        throw fail(`Configuration staging exceeds the ${this.#limits.maxBytes}-byte staging limit.`);
      }
      const space = await this.#statfs(descriptorPath(root));
      const free = Number(space.bavail) * Number(space.bsize);
      if (!Number.isFinite(free) || free < stageBytes + this.#limits.reserveBytes + MiB) {
        throw fail(`Insufficient free space to stage configuration (${stageBytes} bytes plus the configured reserve are required).`);
      }

      tx = await this.#restoreDirectory(view, serverId, operationId, mount);
      handles.push(...tx.handles);
      const stateRoot = tx.directory;
      await mkdir(descriptorPath(stateRoot, 'stage'), { mode: 0o700 });
      await mkdir(descriptorPath(stateRoot, 'original'), { mode: 0o700 });
      await mkdir(descriptorPath(stateRoot, 'replaced'), { mode: 0o700 });
      const stage = await openDir(stateRoot, 'stage', { mount, privateDir: true });
      const originalDir = await openDir(stateRoot, 'original', { mount, privateDir: true });
      handles.push(stage, originalDir);
      await mkdir(descriptorPath(stage, 'config'), { mode: 0o700 });
      const stagedConfig = await openDir(stage, 'config', { mount, privateDir: true });
      handles.push(stagedConfig);

      await onState({ phase: 'staging', restoreOperationId: operationId, backupId: preChangeBackupId, preChangeBackupId });

      const expectedStaged = [];
      for (const entry of preservedEntries) {
        const copied = await copyFile(configDir, entry, stagedConfig, false, this.#hooks);
        expectedStaged.push({ name: copied.name, size: copied.size, sha256: copied.sha256 });
      }
      for (const file of filesToWrite) {
        let writer;
        try {
          writer = await open(descriptorPath(stagedConfig, file.name), createFlags, 0o600);
          for (let written = 0; written < file.buffer.length;) {
            written += (await writer.write(file.buffer, written, file.buffer.length - written)).bytesWritten;
          }
          await writer.sync();
          await writer.close();
          writer = undefined;
        } finally {
          await writer?.close().catch(() => {});
        }
        expectedStaged.push({
          name: file.name,
          size: file.buffer.length,
          sha256: file.sha256,
        });
      }
      expectedStaged.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      for (const file of expectedStaged) {
        await verifyCopy(stagedConfig, file, false);
      }
      await stagedConfig.sync();
      await stage.sync();

      const stagedScan = await scan(stagedConfig, 'staged configuration', this.#limits.maxConfigFiles, mount);
      const stagedContentSig = contentSignature(stagedScan);

      await recheck();

      const liveIdentity = await directoryIdentity(configDir);
      const stagedIdentity = await directoryIdentity(stagedConfig);
      const liveContentSig = contentSignature(liveConfigScan);
      const recovery = {
        serverId,
        restoreOperationId: operationId,
        backupId: preChangeBackupId,
        targetBackupId: preChangeBackupId,
        child,
        directories: ['config'],
        original: [liveIdentity],
        staged: [stagedIdentity],
        originalSignature: [liveContentSig],
        stagedSignature: [stagedContentSig],
        state: 'staged',
      };
      await onState({ phase: 'staged', recovery });

      await recheck();
      const currentIdentity = await directoryIdentity(configDir);
      const currentScan = await scan(configDir, 'live configuration', this.#limits.maxConfigFiles, mount);
      if (currentIdentity !== liveIdentity || contentSignature(currentScan) !== liveContentSig) {
        throw fail('The live configuration directory changed immediately before replacement; update was stopped.');
      }

      await onState({ phase: 'moving-original-config', recovery: { ...recovery, state: 'moving-original-config' } });
      await rename(descriptorPath(data, 'config'), descriptorPath(originalDir, 'config'));
      swapped = true;
      await Promise.all([data.sync(), originalDir.sync()]);
      await this.#hooks?.afterRestoreRename?.('config', 'original-moved');

      const moved = await openDir(originalDir, 'config', { mount });
      try {
        if (await directoryIdentity(moved) !== liveIdentity
          || contentSignature(await scan(moved, 'original configuration', this.#limits.maxConfigFiles, mount)) !== liveContentSig) {
          throw fail('The original configuration directory changed while it was moved; recovery is required.', 'uncertain');
        }
      } finally {
        await moved.close();
      }

      await recheck();
      await onState({ phase: 'installing-config', recovery: { ...recovery, state: 'installing-config' } });
      if (contentSignature(await scan(stagedConfig, 'staged configuration', this.#limits.maxConfigFiles, mount)) !== stagedContentSig) {
        throw fail('The staged configuration directory changed before installation; recovery is required.', 'uncertain');
      }
      await rename(descriptorPath(stage, 'config'), descriptorPath(data, 'config'));
      await Promise.all([data.sync(), stage.sync()]);
      await this.#hooks?.afterRestoreRename?.('config', 'replacement-installed');

      const installed = await openDir(data, 'config', { mount, privateDir: true });
      try {
        const installedScan = await scan(installed, 'installed configuration', this.#limits.maxConfigFiles, mount);
        if (await directoryIdentity(installed) !== stagedIdentity || contentSignature(installedScan) !== stagedContentSig) {
          throw fail('The installed configuration directory could not be verified after replacement; recovery is required.', 'uncertain');
        }
        for (const file of expectedStaged) {
          await verifyCopy(installed, file, false);
        }
      } finally {
        await installed.close();
      }

      await recheck();
      await onState({ phase: 'config-applied', recovery: { ...recovery, state: 'applied' } });
      await recheck();

      return {
        preChangeBackupId,
        preservedConfigFiles: preservedEntries.map((entry) => entry.name),
        recovery,
      };
    } catch (error) {
      if (error.name === 'ConfigTemplateError') throw error;
      const result = describe(error);
      if (swapped && result.outcome === 'failed') {
        result.outcome = 'uncertain';
        result.message += ' The configuration directory may already have been moved; originals and staged data are preserved for explicit rollback.';
      } else if (tx && !swapped && result.outcome === 'failed') {
        result.message += ' Incomplete staging was preserved under .manager/restores and is not live data.';
      }
      throw result;
    } finally {
      await closeAll(handles);
    }
  }

  async updatePlayerLists({
    view, child, serverId, operationId, lists, preChangeBackupId, recheck = async () => {}, onState = async () => {},
  }) {
    const validated = validatePlayerListsInput(lists);
    const result = await this.#stageAndSwapConfig({
      view,
      child,
      serverId,
      operationId,
      preChangeBackupId,
      recheck,
      onState,
      prepareFiles: async () => {
        const files = [];
        for (const [key, fileName] of Object.entries(playerListFiles)) {
          const text = `${JSON.stringify(validated[key], null, 2)}\n`;
          const buffer = Buffer.from(text, 'utf8');
          const sha256 = createHash('sha256').update(buffer).digest('hex');
          files.push({ name: fileName, buffer, sha256 });
        }
        return files;
      },
    });
    return {
      ...result,
      counts: {
        whitelist: validated.whitelist.length,
        adminlist: validated.adminlist.length,
        banlist: validated.banlist.length,
      },
    };
  }

  async updateCredentials({
    view, child, serverId, operationId, credentials, preChangeBackupId, recheck = async () => {}, onState = async () => {},
  }) {
    const { credentials: validated, updatedFields } = validateCredentialsInput(credentials);
    const result = await this.#stageAndSwapConfig({
      view,
      child,
      serverId,
      operationId,
      preChangeBackupId,
      recheck,
      onState,
      prepareFiles: async ({ configDir, liveConfigScan }) => {
        const targetEntry = liveConfigScan.entries.find((entry) => entry.name === 'server-settings.json') ?? null;
        if (!targetEntry) {
          throw new BackupError(
            'Cannot update credentials because server-settings.json does not exist in /factorio/config.',
            'failed',
            404,
          );
        }
        if (targetEntry.size > 256 * 1024) {
          throw fail('The live server-settings.json exceeds the 256 KiB JSON config limit; credential update was blocked.');
        }
        const read = await copyFile(configDir, targetEntry, null, true, this.#hooks);
        let liveConfig;
        try {
          liveConfig = JSON.parse(read.content.toString('utf8'));
        } catch {
          throw fail('The live server-settings.json is not valid JSON; credential update was blocked.');
        }
        if (!liveConfig || typeof liveConfig !== 'object' || Array.isArray(liveConfig)) {
          throw fail('The live server-settings.json is not a JSON object; credential update was blocked.');
        }
        const updated = { ...liveConfig };
        for (const [key, value] of Object.entries(validated)) {
          updated[key] = value;
        }
        const text = `${JSON.stringify(updated, null, 2)}\n`;
        const buffer = Buffer.from(text, 'utf8');
        const sha256 = createHash('sha256').update(buffer).digest('hex');
        return [{ name: 'server-settings.json', buffer, sha256 }];
      },
    });
    return {
      ...result,
      updatedFields,
    };
  }

  async openLiveSaveForDownload({ view, child, name }) {
    if (!validUploadName(name)) {
      throw new BackupError('Save filename must be a simple .zip filename.', 'failed', 400);
    }
    const handles = [];
    let pin;
    let reader;
    try {
      const root = await openDir(null, view);
      handles.push(root);
      const rootStat = await root.stat();
      if (rootStat.uid !== process.geteuid() || (rootStat.mode & 0o077)) {
        throw fail('The dedicated data view permissions changed; save access was blocked.');
      }
      const mount = await mountId(root);
      const data = await openDir(root, child, { mount });
      handles.push(data);
      if ((await data.stat()).uid !== process.geteuid()) {
        throw fail('The server data directory ownership changed; save access was blocked.');
      }
      const saves = await openDir(data, 'saves', { mount });
      handles.push(saves);
      try {
        pin = await openSaveMetadataDescriptor(saves, name);
      } catch (error) {
        if (error.code === 'ENOENT') throw new BackupError(`Save "${name}" was not found.`, 'failed', 404);
        if (error.code === 'ELOOP') throw fail('A symlink was found in the saves directory; download was blocked.');
        throw error;
      }
      const pinned = await pin.stat({ bigint: true });
      if (!pinned.isFile() || await mountId(pin) !== mount) {
        throw fail('The requested save entry is not a regular file on the verified data mount.');
      }
      if (pinned.size > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw fail('The requested save file is too large to stream safely.');
      }
      reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
      const opened = await reader.stat({ bigint: true });
      const originalKey = key(pinned);
      if (!opened.isFile() || key(opened) !== originalKey) {
        throw fail('The save file changed while it was opened.');
      }
      const stream = reader.createReadStream({ autoClose: false });
      let closePromise = null;
      const close = () => {
        if (!closePromise) {
          closePromise = (async () => {
            if (!stream.destroyed) {
              stream.destroy();
            }
            if (!stream.closed) {
              await new Promise((resolve) => stream.once('close', resolve));
            }
            await reader?.close().catch(() => {});
            await pin?.close().catch(() => {});
            await closeAll(handles);
          })();
        }
        return closePromise;
      };
      const verifyUnchanged = async () => {
        const after = await reader.stat({ bigint: true });
        if (!after.isFile() || key(after) !== originalKey) {
          throw fail('The save file changed while it was being read.');
        }
      };
      return {
        name,
        size: Number(opened.size),
        stream,
        verifyUnchanged,
        close,
      };
    } catch (error) {
      await reader?.close().catch(() => {});
      await pin?.close().catch(() => {});
      await closeAll(handles);
      throw describe(error);
    }
  }

  async openBackupSaveForDownload({ view, serverId, backupId, name }) {
    if (!backupIdPattern.test(backupId)) {
      throw new BackupError('Invalid backup identifier.', 'failed', 400);
    }
    if (!validUploadName(name)) {
      throw new BackupError('Save filename must be a simple .zip filename.', 'failed', 400);
    }
    let context;
    let backupDir;
    let savesDir;
    let pin;
    let reader;
    try {
      context = await this.#open(view, serverId, false);
      if (!context.directory) {
        throw new BackupError('Backup not found.', 'failed', 404);
      }
      backupDir = await openDir(context.directory, backupId, { mount: context.mount, optional: true, privateDir: true });
      if (!backupDir) {
        throw new BackupError('Backup not found.', 'failed', 404);
      }
      const manifest = await readManifest(backupDir);
      if (!validManifest(manifest, backupId, serverId)) {
        throw fail('The selected backup manifest is invalid; download was blocked.');
      }
      if (!manifest.saves.some((item) => item.name === name)) {
        throw new BackupError(`Save "${name}" was not found in backup ${backupId}.`, 'failed', 404);
      }
      savesDir = await openDir(backupDir, 'saves', { mount: context.mount, privateDir: true });
      try {
        pin = await openSaveMetadataDescriptor(savesDir, name);
      } catch (error) {
        if (error.code === 'ENOENT') throw new BackupError(`Save "${name}" was not found in backup ${backupId}.`, 'failed', 404);
        if (error.code === 'ELOOP') throw fail('A symlink was found in the backup saves directory; download was blocked.');
        throw error;
      }
      const pinned = await pin.stat({ bigint: true });
      if (!pinned.isFile() || await mountId(pin) !== context.mount) {
        throw fail('The requested backup save is not a regular file on the verified data mount.');
      }
      if (pinned.size > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw fail('The requested backup save is too large to stream safely.');
      }
      reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
      const opened = await reader.stat({ bigint: true });
      if (!opened.isFile() || key(opened) !== key(pinned)) {
        throw fail('The backup save changed while it was opened.');
      }
      const stream = reader.createReadStream({ autoClose: false });
      let closePromise = null;
      const close = () => {
        if (!closePromise) {
          closePromise = (async () => {
            if (!stream.destroyed) {
              stream.destroy();
            }
            if (!stream.closed) {
              await new Promise((resolve) => stream.once('close', resolve));
            }
            await reader?.close().catch(() => {});
            await pin?.close().catch(() => {});
            await savesDir?.close().catch(() => {});
            await backupDir?.close().catch(() => {});
            await closeAll(context?.handles ?? []);
          })();
        }
        return closePromise;
      };
      return {
        name,
        size: Number(opened.size),
        stream,
        close,
      };
    } catch (error) {
      await reader?.close().catch(() => {});
      await pin?.close().catch(() => {});
      await savesDir?.close().catch(() => {});
      await backupDir?.close().catch(() => {});
      await closeAll(context?.handles ?? []);
      throw describe(error);
    }
  }

  async readRconPassword({ view, child }) {
    const handles = [];
    let pin;
    let reader;
    try {
      const root = await openDir(null, view);
      handles.push(root);
      const rootStat = await root.stat();
      if (rootStat.uid !== process.geteuid() || (rootStat.mode & 0o077)) {
        throw fail('The dedicated data view permissions changed; RCON password read was blocked.');
      }
      const mount = await mountId(root);
      const data = await openDir(root, child, { mount });
      handles.push(data);
      if ((await data.stat()).uid !== process.geteuid()) {
        throw fail('The server data directory ownership changed; RCON password read was blocked.');
      }
      const configDir = await openDir(data, 'config', { mount, optional: true });
      if (!configDir) {
        throw new BackupError('The /factorio/config directory does not exist.', 'failed', 404);
      }
      handles.push(configDir);
      try {
        pin = await openSaveMetadataDescriptor(configDir, 'rconpw');
      } catch (error) {
        if (error.code === 'ENOENT') throw new BackupError('RCON password file (/factorio/config/rconpw) was not found.', 'failed', 404);
        if (error.code === 'ELOOP') throw fail('A symlink was found at /factorio/config/rconpw; read was blocked.');
        throw error;
      }
      const pinned = await pin.stat({ bigint: true });
      if (!pinned.isFile() || await mountId(pin) !== mount) {
        throw fail('The /factorio/config/rconpw entry is not a regular file on the verified data mount.');
      }
      if (pinned.size === 0n || pinned.size > 4096n) {
        throw fail('The /factorio/config/rconpw file is empty or exceeds the maximum allowed size.');
      }
      reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
      const opened = await reader.stat({ bigint: true });
      if (!opened.isFile() || key(opened) !== key(pinned) || opened.size !== pinned.size) {
        throw fail('The /factorio/config/rconpw file changed while it was opened.');
      }
      const buffer = Buffer.alloc(Number(opened.size));
      await readFully(reader, buffer, 0);
      const password = buffer.toString('utf8').trim();
      if (!password) {
        throw fail('The /factorio/config/rconpw file is empty.');
      }
      return password;
    } catch (error) {
      throw describe(error);
    } finally {
      await reader?.close().catch(() => {});
      await pin?.close().catch(() => {});
      await closeAll(handles);
    }
  }

  #parseModListEntries(content) {
    let parsed;
    try {
      parsed = JSON.parse(content.toString('utf8'));
    } catch {
      throw new ModError('mod-list.json is not valid JSON.', 400);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.mods) || parsed.mods.length > 5000) {
      throw new ModError('mod-list.json must be a JSON object with a "mods" array.', 400);
    }
    const entries = [];
    const seen = new Set();
    for (const item of parsed.mods) {
      if (!item || typeof item !== 'object' || Array.isArray(item)
        || typeof item.name !== 'string' || !item.name || typeof item.enabled !== 'boolean') {
        throw new ModError('mod-list.json contains an invalid mod entry.', 400);
      }
      if (!seen.has(item.name)) {
        seen.add(item.name);
        entries.push({ name: item.name, enabled: item.enabled });
      }
    }
    return entries;
  }

  async #inspectLiveModArchive(modsDir, entry, mount) {
    let pin;
    let reader;
    try {
      pin = await openSaveMetadataDescriptor(modsDir, entry.name);
      const first = await pin.stat({ bigint: true });
      if (!first.isFile() || key(first) !== entry.key || await mountId(pin) !== mount) {
        throw fail(`Live mod "${entry.name}" changed while it was inspected.`);
      }
      reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
      const opened = await reader.stat({ bigint: true });
      if (!opened.isFile() || key(opened) !== entry.key) {
        throw fail(`Live mod "${entry.name}" changed while it was opened.`);
      }
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(MiB);
      for (let pos = 0; pos < entry.size;) {
        const { bytesRead } = await reader.read(buffer, 0, Math.min(buffer.length, entry.size - pos), pos);
        if (!bytesRead) throw fail(`Live mod "${entry.name}" ended unexpectedly.`);
        hash.update(buffer.subarray(0, bytesRead));
        pos += bytesRead;
      }
      const sha256 = hash.digest('hex');
      let info = null;
      let infoError = null;
      try {
        info = await readModInfoFromZipHandle(reader, entry.size);
      } catch (error) {
        infoError = error.message;
      }
      const after = await reader.stat({ bigint: true });
      if (key(after) !== entry.key) {
        throw fail(`Live mod "${entry.name}" changed during inspection.`);
      }
      return { sha256, info, infoError };
    } finally {
      await reader?.close().catch(() => {});
      await pin?.close().catch(() => {});
    }
  }

  async inspectServerMods({ view, child, serverVersion = null, modLibrary = null }) {
    const handles = [];
    try {
      const root = await openDir(null, view);
      handles.push(root);
      const rootStat = await root.stat();
      if (rootStat.uid !== process.geteuid() || (rootStat.mode & 0o077)) {
        throw fail('The dedicated data view permissions changed; mod inspection was blocked.');
      }
      const mount = await mountId(root);
      const data = await openDir(root, child, { mount });
      handles.push(data);
      if ((await data.stat()).uid !== process.geteuid()) {
        throw fail('The server data directory ownership changed; mod inspection was blocked.');
      }
      const modsDir = await openDir(data, 'mods', { mount, optional: true });
      if (modsDir) handles.push(modsDir);

      const libraryMods = modLibrary ? await modLibrary.list(view).catch(() => []) : [];
      const libraryByName = new Map();
      for (const item of libraryMods) {
        if (!libraryByName.has(item.name)) libraryByName.set(item.name, []);
        libraryByName.get(item.name).push(item);
      }

      if (!modsDir) {
        const bundledMods = BUNDLED_DLC_MODS.map((name) => ({
          name,
          enabled: name === 'base',
          inModList: false,
        }));
        return {
          modsDirPresent: false,
          modListPresent: false,
          modSettingsPresent: false,
          serverFactorioVersion: serverVersion,
          bundledMods,
          customMods: [],
          orphanModListEntries: [],
          warnings: ['The /factorio/mods directory does not exist yet.'],
          compatibilityWarnings: [],
          dependencyWarnings: [],
          libraryMods,
        };
      }

      const modsScan = await scan(modsDir, 'live mods', this.#limits.maxModEntries, mount);
      const warnings = [];
      let modListPresent = false;
      const modListMap = new Map();
      const modListEntry = modsScan.entries.find((entry) => entry.name === 'mod-list.json');
      if (modListEntry) {
        modListPresent = true;
        if (modListEntry.size > this.#limits.smallFileBytes) {
          throw fail('The live mod-list.json exceeds the safe size limit.');
        }
        const read = await copyFile(modsDir, modListEntry, null, true, this.#hooks);
        try {
          for (const item of this.#parseModListEntries(read.content)) {
            modListMap.set(item.name, item.enabled);
          }
        } catch (error) {
          warnings.push(`mod-list.json could not be parsed (${error.message}); applying changes will rewrite it cleanly.`);
        }
      }

      const modSettingsPresent = modsScan.entries.some((entry) => entry.name === 'mod-settings.dat');
      const bundledMods = BUNDLED_DLC_MODS.map((name) => ({
        name,
        enabled: modListMap.has(name) ? modListMap.get(name) : (name === 'base'),
        inModList: modListMap.has(name),
      }));

      const customMods = [];
      const installedNames = new Set();
      for (const entry of modsScan.entries) {
        if (!/\.zip$/i.test(entry.name)) continue;
        const inspected = await this.#inspectLiveModArchive(modsDir, entry, mount);
        const rawFallback = /^(.+)_([^_]+)\.zip$/i.exec(entry.name);
        const fallbackMatch = rawFallback && validModName(rawFallback[1]) && validModVersion(rawFallback[2]) ? rawFallback : null;
        const modName = inspected.info?.name ?? (fallbackMatch ? fallbackMatch[1] : null);
        const modVersion = inspected.info?.version ?? (fallbackMatch ? fallbackMatch[2] : null);
        if (modName) installedNames.add(modName);
        const enabled = modName && modListMap.has(modName) ? modListMap.get(modName) : true;
        const compatibility = checkModCompatibility({ modInfo: inspected.info, serverVersion });
        const libraryVersions = modName ? (libraryByName.get(modName) ?? []) : [];
        const configWarnings = inspected.info?.warnings ?? [];
        for (const warning of configWarnings) {
          warnings.push(`${modName || entry.name}: ${warning}`);
        }
        customMods.push({
          filename: entry.name,
          name: modName,
          version: modVersion,
          title: inspected.info?.title ?? modName ?? entry.name,
          author: inspected.info?.author ?? '',
          factorio_version: inspected.info?.factorio_version ?? null,
          dependencies: inspected.info?.dependencies ?? [],
          size: entry.size,
          sha256: inspected.sha256,
          enabled,
          inModList: modName ? modListMap.has(modName) : false,
          infoError: inspected.infoError,
          configWarnings,
          compatibility,
          libraryVersions,
          inLibrary: libraryVersions.some((item) => item.sha256 === inspected.sha256),
        });
      }

      const orphanModListEntries = [];
      for (const [name, enabled] of modListMap.entries()) {
        if (!BUNDLED_DLC_MOD_SET.has(name) && !installedNames.has(name)) {
          orphanModListEntries.push({ name, enabled });
        }
      }

      const compatibilityWarnings = customMods
        .filter((mod) => mod.compatibility?.warning)
        .map((mod) => ({
          modName: mod.name || mod.filename,
          filename: mod.filename,
          status: mod.compatibility.status,
          message: mod.compatibility.warning,
        }));

      const dependencyWarnings = checkModDependencies({
        mods: customMods,
        bundledMods,
        serverVersion,
      });

      const afterScan = await scan(modsDir, 'live mods recheck', this.#limits.maxModEntries, mount);
      if (afterScan.signature !== modsScan.signature) {
        throw fail('The live mods directory changed during inspection; refresh and retry.');
      }

      return {
        modsDirPresent: true,
        modListPresent,
        modSettingsPresent,
        serverFactorioVersion: serverVersion,
        bundledMods,
        customMods,
        orphanModListEntries,
        warnings,
        compatibilityWarnings,
        dependencyWarnings,
        libraryMods,
      };
    } catch (error) {
      if (error instanceof ModError) throw error;
      throw describe(error);
    } finally {
      await closeAll(handles);
    }
  }

  validateModPlan(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ModError('Mod change payload must be a JSON object.', 400);
    }
    const source = raw.plan && typeof raw.plan === 'object' && !Array.isArray(raw.plan) ? raw.plan : raw;
    const validateStringList = (val, label, checkFn) => {
      if (val === undefined) return [];
      if (!Array.isArray(val) || val.length > 500) {
        throw new ModError(`"${label}" must be an array of at most 500 entries.`, 400);
      }
      const seen = new Set();
      const out = [];
      for (const item of val) {
        if (typeof item !== 'string' || !checkFn(item)) {
          throw new ModError(`"${label}" contains an invalid entry: ${String(item)}.`, 400);
        }
        if (!seen.has(item)) {
          seen.add(item);
          out.push(item);
        }
      }
      return out.sort();
    };

    const enable = validateStringList(source.enable, 'enable', (s) => BUNDLED_DLC_MOD_SET.has(s) || validModName(s));
    const disable = validateStringList(source.disable, 'disable', (s) => BUNDLED_DLC_MOD_SET.has(s) || validModName(s));
    const disableSet = new Set(disable);
    for (const name of enable) {
      if (disableSet.has(name)) {
        throw new ModError(`Mod "${name}" cannot be in both "enable" and "disable".`, 400);
      }
    }

    const remove = validateStringList(source.remove, 'remove', (s) => validModFilename(s));

    let install = [];
    if (source.install !== undefined) {
      if (!Array.isArray(source.install) || source.install.length > 200) {
        throw new ModError('"install" must be an array of at most 200 entries.', 400);
      }
      const seenInstall = new Set();
      for (const item of source.install) {
        if (!item || typeof item !== 'object' || Array.isArray(item)
          || !validModName(item.name) || !validModVersion(item.version)) {
          throw new ModError('Each "install" entry must have valid "name" and "version" (X.Y.Z) fields.', 400);
        }
        if (seenInstall.has(item.name)) {
          throw new ModError(`Duplicate mod "${item.name}" in "install" list.`, 400);
        }
        seenInstall.add(item.name);
        install.push({ name: item.name, version: item.version });
      }
      install.sort((a, b) => a.name.localeCompare(b.name));
    }

    return { enable, disable, install, remove };
  }

  async #modApplyInputs({ view, child, serverId, imageId, factorioVersion, profileFingerprint, plan, modLibrary }) {
    if (!modLibrary) throw new ModError('Mod library store is unavailable.', 503);
    const normalizedPlan = this.validateModPlan(plan);
    const handles = [];
    const libraryMods = [];
    try {
      const root = await openDir(null, view);
      handles.push(root);
      const rootStat = await root.stat();
      if (rootStat.uid !== process.geteuid() || (rootStat.mode & 0o077)) {
        throw fail('The dedicated data view permissions changed; mod update was blocked.');
      }
      const mount = await mountId(root);
      const data = await openDir(root, child, { mount });
      handles.push(data);
      if ((await data.stat()).uid !== process.geteuid()) {
        throw fail('The server data directory ownership changed; mod update was blocked.');
      }
      const modsDir = await openDir(data, 'mods', { mount });
      handles.push(modsDir);

      const liveModsScan = await scan(modsDir, 'live mods', this.#limits.maxModEntries, mount);
      if (liveModsScan.entries.some((entry) => smallModFiles.has(entry.name) && entry.size > this.#limits.smallFileBytes)) {
        throw fail('A live mod metadata/settings file exceeds the safe size limit; mod update was blocked.');
      }

      let currentModList = [];
      const modListEntry = liveModsScan.entries.find((entry) => entry.name === 'mod-list.json') ?? null;
      if (modListEntry) {
        const read = await copyFile(modsDir, modListEntry, null, true, this.#hooks);
        currentModList = this.#parseModListEntries(read.content);
      }

      const modSettingsEntry = liveModsScan.entries.find((entry) => entry.name === 'mod-settings.dat') ?? null;
      const otherPreservedEntries = liveModsScan.entries.filter((entry) => (
        entry.name !== 'mod-list.json' && !/\.zip$/i.test(entry.name)
      ));

      const liveZipMap = new Map();
      const liveZipsByModName = new Map();
      for (const entry of liveModsScan.entries) {
        if (!/\.zip$/i.test(entry.name)) continue;
        const inspected = await this.#inspectLiveModArchive(modsDir, entry, mount);
        const rawFallback = /^(.+)_([^_]+)\.zip$/i.exec(entry.name);
        const fallbackMatch = rawFallback && validModName(rawFallback[1]) && validModVersion(rawFallback[2]) ? rawFallback : null;
        const modName = inspected.info?.name ?? (fallbackMatch ? fallbackMatch[1] : null);
        const modVersion = inspected.info?.version ?? (fallbackMatch ? fallbackMatch[2] : null);
        const item = {
          entry,
          filename: entry.name,
          name: modName,
          version: modVersion,
          sha256: inspected.sha256,
          info: inspected.info,
          infoError: inspected.infoError,
        };
        liveZipMap.set(entry.name, item);
        if (modName) {
          if (!liveZipsByModName.has(modName)) liveZipsByModName.set(modName, []);
          liveZipsByModName.get(modName).push(item);
        }
      }

      for (const filename of normalizedPlan.remove) {
        if (!liveZipMap.has(filename)) {
          throw new ModError(`Cannot remove "${filename}" because it is not present in /factorio/mods.`, 404);
        }
      }

      for (const req of normalizedPlan.install) {
        const opened = await modLibrary.openLibraryModForStaging({ view, name: req.name, version: req.version });
        libraryMods.push(opened);
      }

      const removeSet = new Set(normalizedPlan.remove);
      const filesToAdd = [];
      for (const libMod of libraryMods) {
        const existingForName = liveZipsByModName.get(libMod.name) ?? [];
        const exactMatch = existingForName.find((item) => !removeSet.has(item.filename)
          && item.filename === libMod.filename && item.sha256 === libMod.sha256);
        for (const existing of existingForName) {
          if (exactMatch && existing.filename === exactMatch.filename) continue;
          removeSet.add(existing.filename);
        }
        if (!exactMatch) {
          filesToAdd.push(libMod);
        }
      }

      const filesToRemove = [...removeSet].sort();
      const keptLiveZips = [...liveZipMap.values()].filter((item) => !removeSet.has(item.filename));
      const resultingCustomMods = new Map();
      for (const item of keptLiveZips) {
        if (item.name) {
          if (resultingCustomMods.has(item.name)) {
            throw new ModError(`Multiple archives for mod "${item.name}" would exist in /factorio/mods; remove the extra archive first.`, 409);
          }
          resultingCustomMods.set(item.name, {
            name: item.name,
            version: item.version,
            filename: item.filename,
            info: item.info,
            sha256: item.sha256,
            source: 'existing',
          });
        }
      }
      for (const libMod of filesToAdd) {
        resultingCustomMods.set(libMod.name, {
          name: libMod.name,
          version: libMod.version,
          filename: libMod.filename,
          info: libMod.info,
          sha256: libMod.sha256,
          source: 'library',
        });
      }

      const resultingCount = otherPreservedEntries.length + keptLiveZips.length + filesToAdd.length + 1;
      if (resultingCount > this.#limits.maxModEntries) {
        throw fail(`The resulting mods directory (${resultingCount} entries) exceeds the ${this.#limits.maxModEntries}-entry limit.`);
      }

      const nextStateMap = new Map();
      const prevStateMap = new Map();
      for (const item of currentModList) {
        prevStateMap.set(item.name, item.enabled);
        if (BUNDLED_DLC_MOD_SET.has(item.name) || resultingCustomMods.has(item.name)) {
          nextStateMap.set(item.name, item.enabled);
        }
      }
      if (!nextStateMap.has('base')) {
        nextStateMap.set('base', true);
      }
      for (const libMod of filesToAdd) {
        if (!nextStateMap.has(libMod.name)) {
          nextStateMap.set(libMod.name, true);
        }
      }
      for (const kept of keptLiveZips) {
        if (kept.name && !nextStateMap.has(kept.name)) {
          nextStateMap.set(kept.name, true);
        }
      }
      for (const name of normalizedPlan.enable) {
        if (!BUNDLED_DLC_MOD_SET.has(name) && !resultingCustomMods.has(name)) {
          throw new ModError(`Cannot enable mod "${name}" because it is not installed or queued for installation.`, 400);
        }
        nextStateMap.set(name, true);
      }
      for (const name of normalizedPlan.disable) {
        if (!BUNDLED_DLC_MOD_SET.has(name) && !resultingCustomMods.has(name)) {
          throw new ModError(`Cannot disable mod "${name}" because it is not installed.`, 400);
        }
        nextStateMap.set(name, false);
      }

      const bundledOrder = new Map(BUNDLED_DLC_MODS.map((name, idx) => [name, idx]));
      const nextModList = [...nextStateMap.entries()]
        .sort(([a], [b]) => {
          const ba = bundledOrder.has(a) ? bundledOrder.get(a) : 1000;
          const bb = bundledOrder.has(b) ? bundledOrder.get(b) : 1000;
          if (ba !== bb) return ba - bb;
          return a.localeCompare(b);
        })
        .map(([name, enabled]) => ({ name, enabled }));

      const renderedModListText = `${JSON.stringify({ mods: nextModList }, null, 2)}\n`;
      const renderedModListBuffer = Buffer.from(renderedModListText, 'utf8');
      if (renderedModListBuffer.length > this.#limits.smallFileBytes) {
        throw fail('The updated mod-list.json exceeds the safe size limit.');
      }
      const renderedModListSha256 = createHash('sha256').update(renderedModListBuffer).digest('hex');

      const allModNames = new Set([...prevStateMap.keys(), ...nextStateMap.keys()]);
      const modListChanges = [];
      for (const name of [...allModNames].sort()) {
        const previous = prevStateMap.has(name) ? prevStateMap.get(name) : null;
        const current = nextStateMap.has(name) ? nextStateMap.get(name) : null;
        if (previous !== current) {
          modListChanges.push({ name, previous, current });
        }
      }

      const resultingBundled = BUNDLED_DLC_MODS.map((name) => ({
        name,
        enabled: nextStateMap.has(name) ? nextStateMap.get(name) : (name === 'base'),
      }));
      const resultingCustomList = [...resultingCustomMods.values()].map((mod) => ({
        name: mod.name,
        version: mod.version,
        dependencies: mod.info?.dependencies ?? [],
        enabled: nextStateMap.get(mod.name) ?? true,
      }));

      const compatibilityWarnings = [];
      for (const mod of resultingCustomMods.values()) {
        const compat = checkModCompatibility({ modInfo: mod.info, serverVersion: factorioVersion });
        if (compat.warning) {
          compatibilityWarnings.push({
            modName: mod.name,
            filename: mod.filename,
            status: compat.status,
            message: compat.warning,
          });
        }
      }
      const dependencyWarnings = checkModDependencies({
        mods: resultingCustomList,
        bundledMods: resultingBundled,
        serverVersion: factorioVersion,
      });

      const warnings = [];
      if (nextStateMap.get('base') === false) {
        warnings.push('The "base" mod is disabled; Factorio will not load the base game unless intentional.');
      }
      for (const mod of resultingCustomMods.values()) {
        for (const w of mod.info?.warnings ?? []) {
          warnings.push(`${mod.name}: ${w}`);
        }
      }
      for (const cw of compatibilityWarnings) warnings.push(cw.message);
      for (const dw of dependencyWarnings) warnings.push(dw.message);

      const stageBytes = otherPreservedEntries.reduce((sum, entry) => sum + entry.size, 0)
        + keptLiveZips.reduce((sum, item) => sum + item.entry.size, 0)
        + filesToAdd.reduce((sum, item) => sum + item.size, 0)
        + renderedModListBuffer.length;
      if (!Number.isSafeInteger(stageBytes) || stageBytes > this.#limits.maxBytes) {
        throw fail(`Mod staging exceeds the ${this.#limits.maxBytes}-byte staging limit.`);
      }
      const space = await this.#statfs(descriptorPath(root));
      const free = Number(space.bavail) * Number(space.bsize);
      if (!Number.isFinite(free) || free < stageBytes + this.#limits.reserveBytes + MiB) {
        throw fail(`Insufficient free space to stage mod changes (${stageBytes} bytes plus the configured reserve are required).`);
      }

      const freshData = await openDir(root, child, { mount });
      try {
        if (!await sameDirectory(data, freshData)) {
          throw fail('The server data directory changed during mod preview.');
        }
        const freshMods = await openDir(freshData, 'mods', { mount });
        try {
          if (!await sameDirectory(modsDir, freshMods)
            || (await scan(freshMods, 'live mods recheck', this.#limits.maxModEntries, mount)).signature !== liveModsScan.signature) {
            throw fail('The live mods directory changed during mod preview.');
          }
        } finally {
          await freshMods.close();
        }
      } finally {
        await freshData.close();
      }

      const hasChanges = filesToAdd.length > 0 || filesToRemove.length > 0 || modListChanges.length > 0 || !modListEntry;
      const fingerprint = createHash('sha256').update(JSON.stringify({
        serverId,
        imageId,
        factorioVersion,
        profileFingerprint,
        modsSignature: liveModsScan.signature,
        plan: normalizedPlan,
        filesToRemove,
        filesToAdd: filesToAdd.map((item) => ({ name: item.name, version: item.version, sha256: item.sha256, size: item.size })),
        renderedModListSha256,
      })).digest('hex');

      return {
        root,
        mount,
        data,
        modsDir,
        handles,
        libraryMods,
        liveModsScan,
        otherPreservedEntries,
        keptLiveZips,
        filesToAdd,
        filesToRemove,
        modSettingsPreserved: Boolean(modSettingsEntry),
        modListChanges,
        renderedModListBuffer,
        renderedModListSha256,
        compatibilityWarnings,
        dependencyWarnings,
        warnings,
        hasChanges,
        stageBytes,
        fingerprint,
        plan: normalizedPlan,
      };
    } catch (error) {
      await Promise.all(libraryMods.map((item) => item.close().catch(() => {})));
      await closeAll(handles);
      throw error;
    }
  }

  async #closeModApplyInputs(input) {
    await Promise.all((input.libraryMods ?? []).map((item) => item.close().catch(() => {})));
    await closeAll(input.handles ?? []);
  }

  async previewModsApply(options) {
    let input;
    try {
      input = await this.#modApplyInputs(options);
      return {
        serverId: options.serverId,
        factorioVersion: options.factorioVersion,
        filesToAdd: input.filesToAdd.map((item) => ({
          name: item.name,
          version: item.version,
          filename: item.filename,
          size: item.size,
          sha256: item.sha256,
        })),
        filesToRemove: input.filesToRemove,
        filesToKeep: input.keptLiveZips.map((item) => item.filename),
        modListChanges: input.modListChanges,
        modSettingsPreserved: input.modSettingsPreserved,
        compatibilityWarnings: input.compatibilityWarnings,
        dependencyWarnings: input.dependencyWarnings,
        warnings: input.warnings,
        hasChanges: input.hasChanges,
        stageBytes: input.stageBytes,
        fingerprint: input.fingerprint,
      };
    } catch (error) {
      if (error instanceof ModError) throw error;
      throw describe(error);
    } finally {
      if (input) await this.#closeModApplyInputs(input);
    }
  }

  async applyMods({
    view, child, serverId, operationId, imageId, factorioVersion, profileFingerprint, plan, modLibrary,
    expectedFingerprint, preChangeBackupId, recheck = async () => {}, onState = async () => {},
  }) {
    let input;
    let tx;
    const handles = [];
    let swapped = false;
    try {
      input = await this.#modApplyInputs({
        view, child, serverId, imageId, factorioVersion, profileFingerprint, plan, modLibrary,
      });
      if (input.fingerprint !== expectedFingerprint) {
        throw fail('The live mods directory or mod library changed after preview; no live data was changed.');
      }
      tx = await this.#restoreDirectory(view, serverId, operationId, input.mount);
      handles.push(...tx.handles);
      const stateRoot = tx.directory;
      await mkdir(descriptorPath(stateRoot, 'stage'), { mode: 0o700 });
      await mkdir(descriptorPath(stateRoot, 'original'), { mode: 0o700 });
      await mkdir(descriptorPath(stateRoot, 'replaced'), { mode: 0o700 });
      const stage = await openDir(stateRoot, 'stage', { mount: input.mount, privateDir: true });
      const originalDir = await openDir(stateRoot, 'original', { mount: input.mount, privateDir: true });
      handles.push(stage, originalDir);
      await mkdir(descriptorPath(stage, 'mods'), { mode: 0o700 });
      const stagedMods = await openDir(stage, 'mods', { mount: input.mount, privateDir: true });
      handles.push(stagedMods);

      await onState({ phase: 'staging', restoreOperationId: operationId, backupId: preChangeBackupId, preChangeBackupId });

      const expectedStaged = [];
      for (const entry of input.otherPreservedEntries) {
        const copied = await copyFile(input.modsDir, entry, stagedMods, false, this.#hooks);
        expectedStaged.push({ name: copied.name, size: copied.size, sha256: copied.sha256 });
      }
      for (const item of input.keptLiveZips) {
        const copied = await copyFile(input.modsDir, item.entry, stagedMods, false, this.#hooks);
        if (copied.sha256 !== item.sha256) {
          throw fail(`Preserved mod archive "${item.filename}" changed during staging; no live data was changed.`);
        }
        expectedStaged.push({ name: copied.name, size: copied.size, sha256: copied.sha256 });
      }
      for (const libMod of input.filesToAdd) {
        const copied = await copyFile(libMod.directory, libMod.entry, stagedMods, false, this.#hooks);
        if (copied.sha256 !== libMod.sha256) {
          throw fail(`Library mod archive "${libMod.filename}" changed during staging; no live data was changed.`);
        }
        expectedStaged.push({ name: copied.name, size: copied.size, sha256: copied.sha256 });
      }

      let writer;
      try {
        writer = await open(descriptorPath(stagedMods, 'mod-list.json'), createFlags, 0o600);
        for (let written = 0; written < input.renderedModListBuffer.length;) {
          written += (await writer.write(input.renderedModListBuffer, written, input.renderedModListBuffer.length - written)).bytesWritten;
        }
        await writer.sync();
        await writer.close();
        writer = undefined;
      } finally {
        await writer?.close().catch(() => {});
      }
      expectedStaged.push({
        name: 'mod-list.json',
        size: input.renderedModListBuffer.length,
        sha256: input.renderedModListSha256,
      });
      expectedStaged.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      for (const file of expectedStaged) {
        await verifyCopy(stagedMods, file, false);
      }
      await stagedMods.sync();
      await stage.sync();

      const stagedScan = await scan(stagedMods, 'staged mods', this.#limits.maxModEntries, input.mount);
      const stagedContentSig = contentSignature(stagedScan);

      const fresh = await this.#modApplyInputs({
        view, child, serverId, imageId, factorioVersion, profileFingerprint, plan, modLibrary,
      });
      try {
        if (fresh.fingerprint !== expectedFingerprint) {
          throw fail('The live mods directory or mod library changed during staging; no live data was changed.');
        }
      } finally {
        await this.#closeModApplyInputs(fresh);
      }
      await recheck();

      const liveIdentity = await directoryIdentity(input.modsDir);
      const stagedIdentity = await directoryIdentity(stagedMods);
      const liveContentSig = contentSignature(input.liveModsScan);
      const recovery = {
        serverId,
        restoreOperationId: operationId,
        backupId: preChangeBackupId,
        targetBackupId: preChangeBackupId,
        child,
        directories: ['mods'],
        original: [liveIdentity],
        staged: [stagedIdentity],
        originalSignature: [liveContentSig],
        stagedSignature: [stagedContentSig],
        state: 'staged',
      };
      await onState({ phase: 'staged', recovery });

      await recheck();
      const currentIdentity = await directoryIdentity(input.modsDir);
      const currentScan = await scan(input.modsDir, 'live mods', this.#limits.maxModEntries, input.mount);
      if (currentIdentity !== liveIdentity || contentSignature(currentScan) !== liveContentSig) {
        throw fail('The live mods directory changed immediately before replacement; mod deployment was stopped.');
      }

      await onState({ phase: 'moving-original-mods', recovery: { ...recovery, state: 'moving-original-mods' } });
      await rename(descriptorPath(input.data, 'mods'), descriptorPath(originalDir, 'mods'));
      swapped = true;
      await Promise.all([input.data.sync(), originalDir.sync()]);
      await this.#hooks?.afterRestoreRename?.('mods', 'original-moved');

      const moved = await openDir(originalDir, 'mods', { mount: input.mount });
      try {
        if (await directoryIdentity(moved) !== liveIdentity
          || contentSignature(await scan(moved, 'original mods', this.#limits.maxModEntries, input.mount)) !== liveContentSig) {
          throw fail('The original mods directory changed while it was moved; recovery is required.', 'uncertain');
        }
      } finally {
        await moved.close();
      }

      await recheck();
      await onState({ phase: 'installing-mods', recovery: { ...recovery, state: 'installing-mods' } });
      if (contentSignature(await scan(stagedMods, 'staged mods', this.#limits.maxModEntries, input.mount)) !== stagedContentSig) {
        throw fail('The staged mods directory changed before installation; recovery is required.', 'uncertain');
      }
      await rename(descriptorPath(stage, 'mods'), descriptorPath(input.data, 'mods'));
      await Promise.all([input.data.sync(), stage.sync()]);
      await this.#hooks?.afterRestoreRename?.('mods', 'replacement-installed');

      const installed = await openDir(input.data, 'mods', { mount: input.mount, privateDir: true });
      try {
        const installedScan = await scan(installed, 'installed mods', this.#limits.maxModEntries, input.mount);
        if (await directoryIdentity(installed) !== stagedIdentity || contentSignature(installedScan) !== stagedContentSig) {
          throw fail('The installed mods directory could not be verified after replacement; recovery is required.', 'uncertain');
        }
        for (const file of expectedStaged) {
          await verifyCopy(installed, file, false);
        }
      } finally {
        await installed.close();
      }

      await recheck();
      await onState({ phase: 'mods-applied', recovery: { ...recovery, state: 'applied' } });
      await recheck();

      return {
        preChangeBackupId,
        addedCount: input.filesToAdd.length,
        removedCount: input.filesToRemove.length,
        modListChangeCount: input.modListChanges.length,
        modSettingsPreserved: input.modSettingsPreserved,
        recovery,
      };
    } catch (error) {
      if (error instanceof ModError) throw error;
      const result = describe(error);
      if (swapped && result.outcome === 'failed') {
        result.outcome = 'uncertain';
        result.message += ' The mods directory may already have been moved; originals and staged data are preserved for explicit rollback.';
      } else if (tx && !swapped && result.outcome === 'failed') {
        result.message += ' Incomplete staging was preserved under .manager/restores and is not live data.';
      }
      throw result;
    } finally {
      await closeAll(handles);
      if (input) await this.#closeModApplyInputs(input);
      await closeAll(tx?.handles ?? []);
    }
  }

  async #rewriteManifestServerId(entryDir, oldId, newId) {
    let manifest;
    try {
      manifest = await readManifest(entryDir);
    } catch {
      return;
    }
    if (!manifest || typeof manifest !== 'object' || manifest.serverId !== oldId) return;
    const updated = { ...manifest, serverId: newId };
    const tempName = `.manifest-${randomBytes(8).toString('hex')}.tmp`;
    let writer;
    try {
      writer = await open(descriptorPath(entryDir, tempName), createFlags, 0o600);
      await writer.writeFile(`${JSON.stringify(updated, null, 2)}\n`, 'utf8');
      await writer.sync();
      await writer.close();
      writer = undefined;
      await rename(descriptorPath(entryDir, tempName), descriptorPath(entryDir, manifestName));
      await entryDir.sync();
    } catch (error) {
      await writer?.close().catch(() => {});
      await unlink(descriptorPath(entryDir, tempName)).catch(() => {});
      throw error;
    }
  }

  async migrateServerDataDirectories(view, oldId, newId) {
    if (typeof oldId !== 'string' || !/^[a-f0-9]{64}$/.test(oldId)
      || typeof newId !== 'string' || !/^[a-f0-9]{64}$/.test(newId)) {
      throw fail('Invalid server identifier for data directory migration.');
    }
    if (!view || oldId === newId) return { migrated: [] };

    const handles = [];
    const migrated = [];
    try {
      const root = await openDir(null, view);
      handles.push(root);
      const rootStat = await root.stat();
      if (rootStat.uid !== process.geteuid() || (rootStat.mode & 0o077)) {
        throw fail('The dedicated data view permissions changed; identity migration was blocked.');
      }
      const mount = await mountId(root);
      const managerDir = await openDir(root, '.manager', { mount, optional: true, privateDir: true });
      if (!managerDir) return { migrated };
      handles.push(managerDir);

      for (const category of ['backups', 'uploads', 'restores', 'worldgen']) {
        const categoryDir = await openDir(managerDir, category, { mount, optional: true, privateDir: true });
        if (!categoryDir) continue;
        handles.push(categoryDir);

        const oldDir = await openDir(categoryDir, oldId, { mount, optional: true, privateDir: true });
        if (!oldDir) continue;
        await oldDir.close();

        const existingTarget = await openDir(categoryDir, newId, { mount, optional: true, privateDir: true });
        if (existingTarget) {
          await existingTarget.close();
          throw fail(`Target .manager/${category}/${newId} directory already exists; identity migration was blocked.`);
        }

        await rename(descriptorPath(categoryDir, oldId), descriptorPath(categoryDir, newId));
        await categoryDir.sync();
        migrated.push(category);

        if (category === 'backups' || category === 'uploads') {
          const migratedDir = await openDir(categoryDir, newId, { mount, privateDir: true });
          try {
            const listing = await opendir(descriptorPath(migratedDir));
            const childNames = [];
            try {
              for await (const entry of listing) {
                if (entry.isDirectory()) childNames.push(entry.name);
              }
            } finally {
              await listing.close().catch(() => {});
            }
            for (const childName of childNames) {
              const entryDir = await openDir(migratedDir, childName, { mount, optional: true, privateDir: true });
              if (!entryDir) continue;
              try {
                await this.#rewriteManifestServerId(entryDir, oldId, newId);
              } finally {
                await entryDir.close().catch(() => {});
              }
            }
          } finally {
            await migratedDir.close().catch(() => {});
          }
        }
      }
      return { migrated };
    } catch (error) {
      throw describe(error);
    } finally {
      await closeAll(handles);
    }
  }
}
