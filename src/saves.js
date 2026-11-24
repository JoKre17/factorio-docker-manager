import { constants } from 'node:fs';
import { access, open, opendir, readFile } from 'node:fs/promises';
import { posix } from 'node:path';

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// Linux O_PATH is not exposed by Node's fs.constants; unlike O_RDONLY it never opens a device.
const linuxOPath = 0x200000;
const fileFlags = linuxOPath | constants.O_NOFOLLOW;
const maxEntries = 500;
const snapshotSymbol = Symbol('save inventory snapshot');

export class SaveInventoryError extends Error {
  constructor(message, statusCode = 503) {
    super(message);
    this.name = 'SaveInventoryError';
    this.statusCode = statusCode;
  }
}

export function descriptorPath(handle, child = '') {
  return child ? `/proc/self/fd/${handle.fd}/${child}` : `/proc/self/fd/${handle.fd}`;
}

export async function openSaveMetadataDescriptor(parent, name) {
  if (process.platform !== 'linux' || typeof name !== 'string' || name === '.' || name === '..'
    || !name || name.includes('/') || name.includes('\0')) {
    throw new SaveInventoryError('A save metadata entry could not be inspected safely.', 409);
  }
  return open(descriptorPath(parent, name), fileFlags);
}

export async function mountId(handle) {
  const info = await readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8');
  const match = /^mnt_id:\s+(\d+)$/m.exec(info);
  if (!match) throw new SaveInventoryError('The data mount identity is unavailable; save inventory was not read.');
  return match[1];
}

async function openDirectory(path, parent, child, expectedMountId) {
  let handle;
  try {
    handle = await open(parent ? descriptorPath(parent, child) : path, directoryFlags);
    const info = await handle.stat({ bigint: true });
    if (!info.isDirectory() || (expectedMountId !== null && await mountId(handle) !== expectedMountId)) {
      throw new SaveInventoryError('The data mount changed during inspection; refresh and retry.', 409);
    }
    return { handle, info };
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error instanceof SaveInventoryError) throw error;
    if (error.code === 'ELOOP') {
      throw new SaveInventoryError('A symlink was found in the save path; save inventory was blocked.', 409);
    }
    throw new SaveInventoryError('The Factorio saves directory is missing or inaccessible.');
  }
}

