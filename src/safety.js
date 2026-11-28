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

function isDisjointExternalVolume(other, volumes, root) {
  if (!root || other?.type !== 'volume') return false;
  if (other.source !== undefined && other.source !== null && other.source !== '') {
    if (!cleanAbsolute(other.source) || overlaps(other.source, root)) return false;
  }
  const volume = typeof other.name === 'string' && other.name ? volumes?.get(other.name) : null;
  if (volume) {
    if (typeof volume.Mountpoint === 'string' && volume.Mountpoint !== '') {
      if (!cleanAbsolute(volume.Mountpoint) || overlaps(volume.Mountpoint, root)) return false;
    }
    if (volume.Options && typeof volume.Options === 'object' && !Array.isArray(volume.Options)
      && typeof volume.Options.device === 'string' && posix.isAbsolute(volume.Options.device)) {
      if (!cleanAbsolute(volume.Options.device) || overlaps(volume.Options.device, root)) return false;
    }
  }
  return true;
}

function declaredVolumeDevice(other, volumes) {
  if (other?.type !== 'volume' || typeof other.name !== 'string' || !other.name) return null;
  const device = volumes?.get(other.name)?.Options?.device;
  return typeof device === 'string' && comparablePath(device) ? device : null;
}

function containerNameOf(container) {
  const raw = Array.isArray(container?.Names) ? container.Names[0] : container?.Name;
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^\/+/, '').trim();
  return cleaned || null;
}

function isPreviousManagerSwarmTask(container, self) {
  const selfServiceId = typeof self?.Config?.Labels?.['com.docker.swarm.service.id'] === 'string'
    ? self.Config.Labels['com.docker.swarm.service.id'] : '';
  const otherServiceId = typeof container?.Labels?.['com.docker.swarm.service.id'] === 'string'
    ? container.Labels['com.docker.swarm.service.id'] : '';
  return Boolean(selfServiceId && otherServiceId === selfServiceId
    && container?.Id && container.Id !== self?.Id
    && container?.State !== 'running');
}

function describeContainer(container, self = null) {
  const id = typeof container?.Id === 'string' && container.Id.length >= 12 ? container.Id.slice(0, 12) : null;
  const name = containerNameOf(container);
  const state = typeof container?.State === 'string' && container.State ? container.State : null;
  const isPreviousManagerTask = self ? isPreviousManagerSwarmTask(container, self) : false;
  const metaParts = [id, state].filter(Boolean);
  let label = name ? `Container "${name}"` : (id ? `Container ${id}` : 'Another container');
  if (name && metaParts.length) label += ` (${metaParts.join(', ')})`;
  else if (!name && state) label += ` (${state})`;
  if (isPreviousManagerTask) label += ' [previous manager Swarm task]';
  return { id, name, state, isPreviousManagerTask, label };
}

function describeMount(mount) {
  const dest = mount?.destination ?? '?';
  if (mount?.type === 'volume') return `volume "${mount.name || 'unnamed'}" -> ${dest}`;
  if (mount?.type === 'bind') return `bind "${mount.source ?? '?'}" -> ${dest}`;
  return `${mount?.type ?? 'unknown'} mount -> ${dest}`;
}

const SCOPE_ORDER = { server: 0, manager: 1, 'other-container': 2 };

