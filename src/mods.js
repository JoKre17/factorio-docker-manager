import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, opendir, rename, statfs, unlink } from 'node:fs/promises';
import { TextDecoder } from 'node:util';
import * as zlib from 'node:zlib';
import { descriptorPath, mountId, openSaveMetadataDescriptor } from './saves.js';
import { inspectZipStructure, UploadError, uploadMaxBytes } from './uploads.js';

const MiB = 1024 * 1024;
export const MOD_MAX_BYTES = uploadMaxBytes;
export const MOD_INFO_MAX_BYTES = 512 * 1024;
export const MOD_LIBRARY_MAX_ENTRIES = 1000;
export const BUNDLED_DLC_MODS = Object.freeze(['base', 'elevated-rails', 'quality', 'recycler', 'space-age']);
export const BUNDLED_DLC_MOD_SET = new Set(BUNDLED_DLC_MODS);

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const createFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const STRICT_MOD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const UNSAFE_MOD_NAME_RE = /[\u0000-\u001f\u007f\ufffd/\\:]/u;
const SAFE_MOD_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,31}$/;
const STRICT_MOD_VERSION_RE = /^(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})$/;
const FACTORIO_VERSION_RE = /^(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})$/;
const DEPENDENCY_RE = /^\s*([!?~]|\(\?\))?\s*([^\s<>=](?:[^<>=]*?[^\s<>=])?)\s*(?:(>=|<=|=|>|<)\s*(\d+(?:\.\d+){1,2}))?\s*$/;

export class ModError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ModError';
    this.statusCode = statusCode;
  }
}

export function validModName(name, { allowBundled = false } = {}) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 128
    || Buffer.byteLength(name) > 160 || name !== name.trim()
    || name.startsWith('.') || name.endsWith('.') || name.includes('..')
    || UNSAFE_MOD_NAME_RE.test(name)) {
    return false;
  }
  if (!allowBundled && BUNDLED_DLC_MOD_SET.has(name.toLowerCase())) {
    return false;
  }
  return true;
}

export function validModVersion(version) {
  return typeof version === 'string' && SAFE_MOD_VERSION_RE.test(version)
    && !version.endsWith('.') && !version.includes('..');
}

export function isStrictModVersion(version) {
  if (typeof version !== 'string' || !STRICT_MOD_VERSION_RE.test(version)) return false;
  const parts = version.split('.').map(Number);
  return parts.length === 3 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 65535);
}

export function validModFilename(filename) {
  return typeof filename === 'string' && filename.length > 4 && Buffer.byteLength(filename) <= 200
    && /\.zip$/i.test(filename) && filename === filename.trim()
    && !filename.startsWith('.') && !filename.includes('..')
    && !UNSAFE_MOD_NAME_RE.test(filename);
}

export function parseSemverParts(version) {
  if (typeof version !== 'string') return null;
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), match[3] !== undefined ? Number(match[3]) : 0];
}

export function compareVersions(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return String(a).localeCompare(String(b));
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function compareModEntries(a, b) {
  const nameCmp = a.name.localeCompare(b.name);
  if (nameCmp !== 0) return nameCmp;
  return compareVersions(b.version, a.version);
}

async function readFully(handle, length, offset) {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
    if (!bytesRead) throw new ModError('The mod ZIP archive is truncated.', 400);
    done += bytesRead;
  }
  return buffer;
}

