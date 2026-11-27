import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, opendir, rename, rmdir, statfs, unlink } from 'node:fs/promises';
import { TextDecoder } from 'node:util';
import { descriptorPath, mountId, openSaveMetadataDescriptor } from './saves.js';

const MiB = 1024 * 1024;
export const uploadMaxBytes = 256 * MiB;
const expandedLimit = 2 * 1024 * MiB;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const decoder = new TextDecoder('utf-8', { fatal: true });
const ENCRYPTED_EXTRA_FIELD_IDS = new Set([0x0017, 0x9901]);
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export class UploadError extends Error {
  constructor(message, statusCode = 409) {
    super(message);
    this.name = 'UploadError';
    this.statusCode = statusCode;
  }
}

export function validUploadName(name) {
  return typeof name === 'string' && Buffer.byteLength(name) <= 200
    && /^[A-Za-z0-9_][A-Za-z0-9._ -]*\.zip$/i.test(name)
    && !name.includes('..');
}

async function readAt(file, length, offset) {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await file.read(buffer, done, length - done, offset + done);
    if (!bytesRead) throw new UploadError('The ZIP archive is truncated.');
    done += bytesRead;
  }
  return buffer;
}

function safeEntryName(bytes, flags) {
  if (!(flags & 0x800) && bytes.some((byte) => byte > 0x7f)) {
    throw new UploadError('ZIP entry names must be ASCII or explicitly UTF-8.');
  }
  let name;
  try { name = decoder.decode(bytes); } catch { throw new UploadError('A ZIP entry name is not valid UTF-8.'); }
  if (!name || name.startsWith('/') || /^[A-Za-z]:/.test(name)
    || /[:\\\u0000-\u001f\u007f\ufffd]/u.test(name)) {
    throw new UploadError('The ZIP contains an unsafe entry path.');
  }
  const parts = name.split('/');
  if (parts.at(-1) === '') parts.pop();
  if (!parts.length || parts.some((part) => !part || part === '.' || part === '..' || /[. ]$/.test(part))) {
    throw new UploadError('The ZIP contains an unsafe entry path.');
  }
  return name;
}

function validateNtfsExtra(payload) {
  if (payload.length < 4) throw new UploadError('A ZIP NTFS extra field is invalid.');
  let pos = 4; // Skip 4-byte reserved field per PKWARE APPNOTE 4.5.5.
  while (pos < payload.length) {
    if (pos + 4 > payload.length) throw new UploadError('A ZIP NTFS extra field is truncated.');
    const subSize = payload.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + subSize > payload.length) throw new UploadError('A ZIP NTFS extra field is truncated.');
    pos += subSize;
  }
}

function validateNewUnixExtra(payload) {
  if (payload.length === 0) return; // Info-ZIP writes 0-byte 0x7875 in central directory.
  if (payload.length < 3 || payload[0] !== 1) {
    throw new UploadError('A ZIP Unix extra field is invalid.');
  }
  const uidSize = payload[1];
  if (2 + uidSize >= payload.length) throw new UploadError('A ZIP Unix extra field is truncated.');
  const gidSize = payload[2 + uidSize];
  if (3 + uidSize + gidSize !== payload.length) {
    throw new UploadError('A ZIP Unix extra field is invalid.');
  }
}

function validateUnicodePathExtra(payload, { nameBytes, name, flags }) {
  if (payload.length < 6 || payload[0] !== 1) {
    throw new UploadError('A ZIP Unicode path extra field is invalid.');
  }
  if (payload.readUInt32LE(1) !== crc32(nameBytes)) {
    throw new UploadError('A ZIP Unicode path extra field CRC does not match its entry name.');
  }
  const unicodeBytes = payload.subarray(5);
  const unicodeName = safeEntryName(unicodeBytes, 0x800);
  if (unicodeName.endsWith('/') !== name.endsWith('/')) {
    throw new UploadError('A ZIP Unicode path extra field type does not match its entry name.');
  }
  if (unicodeName !== name) {
    if (flags & 0x800) {
      throw new UploadError('A ZIP Unicode path extra field disagrees with its UTF-8 entry name.');
    }
    if (unicodeBytes.every((byte) => byte <= 0x7f)) {
      throw new UploadError('A ZIP Unicode path extra field cannot rename an ASCII entry to another ASCII path.');
    }
  }
  return unicodeName;
}