function createOwnershipCollector() {
  const conflicts = new Set();
  const issues = new Set();
  const diagnosticMap = new Map();

  function record(severity, entry) {
    const normalizedSeverity = severity === 'conflict' ? 'conflict' : 'issue';
    if (normalizedSeverity === 'conflict') conflicts.add(entry.message);
    else issues.add(entry.message);

    const normalized = {
      severity: normalizedSeverity,
      scope: entry.scope ?? 'manager',
      code: entry.code ?? 'ownership_issue',
      resolution: entry.resolution ?? 'host-config',
      containerName: entry.containerName ?? null,
      containerId: entry.containerId ?? null,
      containerState: entry.containerState ?? null,
      mountType: entry.mountType ?? null,
      mountSource: entry.mountSource ?? null,
      mountDestination: entry.mountDestination ?? null,
      volumeName: entry.volumeName ?? null,
      message: entry.message,
      hint: entry.hint ?? null,
    };
    const key = JSON.stringify([
      normalized.severity,
      normalized.scope,
      normalized.code,
      normalized.containerId,
      normalized.mountDestination,
      normalized.mountSource,
      normalized.volumeName,
      normalized.message,
    ]);
    if (!diagnosticMap.has(key)) diagnosticMap.set(key, normalized);
  }

  function sortedDiagnostics() {
    return [...diagnosticMap.values()]
      .sort((a, b) => {
        if (a.severity !== b.severity) return a.severity === 'conflict' ? -1 : 1;
        const scopeDiff = (SCOPE_ORDER[a.scope] ?? 9) - (SCOPE_ORDER[b.scope] ?? 9);
        if (scopeDiff !== 0) return scopeDiff;
        return (a.containerId ?? '').localeCompare(b.containerId ?? '')
          || (a.mountDestination ?? '').localeCompare(b.mountDestination ?? '')
          || a.code.localeCompare(b.code)
          || a.message.localeCompare(b.message);
      })
      .slice(0, 50);
  }

  return { conflicts, issues, record, sortedDiagnostics };
}

function mountDiagnosticFields(mount, containerMeta = null) {
  return {
    containerName: containerMeta?.name ?? null,
    containerId: containerMeta?.id ?? null,
    containerState: containerMeta?.state ?? null,
    mountType: typeof mount?.type === 'string' ? mount.type : null,
    mountSource: typeof mount?.source === 'string' ? mount.source : null,
    mountDestination: typeof mount?.destination === 'string' ? mount.destination : null,
    volumeName: typeof mount?.name === 'string' ? mount.name : null,
  };
}