export function parseModInfoObject(info) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    throw new ModError('Mod info.json must be a JSON object.', 400);
  }
  if (!validModName(info.name, { allowBundled: true })) {
    throw new ModError('Mod info.json has an invalid or unsafe "name" field.', 400);
  }
  if (BUNDLED_DLC_MOD_SET.has(info.name.toLowerCase())) {
    throw new ModError(`Mod name "${info.name}" is reserved for bundled Factorio DLC.`, 400);
  }
  if (!validModVersion(info.version)) {
    throw new ModError('Mod info.json has an invalid or unsafe "version" field.', 400);
  }
  if (Buffer.byteLength(`${info.name}_${info.version}.zip`) > 200) {
    throw new ModError('Combined mod filename "<name>_<version>.zip" exceeds 200 bytes.', 400);
  }

  const warnings = [];
  if (!STRICT_MOD_NAME_RE.test(info.name)) {
    warnings.push(`Mod "name" (${JSON.stringify(info.name)}) contains non-standard characters (such as spaces); it may work locally in Factorio, though the Mod Portal and some tools expect [A-Za-z0-9_.-].`);
  }
  if (info.name.length > 100) {
    warnings.push(`Mod "name" is ${info.name.length} characters long; Factorio limits internal mod names to 100 characters.`);
  }
  if (!isStrictModVersion(info.version)) {
    warnings.push(`Mod "version" (${JSON.stringify(info.version)}) is not in standard Factorio X.Y.Z format (0-65535 per part); Factorio may fail to load it.`);
  }

  let title = info.name;
  if (typeof info.title !== 'string' || info.title.trim().length === 0) {
    warnings.push('Mod info.json is missing a non-empty "title" string; falling back to mod name.');
  } else {
    const trimmed = info.title.trim();
    if (trimmed.length > 256) {
      title = trimmed.slice(0, 256);
      warnings.push('Mod info.json "title" exceeds 256 characters and was truncated for display.');
    } else {
      title = trimmed;
    }
  }

  let author = '';
  if (info.author !== undefined && info.author !== null) {
    if (typeof info.author !== 'string') {
      warnings.push('Mod info.json "author" field is not a string and was ignored.');
    } else {
      const trimmed = info.author.trim();
      if (trimmed.length > 256) {
        author = trimmed.slice(0, 256);
        warnings.push('Mod info.json "author" exceeds 256 characters and was truncated.');
      } else {
        author = trimmed;
      }
    }
  }

  let factorioVersion = null;
  if (info.factorio_version !== undefined && info.factorio_version !== null && info.factorio_version !== '') {
    if (typeof info.factorio_version !== 'string') {
      warnings.push('Mod info.json "factorio_version" is not a string and was ignored.');
    } else {
      const trimmed = info.factorio_version.trim();
      if (trimmed) {
        if (!FACTORIO_VERSION_RE.test(trimmed)) {
          factorioVersion = trimmed.slice(0, 32);
          warnings.push(`Mod info.json "factorio_version" (${JSON.stringify(trimmed)}) is not in major.minor format (e.g. "2.0"); compatibility could not be verified.`);
        } else {
          factorioVersion = trimmed;
        }
      }
    }
  }

  let dependencies = [];
  if (info.dependencies !== undefined && info.dependencies !== null) {
    if (typeof info.dependencies === 'string') {
      const trimmed = info.dependencies.trim();
      if (trimmed) {
        dependencies = [trimmed.slice(0, 256)];
        warnings.push('Mod info.json "dependencies" is a single string instead of an array; coerced to a single dependency.');
      } else {
        warnings.push('Mod info.json "dependencies" is an empty string instead of an array.');
      }
    } else if (!Array.isArray(info.dependencies)) {
      warnings.push('Mod info.json "dependencies" is not an array and was ignored.');
    } else {
      let skippedInvalid = false;
      const source = info.dependencies.length > 500
        ? (warnings.push('Mod info.json "dependencies" exceeds 500 entries; extra entries were ignored.'), info.dependencies.slice(0, 500))
        : info.dependencies;
      for (const rawDep of source) {
        if (typeof rawDep !== 'string' || rawDep.trim().length === 0 || rawDep.length > 256) {
          skippedInvalid = true;
          continue;
        }
        dependencies.push(rawDep.trim());
      }
      if (skippedInvalid) {
        warnings.push('Mod info.json "dependencies" contained empty, non-string, or oversized entries that were ignored.');
      }
    }
    const invalidSpecs = dependencies.filter((dep) => !parseDependencySpec(dep));
    if (invalidSpecs.length > 0) {
      warnings.push(`Mod info.json "dependencies" contains non-standard entry syntax (${JSON.stringify(invalidSpecs[0])}).`);
    }
  }

  return {
    name: info.name,
    version: info.version,
    title,
    author,
    factorio_version: factorioVersion,
    dependencies,
    warnings,
  };
}

/**
 * Validates a mod ZIP archive's structure and reads `<modFolder>/info.json`
 * directly from the open file handle without extracting any files to disk.
 */
