import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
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

test('finds parent paths, named volumes and aliases in unmarked containers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'factorio-ownership-'));
  t.after(() => rm(root, { recursive: true }));
  await mkdir(join(root, 'actual', 'nested'), { recursive: true });
  await symlink('actual', join(root, 'alias'));
  const id = 'a'.repeat(64);
  const other = 'b'.repeat(64);
  const server = {
    id,
    mounts: [
      { type: 'bind', source: join(root, 'actual', 'nested'), name: null },
      { type: 'volume', source: '/volumes/a', name: 'shared' },
    ],
  };
  const containers = [
    { Id: id, Mounts: [] },
    { Id: other, Mounts: [
      { Type: 'bind', Source: join(root, 'alias') },
      { Type: 'volume', Source: '/different/path', Name: 'shared' },
    ] },
  ];
  assert.equal((await ownershipFor(server, containers)).status, 'conflict');
  containers[1].Mounts.pop();
  assert.equal((await ownershipFor(server, containers)).status, 'unverified');
  assert.equal((await ownershipFor(server, containers, '/')).status, 'conflict');
  containers[1].Mounts = [{ Type: 'bind', Source: join(root, 'actual') }];
  assert.equal((await ownershipFor(server, containers)).status, 'conflict');
  containers[1].Mounts = [];
  assert.equal((await ownershipFor(server, containers, '/')).status, 'unverified');
  const unavailable = await ownershipFor(server, containers, join(root, 'missing'));
  assert.ok(unavailable.issues.some((issue) => /could not be resolved/.test(issue)));
});