function effectiveSource(mount, volumes, issues, meta = null) {
  if (mount.type === 'bind') return mount.source;
  const scope = meta?.scope ?? 'server';
  const prefix = meta?.prefix ?? 'This server';
  const mountDesc = describeMount(mount);
  const fields = mountDiagnosticFields(mount, meta?.containerMeta);
  if (mount.type !== 'volume' || typeof mount.name !== 'string' || !mount.name) {
    const message = `${prefix} has unsupported mount type "${mount.type ?? 'unknown'}" (${mountDesc}).`;
    if (meta?.report) {
      meta.report('issue', {
        scope,
        code: 'unsupported_mount_type',
        resolution: scope === 'other-container' ? 'manager-logic' : 'host-config',
        ...fields,
        message,
        hint: scope === 'other-container'
          ? 'Another container uses a mount type other than a host bind or local bind-backed volume. Strict dedicated-host verification cannot inspect it without shared-host exemption logic.'
          : 'Configure this Factorio server to use a single writable host bind mount (or local bind-backed volume) at /factorio.',
      });
    } else {
      issues.add('A mount has unsupported or incomplete ownership metadata.');
    }
    return null;
  }
  const volume = volumes?.get(mount.name);
  const options = volume?.Options;
  if (!volume || volume.Name !== mount.name || volume.Driver !== 'local' || volume.Scope !== 'local'
    || !cleanAbsolute(mount.source) || volume.Mountpoint !== mount.source
    || !options || typeof options !== 'object'
    || Array.isArray(options) || Object.keys(options).sort().join(',') !== 'device,o,type'
    || options.type !== 'none' || options.o !== 'bind' || !cleanAbsolute(options.device)) {
    if (meta?.suppressUnsupportedNamedVolume) return null;
    const message = `${prefix} uses ${mountDesc}, which is unavailable or is not a supported local bind-backed volume.`;
    if (meta?.report) {
      meta.report('issue', {
        scope,
        code: 'unsupported_named_volume',
        resolution: scope === 'other-container' ? 'manager-logic' : 'host-config',
        ...fields,
        message,
        hint: scope === 'other-container'
          ? `Volume "${mount.name}" is on another container and is not a local bind-backed Docker volume (driver=local, o=bind). Set ALLOW_SHARED_HOST=1 on the manager if unrelated host apps run alongside Factorio.`
          : `Replace named volume "${mount.name}" with a host bind mount under the dedicated data directory (or a local volume created with type=none, o=bind, device=<dedicated-dir>/<server>).`,
      });
    } else {
      issues.add('A named volume is unavailable or is not a supported local bind-backed volume.');
    }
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

async function checkView(view, report, readMountInfo = () => readFile('/proc/self/mountinfo', 'utf8'), managerMeta = null) {
  const baseFields = {
    scope: 'manager',
    containerName: managerMeta?.name ?? null,
    containerId: managerMeta?.id ?? null,
    containerState: managerMeta?.state ?? null,
    mountType: 'bind',
    mountSource: null,
    mountDestination: typeof view === 'string' ? view : null,
    volumeName: null,
  };
  try {
    if (!cleanAbsolute(view) || await realpath(view) !== view) throw new Error();
    const info = await lstat(view);
    const expectedUid = process.getuid();
    if (!info.isDirectory() || info.uid !== expectedUid || info.uid === 0 || (info.mode & 0o077)) {
      const actualMode = (info.mode & 0o7777).toString(8).padStart(4, '0');
      report('issue', {
        ...baseFields,
        code: 'invalid_view_permissions',
        resolution: 'host-config',
        message: `The dedicated data view (${view}) must be owned by the non-root manager UID (${expectedUid}) and have mode 0700 or stricter (found UID ${info.uid}, mode ${actualMode}).`,
        hint: `On the Docker host, set ownership and permissions on the host directory mounted at ${view} (e.g., chown ${expectedUid}:${process.getgid()} <host-dir> && chmod 700 <host-dir>) and run the manager as non-root UID ${expectedUid}.`,
      });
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
        report('issue', {
          ...baseFields,
          code: 'nested_view_mount',
          resolution: 'host-or-manager',
          mountDestination: target,
          message: `Nested filesystem mount "${target}" in the dedicated data view (${view}) is unsupported.`,
          hint: `Ensure the host path mounted to ${view} does not contain nested child mounts or ZFS child datasets mounted inside it (or use a single flat dataset/directory for Factorio servers).`,
        });
        return false;
      }
    }
    if (viewMounts !== 1) {
      report('issue', {
        ...baseFields,
        code: 'non_unique_view_mount',
        resolution: 'host-config',
        message: `The dedicated data view (${view}) is not a unique filesystem mount (found ${viewMounts} mount entries).`,
        hint: `Mount exactly one host bind directory at ${view} inside the manager container with propagation rprivate.`,
      });
      return false;
    }
    if (!['ext4', 'xfs', 'btrfs', 'zfs'].includes(filesystemType)) {
      report('issue', {
        ...baseFields,
        code: 'unsupported_view_filesystem',
        resolution: 'host-or-manager',
        message: `The dedicated data view (${view}) has an unsupported or unknown filesystem type (${filesystemType ?? 'unknown'}); use a local ext4, xfs, btrfs, or zfs filesystem.`,
        hint: 'Back the dedicated data directory with a local ext4, xfs, btrfs, or zfs filesystem (network filesystems such as NFS/CIFS are rejected unless explicitly supported).',
      });
      return false;
    }
    return true;
  } catch {
    report('issue', {
      ...baseFields,
      code: 'view_mountinfo_unavailable',
      resolution: 'host-config',
      message: `The dedicated data view (${view ?? 'unset'}) or its filesystem mount information is unavailable or ambiguous.`,
      hint: 'Verify the manager container has a readable, non-symlinked bind mount at the configured dedicated data path and /proc/self/mountinfo is accessible.',
    });
    return false;
  }
}

async function checkServerDirectory(path, report, inspect = lstat, serverMeta = null) {
  const baseFields = {
    scope: 'server',
    containerName: serverMeta?.name ?? null,
    containerId: serverMeta?.id ?? null,
    containerState: serverMeta?.state ?? null,
    mountType: 'bind',
    mountSource: path,
    mountDestination: '/factorio',
    volumeName: null,
  };
  try {
    if (process.getuid() !== process.geteuid() || process.getgid() !== process.getegid()) {
      report('issue', {
        ...baseFields,
        code: 'uid_gid_mismatch',
        resolution: 'host-config',
        message: 'Manager real and effective UID/GID must match to check directory access.',
        hint: 'Run the manager process without setuid/setgid elevation.',
      });
      return;
    }
    const info = await inspect(path);
    const expectedUid = process.geteuid();
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== expectedUid) {
      report('issue', {
        ...baseFields,
        code: 'server_dir_wrong_owner',
        resolution: 'host-config',
        message: `The server data directory (${path}) must be a directory owned by the manager UID (${expectedUid}; found UID ${info.uid}).`,
        hint: `On the host, chown ${expectedUid}:${process.getegid()} <server-data-dir> and ensure it is a real directory, not a symlink.`,
      });
      return;
    }
    await access(path, constants.W_OK | constants.X_OK);
  } catch {
    report('issue', {
      ...baseFields,
      code: 'server_dir_not_writable',
      resolution: 'host-config',
      message: `The server data directory (${path}) must be writable and searchable by the manager UID (${process.geteuid()}).`,
      hint: `On the host, ensure mode allows owner read/write/execute (e.g., chmod 700 <server-data-dir>) and UID ${process.geteuid()} owns it.`,
    });
  }
}

