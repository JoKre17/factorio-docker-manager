import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { driftFor, ownershipFor } from '../src/safety.js';

test('detects changed configuration but ignores order and transient published ports', () => {
  const baseline = {
    name: 'world', image: 'image', imageId: 'old', version: '1', restartPolicy: 'no', restartRetries: 0,
    networkMode: 'bridge', mounts: [{ source: '/a' }, { source: '/b' }],
    portBindings: { '34197/udp': [{ HostIp: '', HostPort: '34197' }] },
    ports: [{ hostPort: null }],
  };
  const current = {
    ...baseline, imageId: 'new', networkMode: 'host', restartRetries: 5, mounts: [...baseline.mounts].reverse(),
    ports: [{ hostPort: 34197 }],
    portBindings: { '34197/udp': [{ HostPort: '34198', HostIp: '' }] },
  };
  assert.deepEqual(driftFor(current, baseline).map((change) => change.field), ['imageId', 'networkMode', 'restartRetries', 'portBindings']);
  const legacy = { ...baseline };
  delete legacy.portBindings;
  assert.deepEqual(driftFor(baseline, legacy).map((change) => change.field), ['portBindings']);
});

async function fixture(t) {
  const view = await mkdtemp(join(tmpdir(), 'factorio-ownership-'));
  t.after(() => rm(view, { recursive: true, force: true }));
  await mkdir(join(view, 'world', 'nested'), { recursive: true });
  await mkdir(join(view, 'other'));
  const id = 'a'.repeat(64);
  const selfId = 'b'.repeat(12);
  const managerId = `${selfId}${'b'.repeat(52)}`;
  const mount = { Type: 'bind', Source: '/host-data/world', Destination: '/factorio', RW: true };
  const managerMount = { Type: 'bind', Source: '/host-data', Destination: view, RW: true, Propagation: 'rprivate' };
  const server = { id, mounts: [{ type: 'bind', source: mount.Source, destination: mount.Destination, readWrite: true, name: null }] };
  const containers = [{ Id: id, Mounts: [mount] }, { Id: managerId, Mounts: [managerMount] }];
  const context = { view, selfId, socketPath: '/unavailable-socket', volumes: new Map(),
    daemon: { osType: 'linux', securityOptions: [] },
    readMountInfo: async () => `1 0 0:1 / / rw - ext4 /dev/test rw\n2 1 0:1 / ${view} rw - ext4 /dev/test rw\n`,
    self: { Id: managerId, Config: { Hostname: selfId }, Mounts: [managerMount] } };
  return { view, server, containers, context, mount };
}

test('verifies a dedicated bind mapping only within the supported model', { skip: process.getuid() === 0 }, async (t) => {
  const { server, containers, context } = await fixture(t);
  assert.equal((await ownershipFor(server, containers, context)).status, 'verified');
  context.daemon.securityOptions = ['name=userns'];
  assert.equal((await ownershipFor(server, containers, context)).status, 'unverified');
  context.daemon.securityOptions = [];
  context.readMountInfo = async () => `1 0 0:1 / ${context.view} rw - ext4 /dev/test rw\n2 1 0:2 / ${context.view}/nested rw - ext4 /dev/test rw\n`;
  assert.notEqual((await ownershipFor(server, containers, context)).status, 'verified');
  context.readMountInfo = async () => `1 0 0:1 / ${context.view} rw - ext4 /dev/test rw\n2 1 0:2 / ${context.view} rw - ext4 /dev/test rw\n`;
  assert.notEqual((await ownershipFor(server, containers, context)).status, 'verified');
  context.readMountInfo = async () => `1 0 0:1 / ${context.view} rw - ext4 /dev/test rw\n`;
  assert.notEqual((await ownershipFor(server, containers)).status, 'verified');
  context.self.Config.Hostname = 'wrong';
  assert.notEqual((await ownershipFor(server, containers, context)).status, 'verified');
});