export async function readModInfoFromZipHandle(fileHandle, size) {
  let structure;
  try {
    structure = await inspectZipStructure(fileHandle, size);
  } catch (error) {
    if (error instanceof UploadError) {
      throw new ModError(error.message, error.statusCode === 413 ? 413 : 400);
    }
    throw error;
  }

  const candidates = structure.entries.filter((entry) => {
    if (entry.name.endsWith('/')) return false;
    const parts = entry.name.split('/');
    return parts.length === 2 && parts[1] === 'info.json';
  });
  if (candidates.length !== 1) {
    throw new ModError('Mod ZIP must contain exactly one <modFolder>/info.json file.', 400);
  }
  const entry = candidates[0];
  if (entry.uncompressed === 0 || entry.uncompressed > MOD_INFO_MAX_BYTES) {
    throw new ModError(`Mod info.json size (${entry.uncompressed} bytes) must be between 1 and ${MOD_INFO_MAX_BYTES} bytes.`, 400);
  }
  if (entry.compressed > MOD_INFO_MAX_BYTES * 2) {
    throw new ModError('Mod info.json compressed size exceeds safe limits.', 400);
  }

  const compressed = await readFully(fileHandle, entry.compressed, entry.dataOffset);
  let inflated;
  if (entry.method === 0) {
    inflated = compressed;
  } else if (entry.method === 8) {
    try {
      inflated = zlib.inflateRawSync(compressed, { maxOutputLength: MOD_INFO_MAX_BYTES });
    } catch (error) {
      if (error?.code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
        throw new ModError(`Mod info.json exceeds the ${MOD_INFO_MAX_BYTES}-byte inflated size limit.`, 400);
      }
      throw new ModError('Mod info.json could not be decompressed.', 400);
    }
  } else {
    throw new ModError('Mod info.json uses an unsupported ZIP compression method.', 400);
  }

  if (inflated.length !== entry.uncompressed) {
    throw new ModError('Mod info.json inflated size does not match its ZIP header.', 400);
  }
  if (typeof zlib.crc32 === 'function' && zlib.crc32(inflated) !== entry.crc) {
    throw new ModError('Mod info.json failed CRC-32 verification.', 400);
  }

  let text;
  try {
    text = utf8Decoder.decode(inflated);
  } catch {
    throw new ModError('Mod info.json is not valid UTF-8.', 400);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ModError('Mod info.json is not valid JSON.', 400);
  }

  const folder = entry.name.split('/')[0];
  const info = parseModInfoObject(parsed);
  const warnings = [...info.warnings];
  if (folder !== info.name && folder !== `${info.name}_${info.version}`) {
    warnings.push(`Mod root folder "${folder}/" does not match "${info.name}/" or "${info.name}_${info.version}/"; Factorio may fail to load it.`);
  }
  return {
    ...info,
    warnings,
    folder,
    entryCount: structure.count,
    expandedBytes: structure.expanded,
  };
}

export function parseDependencySpec(raw) {
  if (typeof raw !== 'string') return null;
  const match = DEPENDENCY_RE.exec(raw);
  if (!match || match[2].length > 128) return null;
  const prefix = match[1] || '';
  const kind = prefix === '!'
    ? 'conflict'
    : (prefix === '?' || prefix === '(?)' ? 'optional' : 'required');
  return {
    raw: raw.trim(),
    kind,
    name: match[2],
    operator: match[3] || null,
    version: match[4] || null,
  };
}

function versionSatisfies(actual, operator, expected) {
  if (!operator || !expected) return true;
  const cmp = compareVersions(actual, expected);
  if (operator === '=') return cmp === 0;
  if (operator === '>=') return cmp >= 0;
  if (operator === '>') return cmp > 0;
  if (operator === '<=') return cmp <= 0;
  if (operator === '<') return cmp < 0;
  return true;
}

