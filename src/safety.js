import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep, posix } from 'node:path';

function stable(value) {
  if (Array.isArray(value)) {
    return value.map(stable).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

function same(a, b) {
  return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
}

export function driftFor(server, registration) {
  const fields = ['name', 'image', 'imageId', 'version', 'restartPolicy', 'networkMode', 'mounts'];
  const changes = fields.filter((field) => !same(registration[field], server[field]))
    .map((field) => ({ field, previous: registration[field], current: server[field] }));
  if (registration.restartRetries === undefined || !same(registration.restartRetries, server.restartRetries)) {
    changes.push({ field: 'restartRetries', previous: registration.restartRetries ?? null, current: server.restartRetries });
  }
  if (registration.portBindings === undefined) {
    changes.push({ field: 'portBindings', previous: null, current: server.portBindings });
  } else if (!same(registration.portBindings, server.portBindings)) {
    changes.push({ field: 'portBindings', previous: registration.portBindings, current: server.portBindings });
  }
  if ((registration.mappingFingerprint ?? null) !== (server.mappingFingerprint ?? null)) {
    changes.push({ field: 'mappingFingerprint', previous: registration.mappingFingerprint ?? null, current: server.mappingFingerprint ?? null });
  }
  return changes;
}

function overlaps(a, b) {
  return a === b || a.startsWith(`${b === '/' ? '' : b}/`) || b.startsWith(`${a === '/' ? '' : a}/`);
}

function cleanAbsolute(path) {
  return typeof path === 'string' && posix.isAbsolute(path) && path !== '/'
    && posix.normalize(path) === path && !path.includes('\0');
}

function comparablePath(path) {
  return path === '/' || cleanAbsolute(path);
}

function dockerMount(mount) {
  return { type: mount?.Type, source: mount?.Source, destination: mount?.Destination,
    readWrite: mount?.RW, name: mount?.Name ?? null };
}

function effectiveSource(mount, volumes, issues) {
  if (mount.type === 'bind') return mount.source;
  if (mount.type !== 'volume' || typeof mount.name !== 'string' || !mount.name) {
    issues.add('A mount has unsupported or incomplete ownership metadata.');
    return null;
  }
  const volume = volumes?.get(mount.name);
  const options = volume?.Options;
  if (!volume || volume.Name !== mount.name || volume.Driver !== 'local' || volume.Scope !== 'local'
    || !cleanAbsolute(mount.source) || volume.Mountpoint !== mount.source
    || !options || typeof options !== 'object'
    || Array.isArray(options) || Object.keys(options).sort().join(',') !== 'device,o,type'
    || options.type !== 'none' || options.o !== 'bind' || !cleanAbsolute(options.device)) {
    issues.add('A named volume is unavailable or is not a supported local bind-backed volume.');
    return null;
  }
  return options.device;
}

export function hostDataRootFor(context) {
  const selfMounts = Array.isArray(context?.self?.Mounts) ? context.self.Mounts : [];
  const selfMount = selfMounts.filter((item) => item?.Destination === context?.view);
  if (selfMount.length !== 1 || selfMount[0].Type !== 'bind' || !cleanAbsolute(selfMount[0].Source)) return null;
  return selfMount[0].Source;
}

export function dataDirectoryFor(server, context) {
  const mount = server.mounts?.length === 1 ? server.mounts[0] : null;
  const root = hostDataRootFor(context);
  if (!mount || mount.destination !== '/factorio' || mount.readWrite !== true || !root) return null;
  const issues = new Set();
  const source = effectiveSource(mount, context.volumes, issues);
  if (issues.size || !source?.startsWith(`${root}/`)) return null;
  const child = source.slice(root.length + 1);
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(child) ? { view: context.view, child } : null;
}

async function checkView(view, issues, readMountInfo = () => readFile('/proc/self/mountinfo', 'utf8')) {
  try {
    if (!cleanAbsolute(view) || await realpath(view) !== view) throw new Error();
    const info = await lstat(view);
    if (!info.isDirectory() || info.uid !== process.getuid() || info.uid === 0 || (info.mode & 0o077)) {
      issues.add('The dedicated data view must be owned by the non-root manager UID and have mode 0700 or stricter.');
      return false;
    }
    const mounts = await readMountInfo();
    let viewMounts = 0;
    let filesystemType = null;
    for (const line of mounts.trim().split('\n')) {
      const fields = line.split(' ');
      const encoded = fields[4];
      if (!encoded) throw new Error();
      const target = encoded.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
      if (target === view) {
        viewMounts++;
        const separator = fields.indexOf('-');
        filesystemType = separator >= 6 && fields.length >= separator + 4 ? fields[separator + 1] : null;
      }
      if (target.startsWith(`${view}/`)) {
        issues.add('Nested filesystem mounts in the dedicated data view are unsupported.');
        return false;
      }
    }
    if (viewMounts !== 1) {
      issues.add('The dedicated data view is not a unique filesystem mount.');
      return false;
    }
    if (!['ext4', 'xfs', 'btrfs', 'zfs'].includes(filesystemType)) {
      issues.add('The dedicated data view has an unsupported or unknown filesystem type; use a local ext4, xfs, btrfs, or zfs filesystem.');
      return false;
    }
    return true;
  } catch {
    issues.add('The dedicated data view or its filesystem mount information is unavailable or ambiguous.');
    return false;
  }
}

async function checkServerDirectory(path, issues, inspect = lstat) {
  try {
    if (process.getuid() !== process.geteuid() || process.getgid() !== process.getegid()) {
      issues.add('Manager real and effective UID/GID must match to check directory access.');
      return;
    }
    const info = await inspect(path);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.geteuid()) {
      issues.add('The server data directory must be a directory owned by the manager UID.');
      return;
    }
    await access(path, constants.W_OK | constants.X_OK);
  } catch {
    issues.add('The server data directory must be writable and searchable by the manager UID.');
  }
}

async function mappedPath(source, root, view, issues) {
  if (!cleanAbsolute(source)) {
    issues.add('A host mount source is invalid or ambiguous.');
    return null;
  }
  if (!root || !view || !source.startsWith(`${root}/`)) {
    issues.add('A mount outside the dedicated data directory cannot be checked for aliases.');
    return null;
  }
  const parts = source.slice(root.length + 1).split('/');
  let path = view;
  try {
    for (const part of parts) {
      path = join(path, part);
      const info = await lstat(path);
      if (info.isSymbolicLink()) {
        issues.add('Symlinks in a mapped mount path are unsupported.');
        const target = await realpath(path);
        const rel = relative(view, target);
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          issues.add('A mapped mount path escapes the dedicated data view.');
          return null;
        }
      }
      if (!info.isDirectory() && !info.isSymbolicLink()) {
        issues.add('A mapped mount source is not a directory.');
        return null;
      }
    }
    const canonical = await realpath(path);
    const rel = relative(view, canonical);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      issues.add('A mapped mount path escapes the dedicated data view.');
      return null;
    }
    return canonical;
  } catch {
    issues.add('A mapped mount path could not be resolved or accessed.');
    return null;
  }
}