test('requires a supported filesystem type in the unique data-view mount', { skip: process.getuid() === 0 }, async (t) => {
  const { server, containers, context, view } = await fixture(t);
  for (const type of ['ext4', 'xfs', 'btrfs', 'zfs']) {
    context.readMountInfo = async () => `1 0 0:1 / ${view} rw - ${type} /dev/test rw\n`;
    assert.equal((await ownershipFor(server, containers, context)).status, 'verified', type);
  }
  for (const type of ['nfs', 'nfs4', 'cifs', 'fuse.sshfs', 'overlay', 'tmpfs', 'unknown']) {
    context.readMountInfo = async () => `1 0 0:1 / ${view} rw - ${type} /dev/test rw\n`;
    const result = await ownershipFor(server, containers, context);
    assert.equal(result.status, 'unverified', type);
    assert.ok(result.issues.some((issue) => /unsupported or unknown filesystem type/.test(issue)), type);
  }
  for (const line of [`1 0 0:1 / ${view} rw`, `1 0 0:1 / ${view} rw - ext4`]) {
    context.readMountInfo = async () => line;
    const result = await ownershipFor(server, containers, context);
    assert.equal(result.status, 'unverified');
    assert.ok(result.issues.some((issue) => /unsupported or unknown filesystem type/.test(issue)));
  }
  context.readMountInfo = async () => { throw new Error('unavailable'); };
  assert.notEqual((await ownershipFor(server, containers, context)).status, 'verified');
});

test('requires the server child to be owned, writable and searchable by the manager', { skip: process.getuid() === 0 }, async (t) => {
  const { server, containers, context, view } = await fixture(t);
  const world = join(view, 'world');
  assert.equal((await ownershipFor(server, containers, context)).status, 'verified');
  for (const mode of [0o500, 0o600]) {
    await chmod(world, mode);
    const result = await ownershipFor(server, containers, context);
    assert.equal(result.status, 'unverified');
    assert.ok(result.issues.some((issue) => /writable and searchable/.test(issue)));
  }
  await chmod(world, 0o700);
  context.inspectServerDirectory = async () => ({
    uid: process.geteuid() + 1, isDirectory: () => true, isSymbolicLink: () => false,
  });
  let result = await ownershipFor(server, containers, context);
  assert.equal(result.status, 'unverified');
  assert.ok(result.issues.some((issue) => /owned by the manager UID/.test(issue)));
  context.inspectServerDirectory = async () => { throw new Error('unavailable'); };
  result = await ownershipFor(server, containers, context);
  assert.equal(result.status, 'unverified');
  delete context.inspectServerDirectory;
  assert.equal((await ownershipFor(server, containers, context)).status, 'verified');
});

test('detects overlapping paths and symlink aliases, and blocks unresolved external paths', { skip: process.getuid() === 0 }, async (t) => {
  const { view, server, containers, context } = await fixture(t);
  const other = { Id: 'c'.repeat(64), Mounts: [{ Type: 'bind', Source: '/host-data/world/nested', Destination: '/data', RW: true }] };
  containers.push(other);
  assert.equal((await ownershipFor(server, containers, context)).status, 'conflict');
  other.Mounts[0].Source = '/';
  assert.equal((await ownershipFor(server, containers, context)).status, 'conflict');
  other.Mounts[0].Source = '/host-data/other';
  assert.equal((await ownershipFor(server, containers, context)).status, 'verified');
  await symlink('world', join(view, 'alias'));
  other.Mounts[0].Source = '/host-data/alias';
  let result = await ownershipFor(server, containers, context);
  assert.equal(result.status, 'conflict');
  assert.ok(result.issues.some((issue) => /Symlinks/.test(issue)));
  other.Mounts[0].Source = '/outside/unknown';
  assert.equal((await ownershipFor(server, containers, context)).status, 'verified');
  other.Mounts[0].Source = '/host-data/world/../other';
  assert.equal((await ownershipFor(server, containers, context)).status, 'unverified');
  other.Mounts[0].Source = '/host-data/missing';
  assert.equal((await ownershipFor(server, containers, context)).status, 'unverified');
  await symlink('/outside', join(view, 'escape'));
  other.Mounts[0].Source = '/host-data/escape/nested';
  assert.equal((await ownershipFor(server, containers, context)).status, 'unverified');
  containers.pop();
  server.mounts[0].source = '/outside/world';
  result = await ownershipFor(server, containers, context);
  assert.equal(result.status, 'unverified');
  assert.ok(result.issues.some((issue) => /outside/.test(issue)));
});

test('requires private accessible data directories and complete stable Docker metadata', { skip: process.getuid() === 0 }, async (t) => {
  const { view, server, containers, context, mount } = await fixture(t);
  await chmod(view, 0o755);
  assert.notEqual((await ownershipFor(server, containers, context)).status, 'verified');
  await chmod(view, 0o700);
  server.mounts[0].source = '/host-data/.manager';
  mount.Source = '/host-data/.manager';
  await mkdir(join(view, '.manager'));
  assert.equal((await ownershipFor(server, containers, context)).status, 'unverified');
  server.mounts[0].source = '/host-data/world';
  mount.Source = '/host-data/world';
  containers[0].Mounts = [];
  assert.equal((await ownershipFor(server, containers, context)).status, 'unverified');
  containers[0].Mounts = [mount];
  context.self.Mounts[0].Propagation = 'shared';
  assert.notEqual((await ownershipFor(server, containers, context)).status, 'verified');
});

