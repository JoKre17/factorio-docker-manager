import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep, posix } from 'node:path';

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
  return changes;
}

function overlaps(a, b) {
  return a === b || a.startsWith(`${b === '/' ? '' : b}/`) || b.startsWith(`${a === '/' ? '' : a}/`);
}

async function resolvedSource(source, hostRoot) {
  if (!hostRoot) return { path: null };
  if (!source || !posix.isAbsolute(source) || !isAbsolute(hostRoot)) {
    return { path: null, error: 'Host path resolution is not configured with absolute paths.' };
  }
  try {
    const root = await realpath(hostRoot);
    const path = await realpath(resolve(root, `.${posix.normalize(source)}`));
    const rel = relative(root, path);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return { path: null, error: 'A resolved mount path escapes the configured host-root view.' };
    }
    return { path };
  } catch (error) {
    return { path: null, error: `A host mount path could not be resolved (${error.code || error.message}).` };
  }
}

export async function ownershipFor(server, containers, hostRoot) {
  const conflicts = new Set();
  const issues = new Set();
  if (!Array.isArray(server.mounts) || server.mounts.length === 0) {
    issues.add('No persistent mounts were identified.');
  }

  const own = await Promise.all(server.mounts.map(async (mount) => {
    if (!['bind', 'volume'].includes(mount.type) || !mount.source || !posix.isAbsolute(mount.source)
      || (mount.type === 'volume' && !mount.name)) {
      issues.add('A mount has unsupported or incomplete ownership metadata.');
    }
    const resolved = await resolvedSource(mount.source, hostRoot);
    if (resolved.error) issues.add(resolved.error);
    return { ...mount, canonical: resolved.path };
  }));

  for (const container of containers) {
    if (container.Id === server.id) continue;
    if (typeof container.Id !== 'string' || !Array.isArray(container.Mounts)) {
      issues.add('Docker returned incomplete mount information for another container.');
      continue;
    }
    for (const other of container.Mounts) {
      if (!other || !['bind', 'volume', 'tmpfs'].includes(other.Type)
        || (other.Type !== 'tmpfs' && (!other.Source || !posix.isAbsolute(other.Source)))
        || (other.Type === 'volume' && !other.Name)) {
        issues.add('Another container has unsupported or incomplete mount metadata.');
        continue;
      }
      const source = other.Source;
      const resolved = other.Type === 'tmpfs' ? { path: null } : await resolvedSource(source, hostRoot);
      if (resolved.error) issues.add(resolved.error);
      for (const mount of own) {
        const sameVolume = mount.type === 'volume' && other.Type === 'volume'
          && mount.name && mount.name === other.Name;
        const samePath = typeof source === 'string' && posix.isAbsolute(source)
          && mount.source && posix.isAbsolute(mount.source)
          && overlaps(posix.normalize(mount.source), posix.normalize(source));
        const sameResolved = mount.canonical && resolved.path && overlaps(mount.canonical, resolved.path);
        if (sameVolume || samePath || sameResolved) {
          conflicts.add(`Container ${container.Id.slice(0, 12)} has an overlapping mount.`);
        }
      }
    }
  }

  issues.add('Exclusive ownership cannot be verified from Docker metadata alone; host aliases and non-Docker access may exist.');
  return { status: conflicts.size ? 'conflict' : 'unverified', conflicts: [...conflicts].sort(), issues: [...issues].sort() };
}

export function reviewToken(server, registration, ownership) {
  const fields = ['id', 'name', 'image', 'imageId', 'version', 'restartPolicy', 'restartRetries', 'networkMode', 'mounts', 'portBindings'];
  const snapshot = Object.fromEntries(fields.map((field) => [field, server[field]]));
  return createHash('sha256').update(JSON.stringify(stable({ snapshot, registration, ownership }))).digest('hex');
}