function sameDirectory(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.mnt_id === b.mnt_id
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function directorySnapshot(handle) {
  const stat = await handle.stat({ bigint: true });
  return { ...stat, mnt_id: await mountId(handle) };
}

function modifiedAt(stat) {
  const milliseconds = stat.mtimeNs / 1_000_000n;
  const date = new Date(Number(milliseconds));
  if (!Number.isFinite(date.getTime())) {
    throw new SaveInventoryError('A save has an unsupported modification time; inventory was not returned.');
  }
  return date.toISOString();
}

export async function readSaveInventory(view, child) {
  if (process.platform !== 'linux') {
    throw new SaveInventoryError('Save inventory requires Linux metadata-only file descriptors.');
  }
  if (typeof view !== 'string' || !posix.isAbsolute(view) || posix.normalize(view) !== view || view === '/'
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(child ?? '')) {
    throw new SaveInventoryError('The verified data mapping is invalid; save inventory was blocked.', 409);
  }
  let root;
  let serverData;
  let saves;
  const fileSnapshots = [];
  try {
    root = await openDirectory(view, null, null, null);
    const rootStat = await root.handle.stat({ bigint: true });
    if (Number(rootStat.uid) !== process.geteuid() || (rootStat.mode & 0o077n) !== 0n) {
      throw new SaveInventoryError('The dedicated data view permissions changed; save inventory was blocked.', 409);
    }
    const rootMountId = await mountId(root.handle);
    serverData = await openDirectory(null, root.handle, child, rootMountId);
    const dataStat = await serverData.handle.stat();
    const dataMountId = await mountId(serverData.handle);
    if (dataStat.uid !== process.geteuid()) {
      throw new SaveInventoryError('The server data directory ownership changed; save inventory was blocked.', 409);
    }
    await access(descriptorPath(serverData.handle), constants.R_OK | constants.W_OK | constants.X_OK);
    saves = await openDirectory(null, serverData.handle, 'saves', rootMountId);
    const before = await directorySnapshot(saves.handle);
    const directory = await opendir(descriptorPath(saves.handle));
    const items = [];
    let seen = 0;
    try {
      for await (const entry of directory) {
        seen++;
        if (seen > maxEntries) {
          throw new SaveInventoryError(`The saves directory exceeds the ${maxEntries}-entry inventory limit.`);
        }
        const name = entry.name;
        if (name.includes('\uFFFD') || name === '.' || name === '..' || name.includes('/')) {
          throw new SaveInventoryError('The saves directory contains an invalid entry; inventory was blocked.', 409);
        }
        let file;
        try {
          file = await openSaveMetadataDescriptor(saves.handle, name);
          const first = await file.stat({ bigint: true });
          if (first.isSymbolicLink()) {
            throw new SaveInventoryError('A symlink was found in the saves directory; inventory was blocked.', 409);
          }
          if (!first.isFile() || await mountId(file) !== rootMountId) {
            throw new SaveInventoryError('A saves directory entry is not a regular file on the verified data mount; nested directories and special files are unsupported.', 409);
          }
          if (first.size > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new SaveInventoryError('A saves directory entry is too large to represent safely.', 409);
          }
          const second = await file.stat({ bigint: true });
          if (first.dev !== second.dev || first.ino !== second.ino || first.size !== second.size
            || first.mtimeNs !== second.mtimeNs || first.ctimeNs !== second.ctimeNs) {
            throw new SaveInventoryError('A save changed while inventory was being read; refresh and retry.', 409);
          }
          if (/\.zip$/i.test(name)) items.push({ name, size: Number(second.size), modifiedAt: modifiedAt(second) });
          fileSnapshots.push([name, second.dev, second.ino, second.size, second.mtimeNs, second.ctimeNs]
            .map(String));
        } catch (error) {
          if (error instanceof SaveInventoryError) throw error;
          if (error.code === 'ELOOP') {
            throw new SaveInventoryError('A save symlink was found; save inventory was blocked.', 409);
          }
          throw new SaveInventoryError('A save entry is missing or inaccessible; refresh and retry.', 409);
        } finally {
          await file?.close().catch(() => {});
        }
      }
    } finally {
      await directory.close().catch(() => {});
    }
    const after = await directorySnapshot(saves.handle);
    if (!sameDirectory(before, after)) {
      throw new SaveInventoryError('The saves directory changed during inventory; refresh and retry.', 409);
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    fileSnapshots.sort((a, b) => a[0].localeCompare(b[0]));
    const result = { saves: items, scope: 'limited-folder-listing', currentSave: null, nextSave: null, selectionStatus: 'unknown' };
    Object.defineProperty(result, snapshotSymbol, {
      value: JSON.stringify({
        root: [rootStat.dev, rootStat.ino, rootMountId].map(String),
        data: [serverData.info.dev, serverData.info.ino, dataMountId].map(String),
        saves: [before.dev, before.ino, before.mnt_id].map(String),
        directory: [before.mtimeNs, before.ctimeNs].map(String),
        files: fileSnapshots,
      }),
    });
    return result;
  } catch (error) {
    if (error instanceof SaveInventoryError) throw error;
    if (error.code === 'ELOOP') {
      throw new SaveInventoryError('A symlink was found in the save path; save inventory was blocked.', 409);
    }
    throw new SaveInventoryError('Save inventory is unavailable; the data path or permissions changed.');
  } finally {
    await saves?.handle.close().catch(() => {});
    await serverData?.handle.close().catch(() => {});
    await root?.handle.close().catch(() => {});
  }
}

export async function verifySaveInventoryUnchanged(view, child, result) {
  const original = result?.[snapshotSymbol];
  if (typeof original !== 'string') {
    throw new SaveInventoryError('The save inventory snapshot is unavailable; refresh and retry.', 409);
  }
  const current = await readSaveInventory(view, child);
  if (current[snapshotSymbol] !== original) {
    throw new SaveInventoryError('A save or data directory changed during inventory; refresh and retry.', 409);
  }
}