test('inspects local bind-backed volumes and detects unknown or shared mappings', { skip: process.getuid() === 0 }, async (t) => {
  const { server, containers, context } = await fixture(t);
  const mount = { Type: 'volume', Source: '/docker/volumes/world/_data', Name: 'world', Destination: '/factorio', RW: true };
  server.mounts = [{ type: 'volume', source: mount.Source, name: mount.Name, destination: mount.Destination, readWrite: true }];
  containers[0].Mounts = [mount];
  const volume = { Name: 'world', Driver: 'local', Scope: 'local', Mountpoint: mount.Source,
    Options: { type: 'none', o: 'bind', device: '/host-data/world' } };
  context.volumes.set('world', volume);
  const verified = await ownershipFor(server, containers, context);
  assert.equal(verified.status, 'verified');
  assert.match(verified.mappingFingerprint, /^[a-f0-9]{64}$/);
  volume.Options.device = '/host-data/other';
  assert.notEqual((await ownershipFor(server, containers, context)).mappingFingerprint, verified.mappingFingerprint);
  containers.push({ Id: 'c'.repeat(64), Mounts: [{ Type: 'bind', Source: '/host-data/other', Destination: '/data', RW: true }] });
  assert.equal((await ownershipFor(server, containers, context)).status, 'conflict');
  containers.pop();
  const second = { Type: 'volume', Source: '/docker/volumes/second/_data', Name: 'second', Destination: '/data', RW: true };
  context.volumes.set('second', { Name: 'second', Driver: 'local', Scope: 'local', Mountpoint: second.Source,
    Options: { type: 'none', o: 'bind', device: '/host-data/other' } });
  containers.push({ Id: 'c'.repeat(64), Mounts: [second] });
  assert.equal((await ownershipFor(server, containers, context)).status, 'conflict');
  containers.pop();
  volume.Driver = 'unknown';
  assert.equal((await ownershipFor(server, containers, context)).status, 'unverified');
  volume.Driver = 'local';
  volume.Options.o = 'bind,rw';
  assert.equal((await ownershipFor(server, containers, context)).status, 'unverified');
  containers.push({ Id: 'c'.repeat(64), Mounts: [mount] });
  assert.equal((await ownershipFor(server, containers, context)).status, 'conflict');
  context.volumes.set('world', null);
  assert.equal((await ownershipFor(server, containers, context)).status, 'conflict');
});

test('allows non-overlapping /config bind mount and blocks overlapping /config mount', { skip: process.getuid() === 0 }, async (t) => {
  const { server, containers, context } = await fixture(t);
  const configMount = { Type: 'bind', Source: '/opt/manager-config', Destination: '/config', RW: false };
  context.self.Mounts.push(configMount);
  containers[1].Mounts.push(configMount);
  assert.equal((await ownershipFor(server, containers, context)).status, 'verified');

  configMount.Source = '/host-data/world';
  assert.equal((await ownershipFor(server, containers, context)).status, 'conflict');
});

test('emits server mount diagnostics without cascading or leaking secrets', { skip: process.getuid() === 0 }, async (t) => {
  const { server, containers, context } = await fixture(t);
  const badMount = {
    Type: 'volume',
    Name: 'factorio-named',
    Source: '/var/lib/docker/volumes/factorio-named/_data',
    Destination: '/factorio',
    RW: true,
  };
  server.mounts = [{ type: 'volume', name: badMount.Name, source: badMount.Source, destination: '/factorio', readWrite: true }];
  containers[0].Mounts = [badMount];
  context.volumes.set('factorio-named', {
    Name: 'factorio-named',
    Driver: 'local',
    Scope: 'local',
    Mountpoint: badMount.Source,
    Options: { secret: 'do-not-expose' },
  });

  const result = await ownershipFor(server, containers, context);
  assert.equal(result.status, 'unverified');
  assert.doesNotMatch(JSON.stringify(result), /do-not-expose/);
  assert.equal(result.issues.some((issue) => /invalid or ambiguous/.test(issue)), false);
  const volumeDiag = result.diagnostics.find((diag) => diag.code === 'unsupported_named_volume');
  assert.ok(volumeDiag);
  assert.equal(volumeDiag.scope, 'server');
  assert.equal(volumeDiag.volumeName, 'factorio-named');
  assert.equal(volumeDiag.mountDestination, '/factorio');
});

