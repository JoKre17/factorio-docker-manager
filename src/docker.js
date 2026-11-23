import { request } from 'node:http';

const factorioImage = /^(?:(?:docker\.io|index\.docker\.io)\/)?factoriotools\/factorio(?::[^/]+|@sha256:[a-f0-9]{64})?$/i;

function dockerGet(socketPath, path) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: 'GET' }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Docker API returned HTTP ${response.statusCode} for ${path}`));
        return;
      }

      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          response.destroy(new Error('Docker API response exceeded 8 MiB'));
        } else {
          chunks.push(chunk);
        }
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(new Error(`Invalid Docker API response for ${path}: ${error.message}`));
        }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error(`Docker API timed out for ${path}`)));
    req.on('error', reject);
    req.end();
  });
}

export async function discoverInventory(socketPath) {
  const containers = await dockerGet(socketPath, '/containers/json?all=1');
  if (!Array.isArray(containers)) {
    throw new Error('Invalid Docker container list');
  }

  const identities = new Set();
  for (const container of containers) {
    if (!container || typeof container.Id !== 'string' || !/^[a-f0-9]{64}$/.test(container.Id)) {
      throw new Error('Invalid Docker container ID');
    }
    if (identities.has(container.Id)) {
      throw new Error(`Ambiguous Docker container identity: ${container.Id}`);
    }
    identities.add(container.Id);
  }

  const candidates = containers.filter((container) => (
    typeof container.Image === 'string' && factorioImage.test(container.Image)
  ));
  const servers = await Promise.all(candidates.map(async (container) => {
    const details = await dockerGet(socketPath, `/containers/${container.Id}/json`);
    if (!details || !details.State || !details.Config || !details.HostConfig
      || typeof details.Image !== 'string' || !Object.hasOwn(details.HostConfig, 'PortBindings')
      || !Array.isArray(details.Mounts)
      || !Array.isArray(container.Ports)) {
      throw new Error(`Invalid Docker container details for ${container.Id}`);
    }
    if (details.Id !== container.Id || details.Config.Image !== container.Image) {
      throw new Error(`Docker container identity changed during inspection: ${container.Id}`);
    }

    return {
      id: container.Id,
      name: typeof details.Name === 'string' ? details.Name.replace(/^\//, '') : container.Id,
      image: container.Image,
      imageId: details.Image,
      version: details.Config.Labels?.['factorio.version'] ?? null,
      state: details.State.Status,
      health: details.State.Health?.Status ?? null,
      exitCode: details.State.Running ? null : details.State.ExitCode,
      startedAt: details.State.StartedAt,
      finishedAt: details.State.FinishedAt,
      restartPolicy: details.HostConfig.RestartPolicy?.Name ?? null,
      restartRetries: details.HostConfig.RestartPolicy?.MaximumRetryCount ?? null,
      networkMode: details.HostConfig.NetworkMode,
      ports: container.Ports.map((port) => ({
        ip: port.IP ?? null,
        hostPort: port.PublicPort ?? null,
        containerPort: port.PrivatePort,
        protocol: port.Type,
      })),
      portBindings: details.HostConfig.PortBindings ?? {},
      mounts: details.Mounts.map((mount) => ({
        type: mount.Type,
        source: mount.Source,
        destination: mount.Destination,
        readWrite: mount.RW,
        name: mount.Name ?? null,
      })),
    };
  }));
  return { servers, containers };
}

export async function discoverServers(socketPath) {
  return (await discoverInventory(socketPath)).servers;
}
