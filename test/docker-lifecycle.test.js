import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { controlContainer } from '../src/docker.js';

const run = promisify(execFile);
const image = process.env.DOCKER_LIFECYCLE_TEST_IMAGE;

// Opt-in: creates two new disposable containers from a local image that already
// has Node (for example the manager image). No Factorio image, data or mounts.
test('controls disposable containers through the real Docker API', {
  skip: image ? false : 'set DOCKER_LIFECYCLE_TEST_IMAGE to run against a real Docker daemon',
}, async (t) => {
  const suffix = randomBytes(4).toString('hex');
  const ids = [];
  t.after(async () => {
    for (const id of ids) await run('docker', ['rm', '-f', id]).catch(() => {});
  });
  const create = async (name, script) => {
    const { stdout } = await run('docker', ['create', '--network', 'none', '--name', `factorio-manager-lifecycle-${name}-${suffix}`,
      '--entrypoint', 'node', image, '-e', script]);
    ids.push(stdout.trim());
    return stdout.trim();
  };
  const inspect = async (id) => JSON.parse((await run('docker', ['inspect', id])).stdout)[0].State;
  const socketPath = '/var/run/docker.sock';
  const options = { graceSeconds: 1, timeoutMs: 15000 };

  const graceful = await create('graceful', "process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)");
  assert.deepEqual(await controlContainer(socketPath, graceful, 'start', options), { changed: true });
  assert.deepEqual(await controlContainer(socketPath, graceful, 'start', options), { changed: false });
  const first = (await inspect(graceful)).StartedAt;
  await controlContainer(socketPath, graceful, 'stop', options);
  await controlContainer(socketPath, graceful, 'start', options);
  const restarted = await inspect(graceful);
  assert.equal(restarted.Running, true);
  assert.notEqual(restarted.StartedAt, first);
  await controlContainer(socketPath, graceful, 'stop', options);
  assert.deepEqual(await inspect(graceful).then((s) => [s.Status, s.ExitCode]), ['exited', 0]);
  assert.deepEqual(await controlContainer(socketPath, graceful, 'stop', options), { changed: false });

  const stubborn = await create('stubborn', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)");
  await controlContainer(socketPath, stubborn, 'start', options);
  await new Promise((resolve) => setTimeout(resolve, 500));
  await controlContainer(socketPath, stubborn, 'stop', options);
  assert.deepEqual(await inspect(stubborn).then((s) => [s.Status, s.ExitCode]), ['exited', 137]);

  await assert.rejects(controlContainer(socketPath, 'f'.repeat(64), 'start', options), { definitive: true, status: 404 });
  for (const action of ['rm', 'restart']) {
    await assert.rejects(controlContainer(socketPath, graceful, action, options), TypeError);
  }
});
