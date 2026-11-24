import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { discoverInventory, readContainerLogs } from './docker.js';
import { RegistrationError, RegistrationStore } from './registrations.js';
import { driftFor, ownershipFor, reviewToken } from './safety.js';

const page = await readFile(new URL('../public/index.html', import.meta.url));

function json(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(value));
}

async function withRegistration(server, registration, containers, ownershipContext) {
  if (!registration) {
    return { ...server, adopted: false, registrationStatus: 'discovered' };
  }
  const ownership = await ownershipFor(server, containers, ownershipContext);
  server = { ...server, mappingFingerprint: ownership.mappingFingerprint };
  const drift = driftFor(server, registration);
  return {
    ...server,
    adopted: true,
    registrationStatus: 'adopted',
    registeredAt: registration.registeredAt,
    drift,
    ownership,
    reviewToken: drift.length && !ownership.conflicts.length ? reviewToken(server, registration, ownership) : null,
    managementBlocked: true,
    managementBlockReason: ownership.status === 'verified'
      ? 'Management is not implemented; verification is limited to the supported trusted-host model.'
      : 'Management is not implemented; ownership cannot be verified under the supported model.',
  };
}

async function mergeInventory(servers, registrations, containers, ownershipContext) {
  const byId = new Map(registrations.map((registration) => [registration.id, registration]));
  const inventory = await Promise.all(servers.map((server) => {
    const registration = byId.get(server.id);
    byId.delete(server.id);
    return withRegistration(server, registration, containers, ownershipContext);
  }));

  for (const registration of byId.values()) {
    inventory.push({
      id: registration.id,
      name: registration.name,
      image: registration.image,
      imageId: registration.imageId,
      version: registration.version,
      restartPolicy: registration.restartPolicy,
      networkMode: registration.networkMode,
      ports: registration.ports,
      mounts: registration.mounts,
      registeredAt: registration.registeredAt,
      state: 'missing',
      health: null,
      exitCode: null,
      startedAt: null,
      finishedAt: null,
      adopted: true,
      registrationStatus: 'missing',
      managementBlocked: true,
      managementBlockReason: 'The registered container is missing; replacements are not adopted automatically.',
    });
  }
  return inventory;
}

function registrationError(response, error) {
  console.error('Server registration failed:', error.message);
  const status = error instanceof RegistrationError ? error.statusCode : 503;
  const message = error instanceof RegistrationError
    ? error.message
    : 'Docker discovery failed; registration was not changed.';
  json(response, status, { error: message });
}

export function createApp({
  dockerSocketPath = '/var/run/docker.sock',
  stateFilePath = process.env.STATE_FILE || '/data/registrations.json',
  dataView = process.env.DEDICATED_DATA_ENABLED === '1' ? '/managed-data' : null,
  selfId = process.env.HOSTNAME,
  readMountInfo,
} = {}) {
  const registrations = new RegistrationStore(stateFilePath);
  let activeLogs = 0;
  async function inventory() {
    const result = await discoverInventory(dockerSocketPath, { selfId: dataView ? selfId : null });
    result.ownershipContext = dataView
      ? { ...result.ownershipContext, selfId, view: dataView, socketPath: dockerSocketPath, readMountInfo }
      : null;
    return result;
  }
  return createServer(async (request, response) => {
    const logs = /^\/api\/servers\/([a-f0-9]{64})\/logs$/.exec(request.url ?? '');
    if (logs) {
      if (request.method !== 'GET') {
        response.writeHead(405, { Allow: 'GET', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (activeLogs >= 4) {
        json(response, 503, { error: 'Too many log requests; retry shortly.' });
        return;
      }
      activeLogs++;
      const controller = new AbortController();
      response.on('close', () => controller.abort());
      try {
        const result = await readContainerLogs(dockerSocketPath, logs[1], controller.signal);
        if (!response.destroyed) json(response, 200, result);
      } catch (error) {
        if (!response.destroyed) {
          const known = /^(Docker (?:logs|container inspection) unavailable \(HTTP \d+\)\.|Docker logs exceeded the 4 MiB response limit\.|Docker logs connection interrupted\.|Docker logs request timed out\.|Invalid or interrupted Docker log stream\.|Container is missing, is not a Factorio candidate, or has invalid Docker details\.)$/.test(error.message);
          json(response, 503, { error: `Logs unavailable: ${known ? error.message : 'Docker request failed.'} Retry; check the container and logging driver.` });
        }
      } finally {
        activeLogs--;
      }
      return;
    }

    const adoption = /^\/api\/servers\/([a-f0-9]{64})\/adopt$/.exec(request.url ?? '');
    if (adoption) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Method not allowed\n');
        return;
      }
      if ((request.headers['content-length'] && request.headers['content-length'] !== '0')
        || request.headers['transfer-encoding']) {
        request.resume();
        json(response, 400, { error: 'Adoption requests must not include a body.' });
        return;
      }
      try {
        const { servers, containers, ownershipContext } = await inventory();
        const server = servers.find((candidate) => candidate.id === adoption[1]);
        if (!server) {
          throw new RegistrationError('The container is not a discovered Factorio candidate.', 404);
        }
        const ownership = await ownershipFor(server, containers, ownershipContext);
        if (ownership.conflicts.length) {
          throw new RegistrationError(`Mount conflict: ${ownership.conflicts.join(' ')}`, 409);
        }
        const registration = await registrations.adopt({ ...server, mappingFingerprint: ownership.mappingFingerprint });
        json(response, 201, { registration });
      } catch (error) {
        registrationError(response, error);
      }
      return;
    }

    const review = /^\/api\/servers\/([a-f0-9]{64})\/review\/([a-f0-9]{64})$/.exec(request.url ?? '');
    if (review) {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST', 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Method not allowed\n');
        return;
      }
      if ((request.headers['content-length'] && request.headers['content-length'] !== '0')
        || request.headers['transfer-encoding']) {
        request.resume();
        json(response, 400, { error: 'Review requests must not include a body.' });
        return;
      }
      try {
        const [{ servers, containers, ownershipContext }, stored] = await Promise.all([
          inventory(), registrations.list(),
        ]);
        const server = servers.find((item) => item.id === review[1]);
        const registration = stored.find((item) => item.id === review[1]);
        if (!server || !registration) throw new RegistrationError('Registered container is missing.', 404);
        const ownership = await ownershipFor(server, containers, ownershipContext);
        const current = { ...server, mappingFingerprint: ownership.mappingFingerprint };
        if (ownership.conflicts.length || !driftFor(current, registration).length
          || reviewToken(current, registration, ownership) !== review[2]) {
          throw new RegistrationError('Review is stale or a mount conflict exists; refresh and review again.', 409);
        }
        json(response, 200, { registration: await registrations.review(current, registration) });
      } catch (error) {
        registrationError(response, error);
      }
      return;
    }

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
        const [{ servers, containers, ownershipContext }, adopted] = await Promise.all([
          inventory(),
          registrations.list(),
        ]);
        json(response, 200, { servers: await mergeInventory(servers, adopted, containers, ownershipContext) });
      } catch (error) {
        console.error('Server inventory failed:', error.message);
        if (error instanceof RegistrationError) {
          json(response, error.statusCode, { error: error.message });
        } else {
          json(response, 503, { error: `Docker discovery failed: ${error.message}` });
        }
      }
      return;
    }

    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found\n');
  });
}