export function checkModCompatibility({ modInfo, serverVersion }) {
  const serverParts = parseSemverParts(serverVersion);
  if (!serverParts) {
    return {
      status: 'unknown',
      compatible: null,
      warning: 'Server Factorio version label is unknown; mod compatibility cannot be verified.',
    };
  }
  const target = modInfo?.factorio_version ?? null;
  if (!target) {
    return {
      status: 'unknown',
      compatible: null,
      warning: 'Mod does not declare factorio_version in info.json.',
    };
  }
  const modParts = parseSemverParts(target);
  if (!modParts) {
    return {
      status: 'unknown',
      compatible: null,
      warning: `Mod declares non-standard factorio_version "${target}".`,
    };
  }
  if (modParts[0] === serverParts[0] && modParts[1] === serverParts[1]) {
    return { status: 'compatible', compatible: true, warning: null };
  }
  if (modParts[0] === 2 && serverParts[0] === 2 && modParts[1] === 0 && serverParts[1] === 1) {
    return {
      status: 'warning',
      compatible: false,
      warning: `Mod targets Factorio ${target} while server runs ${serverVersion} (2.0 mods may require updates or verification for Factorio 2.1).`,
    };
  }
  return {
    status: 'incompatible',
    compatible: false,
    warning: `Mod targets Factorio ${target}, which is incompatible with server Factorio ${serverVersion}.`,
  };
}

export function checkModDependencies({ mods, bundledMods, serverVersion }) {
  const enabledVersions = new Map();
  for (const dlc of bundledMods) {
    if (dlc.enabled) {
      enabledVersions.set(dlc.name, dlc.name === 'base' ? serverVersion : serverVersion);
    }
  }
  for (const mod of mods) {
    if (mod.enabled && mod.name) {
      enabledVersions.set(mod.name, mod.version || null);
    }
  }

  const warnings = [];
  for (const mod of mods) {
    if (!mod.enabled || !Array.isArray(mod.dependencies)) continue;
    for (const rawDep of mod.dependencies) {
      const dep = parseDependencySpec(rawDep);
      if (!dep) continue;
      const isEnabled = enabledVersions.has(dep.name);
      if (dep.kind === 'conflict') {
        if (isEnabled) {
          warnings.push({
            modName: mod.name,
            dependency: dep.raw,
            type: 'conflict',
            message: `${mod.name} conflicts with enabled mod "${dep.name}" (${dep.raw}).`,
          });
        }
        continue;
      }
      if (dep.kind === 'optional') {
        if (isEnabled && dep.operator && dep.version) {
          const actual = enabledVersions.get(dep.name);
          if (actual && !versionSatisfies(actual, dep.operator, dep.version)) {
            warnings.push({
              modName: mod.name,
              dependency: dep.raw,
              type: 'version',
              message: `${mod.name} optional dependency "${dep.raw}" is not satisfied by ${dep.name} v${actual}.`,
            });
          }
        }
        continue;
      }
      if (!isEnabled) {
        warnings.push({
          modName: mod.name,
          dependency: dep.raw,
          type: 'missing',
          message: `${mod.name} requires "${dep.raw}", which is missing or disabled.`,
        });
        continue;
      }
      if (dep.operator && dep.version) {
        const actual = enabledVersions.get(dep.name);
        if (actual && !versionSatisfies(actual, dep.operator, dep.version)) {
          warnings.push({
            modName: mod.name,
            dependency: dep.raw,
            type: 'version',
            message: `${mod.name} requires "${dep.raw}", but enabled ${dep.name} is v${actual}.`,
          });
        }
      }
    }
  }
  return warnings;
}

function validMetaObject(meta, expectedName, expectedVersion) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || meta.version !== 1) return false;
  if (meta.name !== expectedName || meta.modVersion !== expectedVersion) return false;
  if (!validModName(meta.name) || !validModVersion(meta.modVersion)) return false;
  if (!Number.isSafeInteger(meta.size) || meta.size < 22 || meta.size > MOD_MAX_BYTES) return false;
  if (typeof meta.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(meta.sha256)) return false;
  if (typeof meta.filename !== 'string' || meta.filename !== `${meta.name}_${meta.modVersion}.zip`) return false;
  if (typeof meta.uploadedAt !== 'string') return false;
  if (!meta.info || typeof meta.info !== 'object' || Array.isArray(meta.info)) return false;
  return true;
}