export async function ownershipFor(server, containers, context = null) {
  const conflicts = new Set();
  const issues = new Set();
  const view = context?.view;
  const self = context?.self;
  const selfId = context?.selfId;
  const selfMounts = Array.isArray(self?.Mounts) ? self.Mounts.map(dockerMount) : [];
  const dataMounts = selfMounts.filter((mount) => mount.destination === view);
  const dataMountDetails = Array.isArray(self?.Mounts)
    ? self.Mounts.filter((mount) => mount?.Destination === view) : [];
  const selfMappingValid = Boolean(view && /^[a-f0-9]{12,64}$/.test(selfId ?? '')
    && typeof self?.Id === 'string' && /^[a-f0-9]{64}$/.test(self.Id)
    && self.Id.startsWith(selfId) && self?.Config?.Hostname === selfId && dataMounts.length === 1
    && dataMounts[0].type === 'bind' && cleanAbsolute(dataMounts[0].source)
    && dataMounts[0].readWrite === true && dataMountDetails[0]?.Propagation === 'rprivate');
  let root = null;
  if (context && (context.daemon?.osType !== 'linux' || !Array.isArray(context.daemon?.securityOptions)
    || context.daemon.securityOptions.some((option) => typeof option !== 'string'
      || /^name=(?:rootless|userns)(?:,|$)/.test(option)))) {
    issues.add('A rootful Linux Docker daemon without user namespace remapping is required.');
  }
  if (!context || !view) {
    issues.add('Configure the dedicated data directory and manager self-inspection to check ownership.');
  } else if (!selfMappingValid) {
    issues.add('Manager self-inspection does not identify one writable dedicated data bind mount.');
  } else if (await checkView(view, issues, context.readMountInfo)) {
    root = dataMounts[0].source;
  }

  const ownMounts = Array.isArray(server.mounts) ? server.mounts : [];
  if (ownMounts.length !== 1 || ownMounts[0]?.destination !== '/factorio' || ownMounts[0]?.readWrite !== true) {
    issues.add('A supported server needs exactly one writable persistent mount at /factorio.');
  }
  const own = await Promise.all(ownMounts.map(async (mount) => {
    const source = effectiveSource(mount, context?.volumes, issues);
    if (root && source?.startsWith(`${root}/`)
      && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(source.slice(root.length + 1))) {
      issues.add('The server data mount must be a non-hidden immediate child of the dedicated directory.');
    }
    const canonical = await mappedPath(source, root, view, issues);
    if (canonical) await checkServerDirectory(canonical, issues, context?.inspectServerDirectory);
    return { ...mount, effective: source, canonical };
  }));
  for (let i = 0; i < own.length; i++) {
    for (let j = i + 1; j < own.length; j++) {
      if ((own[i].effective && own[j].effective && overlaps(own[i].effective, own[j].effective))
        || (own[i].canonical && own[j].canonical && overlaps(own[i].canonical, own[j].canonical))) {
        conflicts.add('The server has overlapping mounts.');
      }
    }
  }

  if (!Array.isArray(containers)) {
    issues.add('Docker container inventory is unavailable.');
    containers = [];
  }
  const ownSummary = containers.find((container) => container.Id === server.id);
  if (!Array.isArray(ownSummary?.Mounts) || !same(ownSummary.Mounts.map(dockerMount), ownMounts)) {
    issues.add('The server mount list changed or is incomplete during inspection.');
  }
  const selfSummary = containers.find((container) => container.Id === self?.Id);
  if (selfMappingValid && (!Array.isArray(selfSummary?.Mounts) || !same(selfSummary.Mounts.map(dockerMount), selfMounts))) {
    issues.add('The manager mount list changed or is incomplete during inspection.');
  }
  for (const container of containers) {
    if (container.Id === server.id) continue;
    if (typeof container.Id !== 'string' || !Array.isArray(container.Mounts)) {
      issues.add('Docker returned incomplete mount information for another container.');
      continue;
    }
    for (const raw of container.Mounts) {
      if (!raw || typeof raw !== 'object') {
        issues.add('Another container has incomplete mount metadata.');
        continue;
      }
      const other = dockerMount(raw);
      if (typeof other.destination !== 'string' || !posix.isAbsolute(other.destination)
        || posix.normalize(other.destination) !== other.destination || typeof other.readWrite !== 'boolean') {
        issues.add('Another container has incomplete mount metadata.');
      }
      if (container.Id === self?.Id && selfMappingValid && other.destination === view && same(other, dataMounts[0])) continue;
      if (container.Id === self?.Id && other.type === 'bind' && other.destination === context?.socketPath) {
        try {
          if (cleanAbsolute(other.source) && (await lstat(context.socketPath)).isSocket()) {
            if (own.some((mount) => cleanAbsolute(mount.effective) && overlaps(mount.effective, other.source))) {
              conflicts.add('The manager socket source overlaps server data.');
            }
            continue;
          }
        } catch { /* Treat inaccessible sockets as unknown mounts. */ }
      }
      if (container.Id === self?.Id && other.type === 'bind' && other.readWrite === false && other.destination === '/config') {
        try {
          const configStat = await lstat(context?.configDir ?? '/config');
          if (cleanAbsolute(other.source) && configStat.isDirectory() && !configStat.isSymbolicLink()) {
            if (own.some((mount) => cleanAbsolute(mount.effective) && overlaps(mount.effective, other.source))) {
              conflicts.add('The manager config mount overlaps server data.');
            }
            continue;
          }
        } catch { /* Treat inaccessible config mounts as unknown mounts. */ }
      }
      if (other.type === 'tmpfs') continue;
      const source = effectiveSource(other, context?.volumes, issues);
      const canonical = await mappedPath(source, root, view, issues);
      for (const mount of own) {
        const sameVolume = mount.type === 'volume' && other.type === 'volume'
          && mount.name && mount.name === other.name;
        const samePath = source && mount.effective && comparablePath(source) && comparablePath(mount.effective)
          && overlaps(source, mount.effective);
        const sameRaw = comparablePath(other.source) && comparablePath(mount.source)
          && overlaps(other.source, mount.source);
        const sameResolved = mount.canonical && canonical && overlaps(mount.canonical, canonical);
        if (sameVolume || samePath || sameRaw || sameResolved) {
          conflicts.add(`Container ${container.Id.slice(0, 12)} has an overlapping mount.`);
        }
      }
    }
  }
  const status = conflicts.size ? 'conflict' : issues.size ? 'unverified' : 'verified';
  const mappingFingerprint = status === 'verified' && own.some((mount) => mount.type === 'volume')
    ? createHash('sha256').update(JSON.stringify(stable(own.map(({ type, name, source, effective }) => (
      { type, name, source, effective }
    ))))).digest('hex') : null;
  return { status, conflicts: [...conflicts].sort(), issues: [...issues].sort(), mappingFingerprint };
}

export function reviewToken(server, registration, ownership) {
  const fields = ['id', 'name', 'image', 'imageId', 'version', 'restartPolicy', 'restartRetries', 'networkMode', 'mounts', 'portBindings', 'mappingFingerprint'];
  const snapshot = Object.fromEntries(fields.map((field) => [field, server[field]]));
  const portConflicts = (server.networking?.conflicts ?? []).map((conflict) => conflict.message);
  return createHash('sha256').update(JSON.stringify(stable({ snapshot, registration, ownership, portConflicts }))).digest('hex');
}

export function controlToken(server, registration, ownership, action) {
  const fields = ['id', 'name', 'image', 'imageId', 'version', 'state', 'startedAt', 'finishedAt', 'exitCode',
    'restartPolicy', 'restartRetries', 'networkMode', 'mounts', 'portBindings', 'mappingFingerprint'];
  const snapshot = Object.fromEntries(fields.map((field) => [field, server[field]]));
  const portConflicts = (server.networking?.conflicts ?? []).map((conflict) => conflict.message);
  return createHash('sha256').update(JSON.stringify(stable({ action, snapshot, registration, ownership, portConflicts }))).digest('hex');
}
