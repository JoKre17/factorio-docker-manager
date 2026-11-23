import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { discoverServers } from './docker.js';

const page = await readFile(new URL('../public/index.html', import.meta.url));

export function createApp({ dockerSocketPath = '/var/run/docker.sock' } = {}) {
  return createServer(async (request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET', 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Method not allowed\n');
      return;
    }

    if (request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(page);
      return;
    }

    if (request.url === '/healthz') {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (request.url === '/api/servers') {
      try {
        const servers = await discoverServers(dockerSocketPath);
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        response.end(JSON.stringify({ servers }));
      } catch (error) {
        console.error('Docker discovery failed:', error.message);
        response.writeHead(503, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        response.end(JSON.stringify({ error: `Docker discovery failed: ${error.message}` }));
      }
      return;
    }

    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found\n');
  });
}