test('reports nested mount paths and exact filesystem types in view diagnostics', { skip: process.getuid() === 0 }, async (t) => {
  const { server, containers, context, view } = await fixture(t);
  context.readMountInfo = async () => `1 0 0:1 / ${view} rw - nfs /dev/test rw\n`;
  let result = await ownershipFor(server, containers, context);
  assert.equal(result.status, 'unverified');
  const fsDiag = result.diagnostics.find((diag) => diag.code === 'unsupported_view_filesystem');
  assert.ok(fsDiag);
  assert.match(fsDiag.message, /nfs/);
  assert.match(fsDiag.message, /unsupported or unknown filesystem type/);

  context.readMountInfo = async () => `1 0 0:1 / ${view} rw - zfs /dev/test rw\n2 1 0:2 / ${view}/world rw - zfs /dev/test2 rw\n`;
  result = await ownershipFor(server, containers, context);
  assert.equal(result.status, 'unverified');
  const nestedDiag = result.diagnostics.find((diag) => diag.code === 'nested_view_mount');
  assert.ok(nestedDiag);
  assert.equal(nestedDiag.mountDestination, `${view}/world`);
  assert.match(nestedDiag.message, /\/world/);
});

test('allows disjoint mounts on other containers and exited manager Swarm tasks by default while blocking overlaps and symlinks', { skip: process.getuid() === 0 }, async (t) => {
  const { view, server, containers, context } = await fixture(t);
  context.self.Config.Labels = { 'com.docker.swarm.service.id': 'swarm-service-secret-id' };
  context.volumes.set('ix-nextcloud_redis-data', {
    Name: 'ix-nextcloud_redis-data',
    Driver: 'local',
    Scope: 'local',
    Mountpoint: '/var/lib/docker/volumes/ix-nextcloud_redis-data/_data',
    Options: null,
  });
  context.volumes.set('bind-outside', {
    Name: 'bind-outside',
    Driver: 'local',
    Scope: 'local',
    Mountpoint: '/var/lib/docker/volumes/bind-outside/_data',
    Options: { type: 'none', o: 'bind', device: '/mnt/other/outside-bind' },
  });
  containers.push(
    {
      Id: `${'d'.repeat(12)}${'0'.repeat(52)}`,
      Names: ['/ix-nextcloud-nextcloud-1'],
      State: 'running',
      Mounts: [
        { Type: 'bind', Source: '/mnt/.ix-apps/app_mounts/nextcloud/data', Destination: '/var/www/html/data', RW: true },
        { Type: 'volume', Name: 'ix-nextcloud_redis-data', Source: '/var/lib/docker/volumes/ix-nextcloud_redis-data/_data', Destination: '/data', RW: true },
        { Type: 'volume', Name: 'bind-outside', Source: '/var/lib/docker/volumes/bind-outside/_data', Destination: '/ext', RW: true },
      ],
    },
    {
      Id: `${'e'.repeat(12)}${'0'.repeat(52)}`,
      Names: ['/traefik_traefik.1.xyz'],
      State: 'running',
      Mounts: [
        { Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock', RW: false },
      ],
    },
    {
      Id: `2d7776a5ef52${'9'.repeat(52)}`,
      Names: ['/factorio-manager_manager.1.old'],
      State: 'exited',
      Labels: { 'com.docker.swarm.service.id': 'swarm-service-secret-id' },
      Mounts: [
        { Type: 'bind', Source: '/host-data', Destination: view, RW: true },
        { Type: 'bind', Source: '/var/run/docker.sock', Destination: '/unavailable-socket', RW: true },
      ],
    },
  );

  let result = await ownershipFor(server, containers, context);
  assert.equal(result.status, 'verified');
  assert.deepEqual(result.diagnostics, []);
  assert.doesNotMatch(JSON.stringify(result), /swarm-service-secret-id/);

  // A running duplicate Swarm task sharing the manager view mount is NOT exempted.
  containers[containers.length - 1].State = 'running';
  result = await ownershipFor(server, containers, context);
  assert.equal(result.status, 'conflict');
  assert.ok(result.conflicts.some((c) => /factorio-manager_manager\.1\.old/.test(c) && /2d7776a5ef52/.test(c)));
  containers[containers.length - 1].State = 'exited';

  // Any overlap with root or server directory still triggers conflict.
  const overlapContainer = {
    Id: `${'1'.repeat(12)}${'0'.repeat(52)}`,
    Names: ['/sneaky-overlap'],
    State: 'running',
    Mounts: [{ Type: 'bind', Source: '/host-data/world/nested', Destination: '/data', RW: true }],
  };
  containers.push(overlapContainer);
  assert.equal((await ownershipFor(server, containers, context)).status, 'conflict');

  overlapContainer.Mounts[0].Source = '/';
  assert.equal((await ownershipFor(server, containers, context)).status, 'conflict');

  await symlink('world', join(view, 'alias'));
  overlapContainer.Mounts[0].Source = '/host-data/alias';
  result = await ownershipFor(server, containers, context);
  assert.equal(result.status, 'conflict');
  assert.ok(result.issues.some((issue) => /Symlinks/.test(issue)));

  overlapContainer.Mounts[0].Source = '/host-data/world/../other';
  assert.equal((await ownershipFor(server, containers, context)).status, 'unverified');
  containers.pop();

  // Named volume with a bind device pointing inside server dir still triggers conflict even with invalid options.
  context.volumes.set('sneaky-bind-vol', {
    Name: 'sneaky-bind-vol',
    Driver: 'local',
    Scope: 'local',
    Mountpoint: '/var/lib/docker/volumes/sneaky-bind-vol/_data',
    Options: { type: 'none', o: 'bind,rw', device: '/host-data/world' },
  });
  containers.push({
    Id: `${'2'.repeat(12)}${'0'.repeat(52)}`,
    Names: ['/sneaky-volume'],
    State: 'running',
    Mounts: [
      { Type: 'volume', Name: 'sneaky-bind-vol', Source: '/var/lib/docker/volumes/sneaky-bind-vol/_data', Destination: '/data', RW: true },
    ],
  });
  assert.equal((await ownershipFor(server, containers, context)).status, 'conflict');
});

test('allows stopped previous non-Swarm manager containers while blocking running duplicates and stopped non-manager containers', { skip: process.getuid() === 0 }, async (t) => {
  const { view, server, containers, context } = await fixture(t);
  context.self.Image = 'sha256:managerold';
  context.self.Config.Image = 'ghcr.io/jokre17/factorio-docker-manager:main';
  context.self.Config.Labels = {
    'com.docker.compose.project': 'factorio-docker-manager',
    'com.docker.compose.service': 'manager',
    'org.opencontainers.image.source': 'https://github.com/JoKre17/factorio-docker-manager',
  };

  // Exited previous manager container restarted via docker run / Compose / Portainer.
  const exitedManager = {
    Id: `22a31b256b3a${'0'.repeat(52)}`,
    Names: ['/factorio-docker-manager-old'],
    Image: 'ghcr.io/jokre17/factorio-docker-manager:v1.0.0',
    State: 'exited',
    Labels: { 'org.opencontainers.image.source': 'https://github.com/JoKre17/factorio-docker-manager' },
    Mounts: [{ Type: 'bind', Source: '/host-data', Destination: view, RW: true }],
  };
  const deadComposeManager = {
    Id: `e7e9a9f284e5${'0'.repeat(52)}`,
    Names: ['/factorio-docker-manager-prev'],
    Image: 'custom-image:latest',
    State: 'dead',
    Labels: {
      'com.docker.compose.project': 'factorio-docker-manager',
      'com.docker.compose.service': 'manager',
    },
    Mounts: [{ Type: 'bind', Source: '/host-data', Destination: view, RW: true }],
  };
  containers.push(exitedManager, deadComposeManager);
  assert.equal((await ownershipFor(server, containers, context)).status, 'verified');

  // A running duplicate manager container is NOT exempted.
  exitedManager.State = 'running';
  assert.equal((await ownershipFor(server, containers, context)).status, 'conflict');
  exitedManager.State = 'exited';

  // An exited unrelated container mounting the data root is NOT exempted.
  containers.push({
    Id: `333333333333${'0'.repeat(52)}`,
    Names: ['/old-backup'],
    Image: 'alpine:latest',
    State: 'exited',
    Labels: {},
    Mounts: [{ Type: 'bind', Source: '/host-data', Destination: '/backup', RW: true }],
  });
  const unrelatedConflict = await ownershipFor(server, containers, context);
  assert.equal(unrelatedConflict.status, 'conflict');
  assert.ok(unrelatedConflict.conflicts.some((c) => /old-backup/.test(c) && /exited/.test(c)));
});