async function mappedPath(source, root, view, report, meta = null) {
  const scope = meta?.scope ?? 'server';
  const prefix = meta?.prefix ?? 'This server';
  const mountDesc = meta?.mount ? describeMount(meta.mount) : `path "${source ?? '?'}"`;
  const fields = mountDiagnosticFields(meta?.mount, meta?.containerMeta);
  if (!cleanAbsolute(source)) {
    report('issue', {
      scope,
      code: 'invalid_mount_source',
      resolution: 'host-config',
      ...fields,
      message: `${prefix} has an invalid or ambiguous host mount source (${mountDesc}).`,
      hint: scope === 'other-container'
        ? 'Another container has a relative, root, or unnormalized bind source path that cannot be verified safely.'
        : 'Use a clean, normalized absolute host directory path for this Factorio server bind mount.',
    });
    return null;
  }
  if (!root || !view || !source.startsWith(`${root}/`)) {
    const rootNote = root ? ` (${root})` : ' (dedicated data root is unavailable)';
    report('issue', {
      scope,
      code: 'mount_outside_root',
      resolution: scope === 'other-container' ? 'manager-logic' : 'host-config',
      ...fields,
      message: `${prefix} mounts ${mountDesc}, which is outside the dedicated data directory${rootNote} and cannot be checked for aliases.`,
      hint: scope === 'other-container'
        ? (root
          ? `This unrelated container mounts a path outside ${root}. In strict dedicated-host mode every bind mount on the Docker daemon is checked for symlink/path aliases; set ALLOW_SHARED_HOST=1 on the manager to allow disjoint mounts on unrelated host containers, or isolate Factorio on its own Docker host.`
          : 'Resolve manager dedicated-data mount verification issues first so the manager knows the dedicated host root path.')
        : (root
          ? `Move or bind this server's /factorio data into an immediate subdirectory under ${root} (for example, ${root}/<server-name>:/factorio).`
          : 'Fix the manager dedicated data mount first so server paths can be mapped against the host data root.'),
    });
    return null;
  }
  const parts = source.slice(root.length + 1).split('/');
  let path = view;
  try {
    for (const part of parts) {
      path = join(path, part);
      const info = await lstat(path);
      if (info.isSymbolicLink()) {
        report('issue', {
          scope,
          code: 'symlink_in_mount',
          resolution: 'host-config',
          ...fields,
          message: `${prefix} uses ${mountDesc}, where Symlinks in a mapped mount path are unsupported.`,
          hint: `Replace the symlink at ${path} on the host with a real directory path before mounting.`,
        });
        const target = await realpath(path);
        const rel = relative(view, target);
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          report('issue', {
            scope,
            code: 'mapped_mount_escapes_view',
            resolution: 'host-config',
            ...fields,
            message: `${prefix} has a mapped mount path (${mountDesc}) that escapes the dedicated data view.`,
            hint: `Ensure no symlinks under ${root} point outside the dedicated data directory.`,
          });
          return null;
        }
      }
      if (!info.isDirectory() && !info.isSymbolicLink()) {
        report('issue', {
          scope,
          code: 'mapped_mount_not_directory',
          resolution: 'host-config',
          ...fields,
          message: `${prefix} has a mapped mount source (${mountDesc}) that is not a directory.`,
          hint: 'Mount a directory (not a file, socket, or FIFO) for persistent server data.',
        });
        return null;
      }
    }
    const canonical = await realpath(path);
    const rel = relative(view, canonical);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      report('issue', {
        scope,
        code: 'mapped_mount_escapes_view',
        resolution: 'host-config',
        ...fields,
        message: `${prefix} has a mapped mount path (${mountDesc}) that escapes the dedicated data view.`,
        hint: `Keep all mount targets inside ${root} without escaping symlinks.`,
      });
      return null;
    }
    return canonical;
  } catch {
    report('issue', {
      scope,
      code: 'mapped_mount_inaccessible',
      resolution: 'host-config',
      ...fields,
      message: `${prefix} has a mapped mount path (${mountDesc}) that could not be resolved or accessed.`,
      hint: `Ensure the directory exists on the host under ${root} and is traversable by UID ${process.geteuid()}.`,
    });
    return null;
  }
}