function validateUnicodeCommentExtra(payload, commentBytes) {
  if (payload.length < 5 || payload[0] !== 1) {
    throw new UploadError('A ZIP Unicode comment extra field is invalid.');
  }
  if (commentBytes !== null && payload.readUInt32LE(1) !== crc32(commentBytes)) {
    throw new UploadError('A ZIP Unicode comment extra field CRC does not match its entry comment.');
  }
  try {
    decoder.decode(payload.subarray(5));
  } catch {
    throw new UploadError('A ZIP Unicode comment extra field is not valid UTF-8.');
  }
}

function validateExtra(bytes, { nameBytes, name, flags, commentBytes = null }) {
  let position = 0;
  const seen = new Set();
  let unicodeName = null;
  while (position < bytes.length) {
    if (position + 4 > bytes.length) throw new UploadError('A ZIP extra field is truncated.');
    const type = bytes.readUInt16LE(position);
    const length = bytes.readUInt16LE(position + 2);
    position += 4;
    if (position + length > bytes.length) throw new UploadError('A ZIP extra field is truncated.');
    if (seen.has(type)) throw new UploadError('The ZIP contains duplicate extra fields.');
    seen.add(type);
    const payload = bytes.subarray(position, position + length);
    position += length;

    if (ENCRYPTED_EXTRA_FIELD_IDS.has(type)) {
      throw new UploadError('The ZIP contains an unsupported encrypted extra field.');
    }
    if (type === 0x5455) {
      // Info-ZIP Extended Timestamp (UT): 1-byte flags + 0..3 x 4-byte timestamps.
      if (length < 1 || length > 13 || (length - 1) % 4 !== 0) {
        throw new UploadError('A ZIP extended timestamp extra field is invalid.');
      }
    } else if (type === 0x7875) {
      // Info-ZIP New Unix (ux, Type 3): UID/GID metadata.
      validateNewUnixExtra(payload);
    } else if (type === 0x000a) {
      // PKWARE/Windows NTFS Extra Field: high-resolution timestamps (7-Zip, Windows, PowerShell).
      validateNtfsExtra(payload);
    } else if (type === 0x5855) {
      // Info-ZIP Unix Original (UX, Type 1): atime, mtime[, uid, gid].
      if (length !== 0 && length !== 8 && length !== 12) {
        throw new UploadError('A ZIP Unix extra field is invalid.');
      }
    } else if (type === 0x7855) {
      // Info-ZIP Unix (Ux, Type 2): uid, gid (or 0-byte marker in central directory).
      if (length !== 0 && length !== 4) {
        throw new UploadError('A ZIP Unix extra field is invalid.');
      }
    } else if (type === 0x000d) {
      // PKWARE Unix Extra Field: only allow fixed 12-byte atime/mtime/uid/gid (no VarData symlinks/devices).
      if (length !== 12) {
        throw new UploadError('The ZIP contains an unsupported extra field.');
      }
    } else if (type === 0x7075) {
      // Info-ZIP Unicode Path (up): validated with CRC-32 and full entry-path safety rules.
      unicodeName = validateUnicodePathExtra(payload, { nameBytes, name, flags });
    } else if (type === 0x6375) {
      // Info-ZIP Unicode Comment (uc): benign UTF-8 comment metadata.
      validateUnicodeCommentExtra(payload, commentBytes);
    } else {
      throw new UploadError('The ZIP contains an unsupported extra field.');
    }
  }
  return { unicodeName };
}

