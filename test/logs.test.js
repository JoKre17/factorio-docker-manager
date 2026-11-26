import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';

const running = 'a'.repeat(64);
const stopped = 'b'.repeat(64);

function frame(text, stream = 1) {
  const data = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}

async function listen(server, ...args) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(...args, resolve);
  });
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test('retrieves bounded timestamped snapshots for running and stopped candidates, and reports failures', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'factorio-logs-test-'));
  const socketPath = join(dir, 'docker.sock');
  let mode = 'normal';
  const calls = [];
  const docker = createServer((request, response) => {
    calls.push(request.url);
    const id = request.url.split('/')[2];
    if (request.url.endsWith('/json')) {
      if (mode === 'inspect-error') {
        response.writeHead(404).end();
      } else {
        response.end(JSON.stringify({
          Id: id,
          Config: { Image: mode === 'other-image' ? 'other/image' : 'factoriotools/factorio:stable', Tty: id === stopped },
          State: { Running: id === running },
        }));
      }
    } else if (mode === 'http-error') {
      response.writeHead(500).end('sensitive daemon message');
    } else if (mode === 'disconnect') {
      response.writeHead(200, { 'Content-Length': 100 });
      response.write(frame('partial'));
      response.socket.destroy();
    } else if (mode === 'bad-frame') {
      response.end(Buffer.from([1, 0, 0]));
    } else if (mode === 'too-large') {
      response.end(Buffer.alloc(4 * 1024 * 1024 + 1, 120));
    } else if (mode === 'truncate') {
      response.end(frame(`${'x'.repeat(256 * 1024 + 100)}LAST`));
    } else if (id === stopped) {
      response.end('2026-01-01T00:00:00Z stopped\n');
    } else {
      response.end(Buffer.concat([frame('2026-01-01T00:00:00Z <script>bad</script>\n'), frame('2026-01-01T00:00:01Z stderr\n', 2)]));
    }
  });
  await listen(docker, socketPath);
  const app = createApp({ dockerSocketPath: socketPath, stateFilePath: join(dir, 'state.json') });
  await listen(app, 0, '127.0.0.1');
  t.after(async () => { await close(app); await close(docker); await rm(dir, { recursive: true }); });
  const base = `http://127.0.0.1:${app.address().port}`;
  const get = (id) => fetch(`${base}/api/servers/${id}/logs`);

  let response = await get(running);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    text: '2026-01-01T00:00:00Z <script>bad</script>\n2026-01-01T00:00:01Z stderr\n',
    truncated: false,
  });
  response = await get(stopped);
  assert.deepEqual(await response.json(), { text: '2026-01-01T00:00:00Z stopped\n', truncated: false });
  assert.ok(calls.includes(`/containers/${running}/logs?stdout=1&stderr=1&timestamps=1&tail=200&follow=0`));
  assert.equal((await fetch(`${base}/api/servers/${running}/logs`, { method: 'POST' })).status, 405);

  mode = 'truncate';
  response = await get(running);
  const result = await response.json();
  assert.equal(result.truncated, true);
  assert.equal(Buffer.byteLength(result.text), 256 * 1024);
  assert.ok(result.text.endsWith('LAST'));
  for (const [failure, message] of [
    ['http-error', /HTTP 500/], ['disconnect', /failed|interrupted/],
    ['bad-frame', /Invalid or interrupted/], ['too-large', /4 MiB/],
    ['inspect-error', /inspection unavailable \(HTTP 404\)/], ['other-image', /not a Factorio candidate/],
  ]) {
    mode = failure;
    response = await get(running);
    assert.equal(response.status, 503, failure);
    const body = await response.text();
    assert.match(body, message);
    assert.doesNotMatch(body, /sensitive daemon message/);
  }
  mode = 'normal';
  assert.equal((await get(running)).status, 200, 'a retry reconnects after failure');
});

test('SPA renders log output as text and identifies readiness separately', async (t) => {
  const app = createApp();
  await listen(app, 0, '127.0.0.1');
  t.after(() => close(app));
  const base = `http://127.0.0.1:${app.address().port}`;
  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /Factorio Docker Manager/);
  const overviewTab = await readFile(new URL('../web/src/components/ServerDetailTabs/OverviewLogsTab.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(overviewTab, /dangerouslySetInnerHTML|innerHTML/);
  assert.match(overviewTab, /logsText/);
  assert.match(overviewTab, /Factorio Readiness/);
  assert.match(overviewTab, /not verified/);
});
