import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

test('serves the skeleton and health endpoint without exposing management operations', async (t) => {
  const app = createApp();
  await new Promise((resolve, reject) => {
    app.once('error', reject);
    app.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${app.address().port}`;
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /not implemented yet/);
  const health = await fetch(`${base}/healthz`);
  assert.deepEqual(await health.json(), { status: 'ok' });
  assert.equal((await fetch(`${base}/servers`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${base}/servers`)).status, 404);
});