// This validates archive structure and paths without extracting or claiming loadability.
export async function inspectZipStructure(file, size) {
  if (!Number.isSafeInteger(size) || size < 22 || size > uploadMaxBytes) {
    throw new UploadError('The ZIP size is outside the upload limit.');
  }
  const tailLength = Math.min(size, 22 + 65535);
  const tail = await readAt(file, tailLength, size - tailLength);
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > tail.length || end + 22 + tail.readUInt16LE(end + 20) !== tail.length) {
    throw new UploadError('The ZIP end record is invalid.');
  }
  const count = tail.readUInt16LE(end + 10);
  const centralSize = tail.readUInt32LE(end + 12);
  const centralOffset = tail.readUInt32LE(end + 16);
  if (tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6)
    || tail.readUInt16LE(end + 8) !== count || !count || count === 0xffff
    || count > 10000 || centralSize > 32 * MiB || centralSize === 0xffffffff
    || centralOffset === 0xffffffff || centralOffset + centralSize !== size - tailLength + end) {
    throw new UploadError('The ZIP directory is unsupported or invalid.');
  }
  const central = await readAt(file, centralSize, centralOffset);
  const names = new Set();
  const files = new Set();
  const ranges = [];
  const entries = [];
  let offset = 0;
  let expanded = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > central.length || central.readUInt32LE(offset) !== 0x02014b50) {
      throw new UploadError('A ZIP central directory entry is invalid.');
    }
    const flags = central.readUInt16LE(offset + 8);
    const method = central.readUInt16LE(offset + 10);
    const crc = central.readUInt32LE(offset + 16);
    const compressed = central.readUInt32LE(offset + 20);
    const uncompressed = central.readUInt32LE(offset + 24);
    const nameLength = central.readUInt16LE(offset + 28);
    const extraLength = central.readUInt16LE(offset + 30);
    const commentLength = central.readUInt16LE(offset + 32);
    const disk = central.readUInt16LE(offset + 34);
    const attributes = central.readUInt32LE(offset + 38);
    const localOffset = central.readUInt32LE(offset + 42);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    if (next > central.length || !nameLength || disk || compressed === 0xffffffff
      || uncompressed === 0xffffffff || localOffset === 0xffffffff
      || flags & ~0x80e || ![0, 8].includes(method)
      || (method === 0 && compressed !== uncompressed)) {
      throw new UploadError('The ZIP uses an unsupported entry format.');
    }
    const mode = attributes >>> 16;
    if ((mode & 0o170000) && ![0o100000, 0o040000].includes(mode & 0o170000)) {
      throw new UploadError('The ZIP contains a symlink or special file.');
    }
    expanded += uncompressed;
    if (expanded > expandedLimit) throw new UploadError('The ZIP expanded-size limit is exceeded.');
    const nameBytes = central.subarray(offset + 46, offset + 46 + nameLength);
    const name = safeEntryName(nameBytes, flags);
    const commentBytes = central.subarray(offset + 46 + nameLength + extraLength, next);
    const centralExtra = validateExtra(
      central.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength),
      { nameBytes, name, flags, commentBytes },
    );
    if ((mode & 0o170000) === 0o040000 && !name.endsWith('/')
      || (mode & 0o170000) === 0o100000 && name.endsWith('/')) {
      throw new UploadError('A ZIP entry type does not match its path.');
    }
    const folded = name.replace(/\/$/, '').toLowerCase();
    if (names.has(folded)) throw new UploadError('The ZIP contains duplicate entry paths.');
    names.add(folded);
    if (!name.endsWith('/')) files.add(folded);
    if (name.endsWith('/') && (compressed || uncompressed)) {
      throw new UploadError('A ZIP directory has file contents.');
    }
    if (localOffset + 30 > centralOffset) throw new UploadError('A ZIP local header is out of bounds.');
    const local = await readAt(file, 30, localOffset);
    const localNameLength = local.readUInt16LE(26);
    const localExtraLength = local.readUInt16LE(28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    if (local.readUInt32LE(0) !== 0x04034b50 || local.readUInt16LE(6) !== flags
      || local.readUInt16LE(8) !== method || localNameLength !== nameLength
      || dataOffset + compressed > centralOffset
      || !(await readAt(file, localNameLength, localOffset + 30)).equals(nameBytes)) {
      throw new UploadError('A ZIP local header does not match its directory entry.');
    }
    const localExtra = validateExtra(
      await readAt(file, localExtraLength, localOffset + 30 + localNameLength),
      { nameBytes, name, flags, commentBytes: null },
    );
    if (centralExtra.unicodeName && localExtra.unicodeName
      && centralExtra.unicodeName !== localExtra.unicodeName) {
      throw new UploadError('A ZIP local header Unicode path does not match its directory entry.');
    }
    const unicodeName = centralExtra.unicodeName ?? localExtra.unicodeName;
    if (unicodeName && unicodeName !== name) {
      const unicodeFolded = unicodeName.replace(/\/$/, '').toLowerCase();
      if (unicodeFolded !== folded) {
        if (names.has(unicodeFolded)) throw new UploadError('The ZIP contains duplicate entry paths.');
        names.add(unicodeFolded);
        if (!unicodeName.endsWith('/')) files.add(unicodeFolded);
      }
    }
    let dataEnd = dataOffset + compressed;
    if (flags & 8) {
      if (![0, crc].includes(local.readUInt32LE(14))
        || ![0, compressed].includes(local.readUInt32LE(18))
        || ![0, uncompressed].includes(local.readUInt32LE(22))) {
        throw new UploadError('A ZIP local header has inconsistent descriptor sizes.');
      }
      if (dataEnd + 12 > centralOffset) throw new UploadError('A ZIP data descriptor is truncated.');
      const signature = (await readAt(file, 4, dataEnd)).readUInt32LE(0);
      if (signature === 0x08074b50) dataEnd += 4;
      if (dataEnd + 12 > centralOffset) throw new UploadError('A ZIP data descriptor is truncated.');
      const descriptor = await readAt(file, 12, dataEnd);
      let descriptorSize = 0;
      if (dataEnd + 20 <= centralOffset) {
        const longDescriptor = await readAt(file, 20, dataEnd);
        if (longDescriptor.readUInt32LE(0) === crc && longDescriptor.readUInt32LE(4) === compressed
          && longDescriptor.readUInt32LE(8) === 0 && longDescriptor.readUInt32LE(12) === uncompressed
          && longDescriptor.readUInt32LE(16) === 0) descriptorSize = 20;
      }
      if (!descriptorSize && descriptor.readUInt32LE(0) === crc && descriptor.readUInt32LE(4) === compressed
        && descriptor.readUInt32LE(8) === uncompressed) descriptorSize = 12;
      if (!descriptorSize) {
        throw new UploadError('A ZIP data descriptor does not match its directory entry.');
      }
      dataEnd += descriptorSize;
    } else if (local.readUInt32LE(14) !== crc || local.readUInt32LE(18) !== compressed
      || local.readUInt32LE(22) !== uncompressed) {
      throw new UploadError('A ZIP local header has inconsistent sizes.');
    }
    ranges.push([localOffset, dataEnd]);
    entries.push({ name, method, crc, compressed, uncompressed, flags, dataOffset });
    offset = next;
  }
  if (offset !== central.length) throw new UploadError('The ZIP directory size is inconsistent.');
  for (const name of names) {
    const components = name.split('/');
    components.pop();
    while (components.length) {
      if (files.has(components.join('/'))) throw new UploadError('A ZIP file is also an entry parent.');
      components.pop();
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  if (ranges.some((range, index) => index > 0 && range[0] < ranges[index - 1][1])) {
    throw new UploadError('ZIP entries overlap.');
  }
  return { count, expanded, entries };
}

export async function validateUploadZip(file, size) {
  await inspectZipStructure(file, size);
}

async function openDirectory(parent, name, mount, create) {
  const path = parent ? descriptorPath(parent, name) : name;
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const handle = await open(path, directoryFlags);
  try {
    const stat = await handle.stat();
    if (!stat.isDirectory() || stat.uid !== process.geteuid() || (stat.mode & 0o077)
      || (mount !== null && await mountId(handle) !== mount)) {
      throw new UploadError('The private upload directory or data mount is not verified.');
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function checkEntry(directory, name, expected, mount) {
  const entry = await openSaveMetadataDescriptor(directory, name);
  try {
    const info = await entry.stat({ bigint: true });
    if (!info.isFile() || await mountId(entry) !== mount || info.dev !== expected.dev
      || info.ino !== expected.ino || info.size !== expected.size
      || info.mtimeNs !== expected.mtimeNs || info.ctimeNs !== expected.ctimeNs) {
      throw new UploadError('The upload staging files changed during verification.');
    }
  } finally { await entry.close(); }
}

async function checkStaging(parent, name, staging, archive, metadata, mount) {
  const current = await openDirectory(parent, name, mount, false);
  try {
    const found = await current.stat({ bigint: true });
    const original = await staging.stat({ bigint: true });
    if (found.dev !== original.dev || found.ino !== original.ino) {
      throw new UploadError('The upload staging directory changed during verification.');
    }
    await checkEntry(current, 'archive.zip', archive, mount);
    await checkEntry(current, 'manifest.json', metadata, mount);
  } finally { await current.close(); }
}

export async function stageUpload({ view, serverId, name, stream, recheck, maxBytes = uploadMaxBytes }) {
  if (!validUploadName(name)) throw new UploadError('Upload name must be a simple ZIP filename.', 400);
  if (!/^[a-f0-9]{64}$/.test(serverId)) throw new UploadError('Invalid server identity.', 400);
  const handles = [];
  const id = randomUUID();
  let staging;
  let parent;
  let file;
  try {
    const root = await openDirectory(null, view, null, false);
    handles.push(root);
    const mount = await mountId(root);
    parent = root;
    for (const component of ['.manager', 'uploads', serverId]) {
      const previous = parent;
      parent = await openDirectory(previous, component, mount, true);
      await previous.sync();
      handles.push(parent);
    }

    let entries = 0;
    const listing = await opendir(descriptorPath(parent));
    try {
      for await (const ignored of listing) {
        if (++entries >= 100) throw new UploadError('The upload staging directory is full; inspect old uploads before removing them.');
      }
    } finally { await listing.close().catch(() => {}); }
    const space = await statfs(descriptorPath(parent));
    if (Number(space.bavail) * Number(space.bsize) < maxBytes + 256 * MiB) {
      throw new UploadError('Insufficient disk space for the maximum upload and reserve.');
    }
    await mkdir(descriptorPath(parent, `incomplete-${id}`), { mode: 0o700 });
    staging = await openDirectory(parent, `incomplete-${id}`, mount, false);
    handles.push(staging);
    file = await open(descriptorPath(staging, 'archive.zip'),
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > maxBytes) throw new UploadError(`Upload exceeds the ${maxBytes}-byte limit.`, 413);
      hash.update(chunk);
      for (let written = 0; written < chunk.length;) {
        written += (await file.write(chunk, written, chunk.length - written)).bytesWritten;
      }
    }
    await file.sync();
    await validateUploadZip(file, size);
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.size !== BigInt(size) || await mountId(file) !== mount) {
      throw new UploadError('The upload changed during validation.');
    }
    const sha256 = hash.digest('hex');
    const verification = createHash('sha256');
    const buffer = Buffer.allocUnsafe(MiB);
    for (let position = 0; position < size;) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position);
      if (!bytesRead) throw new UploadError('The upload changed during verification.');
      verification.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (verification.digest('hex') !== sha256 || info.dev !== after.dev || info.ino !== after.ino
      || info.size !== after.size || info.mtimeNs !== after.mtimeNs || info.ctimeNs !== after.ctimeNs) {
      throw new UploadError('The upload changed during verification.');
    }
    const manifest = { version: 1, id, serverId, name, size, sha256 };
    const metadata = await open(descriptorPath(staging, 'manifest.json'),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let metadataStat;
    try {
      await metadata.writeFile(`${JSON.stringify(manifest)}\n`);
      await metadata.sync();
      metadataStat = await metadata.stat({ bigint: true });
    } finally { await metadata.close(); }
    await staging.sync();
    await recheck();
    const freshRoot = await openDirectory(null, view, null, false);
    try {
      const current = await freshRoot.stat({ bigint: true });
      const original = await root.stat({ bigint: true });
      if (current.dev !== original.dev || current.ino !== original.ino || await mountId(freshRoot) !== mount) {
        throw new UploadError('The dedicated data view changed during upload.');
      }
      let fresh = freshRoot;
      const reopened = [];
      try {
        for (const [index, component] of ['.manager', 'uploads', serverId].entries()) {
          fresh = await openDirectory(fresh, component, mount, false);
          reopened.push(fresh);
          const currentEntry = await fresh.stat({ bigint: true });
          const originalEntry = await handles[index + 1].stat({ bigint: true });
          if (currentEntry.dev !== originalEntry.dev || currentEntry.ino !== originalEntry.ino) {
            throw new UploadError('The upload staging directory changed during upload.');
          }
        }
      } finally { await Promise.all(reopened.reverse().map((handle) => handle.close().catch(() => {}))); }
    } finally { await freshRoot.close(); }
    await checkStaging(parent, `incomplete-${id}`, staging, after, metadataStat, mount);
    await rename(descriptorPath(parent, `incomplete-${id}`), descriptorPath(parent, id));
    await parent.sync();
    await checkStaging(parent, id, staging, after, metadataStat, mount);
    return manifest;
  } catch (error) {
    if (error instanceof UploadError) throw error;
    throw new UploadError('The upload could not be staged or verified; no live save was changed.', 503);
  } finally {
    await file?.close().catch(() => {});
    await Promise.all(handles.reverse().map((handle) => handle.close().catch(() => {})));
    // Incomplete data is deliberately retained for operator inspection after failure.
  }
}

export async function listUploads(view, serverId) {
  if (!/^[a-f0-9]{64}$/.test(serverId)) throw new UploadError('Invalid server identity.', 400);
  const handles = [];
  try {
    let parent = await openDirectory(null, view, null, false);
    handles.push(parent);
    const mount = await mountId(parent);
    for (const component of ['.manager', 'uploads', serverId]) {
      try { parent = await openDirectory(parent, component, mount, false); } catch (error) {
        if (error.code === 'ENOENT') return { uploads: [], incomplete: 0 };
        throw error;
      }
      handles.push(parent);
    }
    const directory = await opendir(descriptorPath(parent));
    const ids = [];
    let incomplete = 0;
    let count = 0;
    try {
      for await (const entry of directory) {
        if (++count > 100) throw new UploadError('The upload staging directory exceeds its listing limit.');
        if (/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(entry.name)) ids.push(entry.name);
        else incomplete++;
      }
    } finally { await directory.close().catch(() => {}); }
    const uploads = [];
    for (const id of ids) {
      let folder;
      let pin;
      let reader;
      let archive;
      try {
        folder = await openDirectory(parent, id, mount, false);
        pin = await openSaveMetadataDescriptor(folder, 'manifest.json');
        const info = await pin.stat({ bigint: true });
        if (!info.isFile() || info.size > 2048n || await mountId(pin) !== mount) throw new Error('invalid manifest');
        reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
        const data = await readAt(reader, Number(info.size), 0);
        const after = await reader.stat({ bigint: true });
        if (info.dev !== after.dev || info.ino !== after.ino || info.size !== after.size
          || info.mtimeNs !== after.mtimeNs || info.ctimeNs !== after.ctimeNs) throw new Error('manifest changed');
        const manifest = JSON.parse(data.toString('utf8'));
        archive = await openSaveMetadataDescriptor(folder, 'archive.zip');
        const file = await archive.stat({ bigint: true });
        if (manifest.version !== 1 || manifest.id !== id || manifest.serverId !== serverId
          || !validUploadName(manifest.name) || !Number.isSafeInteger(manifest.size)
          || manifest.size < 22 || manifest.size > uploadMaxBytes || !/^[a-f0-9]{64}$/.test(manifest.sha256)
          || !file.isFile() || file.size !== BigInt(manifest.size) || await mountId(archive) !== mount) throw new Error('invalid upload');
        uploads.push({ ...manifest, status: 'staged-unverified' });
      } catch {
        uploads.push({ id, status: 'invalid' });
      } finally {
        await archive?.close().catch(() => {});
        await reader?.close().catch(() => {});
        await pin?.close().catch(() => {});
        await folder?.close().catch(() => {});
      }
    }
    return { uploads, incomplete };
  } catch (error) {
    if (error instanceof UploadError) throw error;
    throw new UploadError('The staged uploads could not be listed.', 503);
  } finally { await Promise.all(handles.reverse().map((handle) => handle.close().catch(() => {}))); }
}

const VALID_STAGE_ID_RE = /^(?:incomplete-)?[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/**
 * Safely delete a staged upload directory after verifying ownership, mount identity,
 * no symlinks, and that only regular files are inside.
 */
export async function deleteUpload(view, serverId, uploadId) {
  if (!/^[a-f0-9]{64}$/.test(serverId)) throw new UploadError('Invalid server identity.', 400);
  if (typeof uploadId !== 'string' || !VALID_STAGE_ID_RE.test(uploadId)) {
    throw new UploadError('Invalid staged upload identifier.', 400);
  }
  const handles = [];
  let folder = null;
  try {
    let parent = await openDirectory(null, view, null, false);
    handles.push(parent);
    const mount = await mountId(parent);
    for (const component of ['.manager', 'uploads', serverId]) {
      try {
        parent = await openDirectory(parent, component, mount, false);
      } catch (error) {
        if (error.code === 'ENOENT') throw new UploadError('Staged upload not found.', 404);
        throw error;
      }
      handles.push(parent);
    }
    try {
      folder = await openDirectory(parent, uploadId, mount, false);
    } catch (error) {
      if (error.code === 'ENOENT') throw new UploadError('Staged upload not found.', 404);
      if (error.code === 'ELOOP' || error.code === 'ENOTDIR') {
        throw new UploadError('A symlink or non-directory was found in the staged upload path.', 409);
      }
      throw error;
    }
    const listing = await opendir(descriptorPath(folder));
    const names = [];
    try {
      for await (const entry of listing) {
        if (names.length >= 10) {
          throw new UploadError('Staged upload directory contains unexpected extra entries.');
        }
        names.push(entry.name);
      }
    } finally {
      await listing.close().catch(() => {});
    }
    for (const name of names) {
      let pin;
      try {
        pin = await openSaveMetadataDescriptor(folder, name);
        const info = await pin.stat({ bigint: true });
        if (!info.isFile() || await mountId(pin) !== mount) {
          throw new UploadError('Staged upload contains a non-file entry or foreign mount.');
        }
      } catch (error) {
        if (error instanceof UploadError) throw error;
        if (error.code === 'ELOOP' || error.code === 'ENOTDIR') {
          throw new UploadError('Staged upload contains a symlink or unsafe entry.');
        }
        throw error;
      } finally {
        await pin?.close().catch(() => {});
      }
    }
    for (const name of names) {
      await unlink(descriptorPath(folder, name));
    }
    await folder.close().catch(() => {});
    folder = null;
    await rmdir(descriptorPath(parent, uploadId));
    await parent.sync();
    return { deleted: { id: uploadId } };
  } catch (error) {
    if (error instanceof UploadError) throw error;
    throw new UploadError('The staged upload could not be deleted.', 503);
  } finally {
    await folder?.close().catch(() => {});
    await Promise.all(handles.reverse().map((handle) => handle.close().catch(() => {})));
  }
}