function publicModEntry(meta) {
  return {
    name: meta.name,
    version: meta.modVersion,
    title: meta.info.title,
    author: meta.info.author ?? '',
    factorio_version: meta.info.factorio_version ?? null,
    dependencies: Array.isArray(meta.info.dependencies) ? meta.info.dependencies : [],
    warnings: Array.isArray(meta.info.warnings) ? meta.info.warnings : [],
    filename: meta.filename,
    size: meta.size,
    sha256: meta.sha256,
    uploadedAt: meta.uploadedAt,
  };
}

async function openDir(parent, name, { create = false, mount = null, optional = false, privateDir = true } = {}) {
  const path = parent === null ? name : descriptorPath(parent, name);
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  let handle;
  try {
    handle = await open(path, directoryFlags);
    const info = await handle.stat();
    if (!info.isDirectory()) throw new ModError('A required mod library directory is not a directory.', 409);
    if (privateDir && (info.uid !== process.geteuid() || (info.mode & 0o077))) {
      throw new ModError('The mod library directory permissions are not owner-only (0700).', 409);
    }
    if (mount !== null && await mountId(handle) !== mount) {
      throw new ModError('The mod library directory is on a foreign mount.', 409);
    }
    return handle;
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error instanceof ModError) throw error;
    if (error.code === 'ENOENT' && optional) return null;
    if (error.code === 'ELOOP' || error.code === 'ENOTDIR') {
      throw new ModError('A symlink or non-directory was found in the mod library path.', 409);
    }
    throw error;
  }
}

async function closeAll(handles) {
  await Promise.all(handles.filter(Boolean).map((handle) => handle.close().catch(() => {})));
}

async function readMetaPinned(dirHandle, metaFilename, mount) {
  let pin;
  let reader;
  try {
    pin = await openSaveMetadataDescriptor(dirHandle, metaFilename);
    const info = await pin.stat({ bigint: true });
    if (!info.isFile() || info.size === 0n || info.size > BigInt(MOD_INFO_MAX_BYTES * 2) || await mountId(pin) !== mount) {
      throw new ModError('Mod metadata file is invalid or on a foreign mount.', 409);
    }
    reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
    const opened = await reader.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
      throw new ModError('Mod metadata file changed while reading.', 409);
    }
    const buf = await readFully(reader, Number(opened.size), 0);
    return JSON.parse(buf.toString('utf8'));
  } finally {
    await reader?.close().catch(() => {});
    await pin?.close().catch(() => {});
  }
}

export class ModLibraryStore {
  #statfs;
  #now;
  #maxBytes;
  #reserveBytes;
  #queue = Promise.resolve();

  constructor({ statfsFn = statfs, nowFn = () => new Date(), maxBytes = MOD_MAX_BYTES, reserveBytes = 256 * MiB } = {}) {
    this.#statfs = statfsFn;
    this.#now = nowFn;
    this.#maxBytes = maxBytes;
    this.#reserveBytes = reserveBytes;
  }