export async function ownershipFor(server, containers, context = null) {
  const { conflicts, issues, record, sortedDiagnostics } = createOwnershipCollector();
  const allowSharedHost = Boolean(context?.allowSharedHost);
  const view = context?.view;
  const self = context?.self;
  const selfId = context?.selfId;
  const managerMeta = self ? describeContainer({
    Id: self.Id,
    Name: self.Name,
    State: self.State?.Status ?? (typeof self.State === 'string' ? self.State : 'running'),
  }) : null;
  const serverMeta = {
    id: typeof server?.id === 'string' && server.id.length >= 12 ? server.id.slice(0, 12) : null,
    name: typeof server?.name === 'string' && server.name ? server.name : null,
    state: typeof server?.state === 'string' && server.state ? server.state : null,
  };
  const serverPrefix = serverMeta.name ? `Server "${serverMeta.name}"` : 'This server';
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
    record('issue', {
      scope: 'manager',
      code: 'unsupported_daemon_security',
      resolution: 'host-config',
      containerName: managerMeta?.name ?? null,
      containerId: managerMeta?.id ?? null,
      containerState: managerMeta?.state ?? null,
      message: 'A rootful Linux Docker daemon without user namespace remapping is required.',
      hint: 'Run the manager against a rootful Linux Docker engine with userns-remap disabled.',
    });
  }
  if (!context || !view) {
    record('issue', {
      scope: 'manager',
      code: 'view_not_configured',
      resolution: 'host-config',
      containerName: managerMeta?.name ?? null,
      containerId: managerMeta?.id ?? null,
      containerState: managerMeta?.state ?? null,
      message: 'Configure the dedicated data directory and manager self-inspection to check ownership.',
      hint: 'Enable dedicated data mode and bind-mount the managed data directory into the manager container.',
    });
  } else if (!selfMappingValid) {
    const reasons = [];
    if (!self?.Id || !selfId || !self.Id.startsWith(selfId) || self?.Config?.Hostname !== selfId) {
      reasons.push('container hostname does not match the manager container ID');
    }
    if (dataMounts.length !== 1) {
      reasons.push(`found ${dataMounts.length} mounts at ${view} instead of 1`);
    } else {
      if (dataMounts[0].type !== 'bind') reasons.push(`mount type at ${view} is "${dataMounts[0].type}" instead of "bind"`);
      if (!dataMounts[0].readWrite) reasons.push(`mount at ${view} is read-only`);
      if (dataMountDetails[0]?.Propagation !== 'rprivate') {
        reasons.push(`mount propagation is "${dataMountDetails[0]?.Propagation ?? 'unknown'}" instead of "rprivate"`);
      }
    }
    record('issue', {
      scope: 'manager',
      code: 'invalid_self_mapping',
      resolution: 'host-config',
      ...mountDiagnosticFields(dataMounts[0], managerMeta),
      mountDestination: view,
      message: `Manager self-inspection does not identify one writable dedicated data bind mount${reasons.length ? ` (${reasons.join('; ')})` : ''}.`,
      hint: `Ensure the manager stack/compose mounts a single writable host bind directory at ${view} with default rprivate propagation.`,
    });
  } else if (await checkView(view, record, context.readMountInfo, managerMeta)) {
    root = dataMounts[0].source;
  }

  const ownMounts = Array.isArray(server.mounts) ? server.mounts : [];
  if (ownMounts.length !== 1 || ownMounts[0]?.destination !== '/factorio' || ownMounts[0]?.readWrite !== true) {
    record('issue', {
      scope: 'server',
      code: 'invalid_server_mount_layout',
      resolution: 'host-config',
      ...mountDiagnosticFields(ownMounts[0], serverMeta),
      message: `${serverPrefix} needs exactly one writable persistent mount at /factorio (found ${ownMounts.length} mount(s)).`,
      hint: 'Configure the Factorio container with exactly one read-write mount pointing to /factorio.',
    });
  }
  const own = await Promise.all(ownMounts.map(async (mount) => {
    const mountMeta = { scope: 'server', prefix: serverPrefix, containerMeta: serverMeta, mount, report: record };
    const source = effectiveSource(mount, context?.volumes, issues, mountMeta);
    if (root && source?.startsWith(`${root}/`)
      && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(source.slice(root.length + 1))) {
      record('issue', {
        scope: 'server',
        code: 'non_immediate_or_hidden_child',
        resolution: 'host-config',
        ...mountDiagnosticFields(mount, serverMeta),
        mountSource: source,
        message: `${serverPrefix} mount (${describeMount({ ...mount, source })}) must be a non-hidden immediate child of the dedicated directory (${root}).`,
        hint: `Place this server's data directly in a non-hidden folder like ${root}/${serverMeta.name || 'world'} instead of nested or dot-prefixed folders.`,
      });
    }
    const canonical = source !== null ? await mappedPath(source, root, view, record, mountMeta) : null;
    if (canonical) await checkServerDirectory(canonical, record, context?.inspectServerDirectory, serverMeta);
    return { ...mount, effective: source, canonical };
  }));
  for (let i = 0; i < own.length; i++) {
    for (let j = i + 1; j < own.length; j++) {
      if ((own[i].effective && own[j].effective && overlaps(own[i].effective, own[j].effective))
        || (own[i].canonical && own[j].canonical && overlaps(own[i].canonical, own[j].canonical))) {
        record('conflict', {
          scope: 'server',
          code: 'server_internal_mount_overlap',
          resolution: 'host-config',
          ...mountDiagnosticFields(own[i], serverMeta),
          message: `${serverPrefix} has overlapping mounts (${describeMount(own[i])} overlaps ${describeMount(own[j])}).`,
          hint: 'Remove duplicate or overlapping mounts inside this server container configuration.',
        });
      }
    }
  }

  if (!Array.isArray(containers)) {
    record('issue', {
      scope: 'manager',
      code: 'docker_inventory_unavailable',
      resolution: 'host-config',
      containerName: managerMeta?.name ?? null,
      containerId: managerMeta?.id ?? null,
      containerState: managerMeta?.state ?? null,
      message: 'Docker container inventory is unavailable.',
      hint: 'Verify Docker socket permissions for the manager container.',
    });
    containers = [];
  }
  const ownSummary = containers.find((container) => container.Id === server.id);
  if (!Array.isArray(ownSummary?.Mounts) || !same(ownSummary.Mounts.map(dockerMount), ownMounts)) {
    record('issue', {
      scope: 'server',
      code: 'server_mounts_changed',
      resolution: 'host-config',
      containerName: serverMeta.name,
      containerId: serverMeta.id,
      containerState: serverMeta.state,
      message: `${serverPrefix} mount list changed or is incomplete during inspection.`,
      hint: 'Refresh server state after container recreation completes.',
    });
  }
  const selfSummary = containers.find((container) => container.Id === self?.Id);
  if (selfMappingValid && (!Array.isArray(selfSummary?.Mounts) || !same(selfSummary.Mounts.map(dockerMount), selfMounts))) {
    record('issue', {
      scope: 'manager',
      code: 'manager_mounts_changed',
      resolution: 'host-config',
      containerName: managerMeta?.name ?? null,
      containerId: managerMeta?.id ?? null,
      containerState: managerMeta?.state ?? null,
      message: 'The manager mount list changed or is incomplete during inspection.',
      hint: 'Retry once container recreation completes.',
    });
  }
  for (const container of containers) {
    if (container.Id === server.id) continue;
    const containerMeta = describeContainer(container, self);
    if (typeof container.Id !== 'string' || !Array.isArray(container.Mounts)) {
      record('issue', {
        scope: 'other-container',
        code: 'incomplete_container_mounts',
        resolution: 'host-config',
        containerName: containerMeta.name,
        containerId: containerMeta.id,
        containerState: containerMeta.state,
        message: `${containerMeta.label} returned incomplete mount information from Docker.`,
        hint: 'Inspect the container in Docker or remove stale container state if it is corrupted.',
      });
      continue;
    }
    for (const raw of container.Mounts) {
      if (!raw || typeof raw !== 'object') {
        record('issue', {
          scope: 'other-container',
          code: 'incomplete_mount_metadata',
          resolution: 'host-config',
          containerName: containerMeta.name,
          containerId: containerMeta.id,
          containerState: containerMeta.state,
          message: `${containerMeta.label} has incomplete mount metadata.`,
          hint: 'Inspect this container with docker inspect to verify its mount entries.',
        });
        continue;
      }
      const other = dockerMount(raw);
      if (typeof other.destination !== 'string' || !posix.isAbsolute(other.destination)
        || posix.normalize(other.destination) !== other.destination || typeof other.readWrite !== 'boolean') {
        record('issue', {
          scope: 'other-container',
          code: 'incomplete_mount_metadata',
          resolution: 'host-config',
          ...mountDiagnosticFields(other, containerMeta),
          message: `${containerMeta.label} has incomplete mount metadata (${describeMount(other)}).`,
          hint: 'Inspect this container with docker inspect to verify its mount destination and read/write flags.',
        });
      }
      if (container.Id === self?.Id && selfMappingValid && other.destination === view && same(other, dataMounts[0])) continue;
      if (container.Id === self?.Id && other.type === 'bind' && other.destination === context?.socketPath) {
        try {
          if (cleanAbsolute(other.source) && (await lstat(context.socketPath)).isSocket()) {
            if (own.some((mount) => cleanAbsolute(mount.effective) && overlaps(mount.effective, other.source))) {
              record('conflict', {
                scope: 'manager',
                code: 'manager_socket_overlap',
                resolution: 'host-config',
                ...mountDiagnosticFields(other, containerMeta),
                message: `The manager socket mount (${describeMount(other)}) overlaps server data.`,
                hint: 'Keep /var/run/docker.sock outside the dedicated Factorio data directory.',
              });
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
              record('conflict', {
                scope: 'manager',
                code: 'manager_config_overlap',
                resolution: 'host-config',
                ...mountDiagnosticFields(other, containerMeta),
                message: `The manager config mount (${describeMount(other)}) overlaps server data.`,
                hint: 'Move the read-only /config directory outside the dedicated Factorio server data path.',
              });
            }
            continue;
          }
        } catch { /* Treat inaccessible config mounts as unknown mounts. */ }
      }
      if (other.type === 'tmpfs') continue;
      if (allowSharedHost && selfMappingValid && root && containerMeta.isPreviousManagerTask
        && ['exited', 'dead'].includes(container.State)) {
        if (other.destination === view && same(other, dataMounts[0])) continue;
        if (other.type === 'bind' && other.destination === context?.socketPath
          && cleanAbsolute(other.source) && !overlaps(other.source, root)) continue;
        if (other.type === 'bind' && other.readWrite === false && other.destination === '/config'
          && cleanAbsolute(other.source) && !overlaps(other.source, root)) continue;
      }
      const exemptNamedVolume = Boolean(allowSharedHost && root && other.type === 'volume'
        && isDisjointExternalVolume(other, context?.volumes, root));
      const otherMountMeta = {
        scope: 'other-container',
        prefix: containerMeta.label,
        containerMeta,
        mount: other,
        report: record,
        suppressUnsupportedNamedVolume: exemptNamedVolume,
      };
      const source = effectiveSource(other, context?.volumes, issues, otherMountMeta);
      const skipDisjointMappedCheck = Boolean(allowSharedHost && root && source !== null
        && cleanAbsolute(source) && !overlaps(source, root));
      const canonical = source !== null && !skipDisjointMappedCheck
        ? await mappedPath(source, root, view, record, otherMountMeta)
        : null;
      const volumeDevice = declaredVolumeDevice(other, context?.volumes);
      for (const mount of own) {
        const sameVolume = mount.type === 'volume' && other.type === 'volume'
          && mount.name && mount.name === other.name;
        const samePath = source && mount.effective && comparablePath(source) && comparablePath(mount.effective)
          && overlaps(source, mount.effective);
        const sameRaw = comparablePath(other.source) && comparablePath(mount.source)
          && overlaps(other.source, mount.source);
        const sameResolved = mount.canonical && canonical && overlaps(mount.canonical, canonical);
        const sameVolumeDevice = Boolean(volumeDevice && mount.effective && comparablePath(mount.effective)
          && overlaps(volumeDevice, mount.effective));
        if (sameVolume || samePath || sameRaw || sameResolved || sameVolumeDevice) {
          record('conflict', {
            scope: 'other-container',
            code: containerMeta.isPreviousManagerTask ? 'previous_manager_task_overlap' : 'overlapping_mount',
            resolution: containerMeta.isPreviousManagerTask ? 'host-or-manager' : 'host-config',
            ...mountDiagnosticFields(other, containerMeta),
            message: `${containerMeta.label} has an overlapping mount (${describeMount(other)} overlaps ${describeMount(mount)}).`,
            hint: containerMeta.isPreviousManagerTask
              ? `This looks like an exited previous Swarm task of the manager service. Remove it on the host (docker rm ${containerMeta.id}) to clear the conflict, or enable ALLOW_SHARED_HOST=1.`
              : 'Ensure each Factorio server has its own exclusive directory under the dedicated data root and remove any duplicate or stale container sharing that path or volume.',
          });
        }
      }
    }
  }
  const status = conflicts.size ? 'conflict' : issues.size ? 'unverified' : 'verified';
  const diagnostics = sortedDiagnostics();
  const mappingFingerprint = status === 'verified' && own.some((mount) => mount.type === 'volume')
    ? createHash('sha256').update(JSON.stringify(stable(own.map(({ type, name, source, effective }) => (
      { type, name, source, effective }
    ))))).digest('hex') : null;
  return {
    status,
    conflicts: [...conflicts].sort(),
    issues: [...issues].sort(),
    diagnostics,
    sharedHostMode: allowSharedHost,
    mappingFingerprint,
  };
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