  #serialized(task) {
    const run = this.#queue.then(task);
    this.#queue = run.catch(() => {});
    return run;
  }

  async #openLibrary(view, create) {
    const root = await openDir(null, view, { create: false, mount: null, optional: false, privateDir: true });
    const handles = [root];
    try {
      const mount = await mountId(root);
      let parent = root;
      for (const component of ['.manager', 'mods-library']) {
        const handle = await openDir(parent, component, { create, mount, optional: !create, privateDir: true });
        if (!handle) {
          return { root, mount, directory: null, handles };
        }
        if (create) await parent.sync();
        handles.push(handle);
        parent = handle;
      }
      return { root, mount, directory: parent, handles };
    } catch (error) {
      await closeAll(handles);
      throw error;
    }
  }

  async list(view) {
    if (!view) throw new ModError('Dedicated data view is not configured.', 409);
    let context;
    try {
      context = await this.#openLibrary(view, false);
      if (!context.directory) return [];
      const listing = await opendir(descriptorPath(context.directory));
      const metaFiles = [];
      let totalEntries = 0;
      try {
        for await (const entry of listing) {
          if (++totalEntries > MOD_LIBRARY_MAX_ENTRIES * 3) {
            throw new ModError('Mod library entry limit exceeded.', 409);
          }
          if (entry.name.endsWith('.meta.json') && !entry.name.startsWith('.')) {
            metaFiles.push(entry.name);
          }
        }
      } finally {
        await listing.close().catch(() => {});
      }

      const mods = [];
      for (const metaFilename of metaFiles) {
        const stem = metaFilename.slice(0, -'.meta.json'.length);
        const sepIdx = stem.lastIndexOf('_');
        if (sepIdx <= 0) continue;
        const name = stem.slice(0, sepIdx);
        const version = stem.slice(sepIdx + 1);
        if (!validModName(name) || !validModVersion(version)) continue;
        let zipPin;
        try {
          const meta = await readMetaPinned(context.directory, metaFilename, context.mount);
          if (!validMetaObject(meta, name, version)) continue;
          zipPin = await openSaveMetadataDescriptor(context.directory, meta.filename);
          const zipStat = await zipPin.stat({ bigint: true });
          if (!zipStat.isFile() || await mountId(zipPin) !== context.mount || zipStat.size !== BigInt(meta.size)) {
            continue;
          }
          mods.push(publicModEntry(meta));
        } catch {
          // Skip unreadable or orphaned entries cleanly.
        } finally {
          await zipPin?.close().catch(() => {});
        }
      }
      mods.sort(compareModEntries);
      return mods;
    } catch (error) {
      if (error instanceof ModError) throw error;
      throw new ModError('The mod library could not be listed.', 503);
    } finally {
      await closeAll(context?.handles ?? []);
    }
  }

  upload({ view, stream, maxBytes = this.#maxBytes }) {
    if (!view) throw new ModError('Dedicated data view is not configured.', 409);
    return this.#serialized(() => this.#uploadUnlocked({ view, stream, maxBytes }));
  }

  async #uploadUnlocked({ view, stream, maxBytes }) {
    let context;
    let tempZipName = null;
    let tempMetaName = null;
    let file;
    let metaHandle;
    try {
      context = await this.#openLibrary(view, true);
      const { directory, mount } = context;

      let existingCount = 0;
      const listing = await opendir(descriptorPath(directory));
      try {
        for await (const ignored of listing) {
          if (++existingCount >= MOD_LIBRARY_MAX_ENTRIES * 2) {
            throw new ModError('The mod library has reached its storage entry limit.', 409);
          }
        }
      } finally {
        await listing.close().catch(() => {});
      }

      const space = await this.#statfs(descriptorPath(directory));
      const free = Number(space.bavail) * Number(space.bsize);
      if (!Number.isFinite(free) || free < maxBytes + this.#reserveBytes) {
        throw new ModError('Insufficient free disk space for mod library upload and safety reserve.', 507);
      }

      const stageId = randomUUID();
      tempZipName = `.staging-${stageId}.zip`;
      tempMetaName = `.staging-${stageId}.meta.json`;
      file = await open(
        descriptorPath(directory, tempZipName),
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );

      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > maxBytes) {
          throw new ModError(`Mod archive exceeds the ${maxBytes}-byte upload limit.`, 413);
        }
        hash.update(chunk);
        for (let written = 0; written < chunk.length;) {
          written += (await file.write(chunk, written, chunk.length - written)).bytesWritten;
        }
      }
      await file.sync();
      const sha256 = hash.digest('hex');

      const beforeStat = await file.stat({ bigint: true });
      if (!beforeStat.isFile() || beforeStat.size !== BigInt(size) || await mountId(file) !== mount) {
        throw new ModError('The staged mod archive changed during validation.', 409);
      }

      const info = await readModInfoFromZipHandle(file, size);

      // Re-read staged archive to confirm durable bytes match SHA-256.
      const verification = createHash('sha256');
      const buf = Buffer.allocUnsafe(MiB);
      for (let position = 0; position < size;) {
        const { bytesRead } = await file.read(buf, 0, Math.min(buf.length, size - position), position);
        if (!bytesRead) throw new ModError('The staged mod archive changed during verification.', 409);
        verification.update(buf.subarray(0, bytesRead));
        position += bytesRead;
      }
      const afterStat = await file.stat({ bigint: true });
      if (verification.digest('hex') !== sha256
        || beforeStat.dev !== afterStat.dev || beforeStat.ino !== afterStat.ino
        || beforeStat.size !== afterStat.size || beforeStat.mtimeNs !== afterStat.mtimeNs
        || beforeStat.ctimeNs !== afterStat.ctimeNs) {
        throw new ModError('The staged mod archive changed during verification.', 409);
      }

      await file.close();
      file = undefined;

      const archiveName = `${info.name}_${info.version}.zip`;
      const metaFilename = `${info.name}_${info.version}.meta.json`;

      // Check existing entry for deduplication or conflict.
      let existingZip = null;
      let existingMeta = null;
      try {
        existingZip = await openSaveMetadataDescriptor(directory, archiveName);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      try {
        existingMeta = await readMetaPinned(directory, metaFilename, mount);
      } catch (error) {
        if (error.code !== 'ENOENT') existingMeta = 'invalid';
      }

      if (existingZip || existingMeta) {
        try {
          if (existingZip && existingMeta && existingMeta !== 'invalid'
            && validMetaObject(existingMeta, info.name, info.version)
            && existingMeta.sha256 === sha256 && existingMeta.size === size) {
            const existingStat = await existingZip.stat({ bigint: true });
            if (existingStat.isFile() && existingStat.size === BigInt(size) && await mountId(existingZip) === mount) {
              const warnings = Array.isArray(existingMeta.info.warnings) ? existingMeta.info.warnings : info.warnings;
              return { mod: publicModEntry(existingMeta), deduplicated: true, warnings };
            }
          }
          throw new ModError(
            `Mod "${info.name}" version ${info.version} already exists in the library with different bytes (SHA-256 conflict).`,
            409,
          );
        } finally {
          await existingZip?.close().catch(() => {});
        }
      }

      const metaRecord = {
        version: 1,
        name: info.name,
        modVersion: info.version,
        filename: archiveName,
        size,
        sha256,
        uploadedAt: this.#now().toISOString(),
        info: {
          name: info.name,
          version: info.version,
          title: info.title,
          author: info.author,
          factorio_version: info.factorio_version,
          dependencies: info.dependencies,
          warnings: info.warnings,
        },
      };

      metaHandle = await open(descriptorPath(directory, tempMetaName), createFlags, 0o600);
      await metaHandle.writeFile(`${JSON.stringify(metaRecord, null, 2)}\n`, 'utf8');
      await metaHandle.sync();
      await metaHandle.close();
      metaHandle = undefined;

      await rename(descriptorPath(directory, tempZipName), descriptorPath(directory, archiveName));
      tempZipName = null;
      await rename(descriptorPath(directory, tempMetaName), descriptorPath(directory, metaFilename));
      tempMetaName = null;
      await directory.sync();

      return { mod: publicModEntry(metaRecord), deduplicated: false, warnings: info.warnings };
    } catch (error) {
      if (error instanceof ModError) throw error;
      if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') {
        throw new ModError('Insufficient disk space while storing mod archive.', 507);
      }
      throw new ModError('Mod upload failed; the mod library was not modified.', 503);
    } finally {
      await metaHandle?.close().catch(() => {});
      await file?.close().catch(() => {});
      if (context?.directory) {
        if (tempZipName) await unlink(descriptorPath(context.directory, tempZipName)).catch(() => {});
        if (tempMetaName) await unlink(descriptorPath(context.directory, tempMetaName)).catch(() => {});
      }
      await closeAll(context?.handles ?? []);
    }
  }

  delete({ view, name, version }) {
    if (!view) throw new ModError('Dedicated data view is not configured.', 409);
    if (!validModName(name) || !validModVersion(version)) {
      throw new ModError('Invalid mod name or version.', 400);
    }
    return this.#serialized(() => this.#deleteUnlocked({ view, name, version }));
  }

  async #deleteUnlocked({ view, name, version }) {
    let context;
    try {
      context = await this.#openLibrary(view, false);
      if (!context.directory) {
        throw new ModError(`Mod "${name}" v${version} was not found in the library.`, 404);
      }
      const archiveName = `${name}_${version}.zip`;
      const metaFilename = `${name}_${version}.meta.json`;

      let foundAny = false;
      for (const fileName of [archiveName, metaFilename]) {
        let pin;
        try {
          pin = await openSaveMetadataDescriptor(context.directory, fileName);
          const stat = await pin.stat({ bigint: true });
          if (!stat.isFile() || await mountId(pin) !== context.mount) {
            throw new ModError(`Mod library entry "${fileName}" is not a regular file on the verified mount.`, 409);
          }
          foundAny = true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        } finally {
          await pin?.close().catch(() => {});
        }
      }
      if (!foundAny) {
        throw new ModError(`Mod "${name}" v${version} was not found in the library.`, 404);
      }

      for (const fileName of [archiveName, metaFilename]) {
        try {
          await unlink(descriptorPath(context.directory, fileName));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      await context.directory.sync();
      return { deleted: { name, version, filename: archiveName } };
    } catch (error) {
      if (error instanceof ModError) throw error;
      throw new ModError('Mod could not be deleted from the library.', 503);
    } finally {
      await closeAll(context?.handles ?? []);
    }
  }

  async openLibraryModForStaging({ view, name, version }) {
    if (!view) throw new ModError('Dedicated data view is not configured.', 409);
    if (!validModName(name) || !validModVersion(version)) {
      throw new ModError(`Invalid library mod reference "${name}" v${version}.`, 400);
    }
    let context;
    let pin;
    let reader;
    try {
      context = await this.#openLibrary(view, false);
      if (!context.directory) {
        throw new ModError(`Library mod "${name}" v${version} was not found.`, 404);
      }
      const archiveName = `${name}_${version}.zip`;
      const metaFilename = `${name}_${version}.meta.json`;
      let meta;
      try {
        meta = await readMetaPinned(context.directory, metaFilename, context.mount);
      } catch (error) {
        if (error.code === 'ENOENT') throw new ModError(`Library mod "${name}" v${version} was not found.`, 404);
        throw error;
      }
      if (!validMetaObject(meta, name, version)) {
        throw new ModError(`Library metadata for "${name}" v${version} is invalid.`, 409);
      }
      try {
        pin = await openSaveMetadataDescriptor(context.directory, archiveName);
      } catch (error) {
        if (error.code === 'ENOENT') throw new ModError(`Library mod archive "${archiveName}" is missing.`, 404);
        throw error;
      }
      const pinnedStat = await pin.stat({ bigint: true });
      if (!pinnedStat.isFile() || pinnedStat.size !== BigInt(meta.size) || await mountId(pin) !== context.mount) {
        throw new ModError(`Library mod archive "${archiveName}" changed or does not match metadata.`, 409);
      }
      reader = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
      const openedStat = await reader.stat({ bigint: true });
      if (!openedStat.isFile() || openedStat.dev !== pinnedStat.dev || openedStat.ino !== pinnedStat.ino
        || openedStat.size !== pinnedStat.size) {
        throw new ModError(`Library mod archive "${archiveName}" changed while opening.`, 409);
      }

      const info = await readModInfoFromZipHandle(reader, meta.size);
      if (info.name !== name || info.version !== version) {
        throw new ModError(`Library mod archive "${archiveName}" info.json does not match metadata.`, 409);
      }

      const hash = createHash('sha256');
      const buf = Buffer.allocUnsafe(MiB);
      for (let pos = 0; pos < meta.size;) {
        const { bytesRead } = await reader.read(buf, 0, Math.min(buf.length, meta.size - pos), pos);
        if (!bytesRead) throw new ModError(`Library mod archive "${archiveName}" ended unexpectedly.`, 409);
        hash.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
      if (hash.digest('hex') !== meta.sha256) {
        throw new ModError(`Library mod archive "${archiveName}" failed SHA-256 verification.`, 409);
      }

      return {
        name,
        version,
        filename: archiveName,
        size: meta.size,
        sha256: meta.sha256,
        info: meta.info,
        directory: context.directory,
        entry: {
          name: archiveName,
          size: meta.size,
          key: [openedStat.dev, openedStat.ino, openedStat.size, openedStat.mtimeNs, openedStat.ctimeNs].join(':'),
        },
        close: async () => {
          await reader?.close().catch(() => {});
          await pin?.close().catch(() => {});
          await closeAll(context?.handles ?? []);
        },
      };
    } catch (error) {
      await reader?.close().catch(() => {});
      await pin?.close().catch(() => {});
      await closeAll(context?.handles ?? []);
      if (error instanceof ModError) throw error;
      throw new ModError(`Library mod "${name}" v${version} could not be verified.`, 409);
    }
  }
}
