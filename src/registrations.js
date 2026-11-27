import { randomUUID } from 'node:crypto';
import { open, mkdir, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

const stateVersion = 3;
const registrationKeys = [
  'id', 'name', 'image', 'imageId', 'version', 'restartPolicy', 'networkMode',
  'ports', 'mounts', 'registeredAt', 'portBindings', 'restartRetries', 'mappingFingerprint',
];

function isStringOrNull(value) {
  return value === null || typeof value === 'string';
}

export class RegistrationError extends Error {
  constructor(message, statusCode = 500, options = {}) {
    super(message, options);
    this.name = 'RegistrationError';
    this.statusCode = statusCode;
  }
}

function isRegistrationState(value) {
  if (!value || ![1, 2, stateVersion].includes(value.version) || !Array.isArray(value.registrations)
    || Object.keys(value).some((key) => !['version', 'registrations'].includes(key))) {
    return false;
  }

  const identities = new Set();
  return value.registrations.every((registration) => {
    if (!registration || typeof registration.id !== 'string'
      || !/^[a-f0-9]{64}$/.test(registration.id)
      || registrationKeys.filter((key) => !['portBindings', 'restartRetries', 'mappingFingerprint'].includes(key))
        .some((key) => !Object.hasOwn(registration, key))
      || Object.keys(registration).some((key) => !registrationKeys.includes(key))
      || typeof registration.name !== 'string'
      || typeof registration.image !== 'string'
      || typeof registration.imageId !== 'string'
      || !isStringOrNull(registration.version)
      || !isStringOrNull(registration.restartPolicy)
      || !isStringOrNull(registration.networkMode)
      || !Array.isArray(registration.ports)
      || !registration.ports.every((port) => port && isStringOrNull(port.ip)
        && (port.hostPort === null || Number.isInteger(port.hostPort))
        && Number.isInteger(port.containerPort)
        && typeof port.protocol === 'string')
      || !Array.isArray(registration.mounts)
      || !registration.mounts.every((mount) => mount && typeof mount.type === 'string'
        && isStringOrNull(mount.source)
        && typeof mount.destination === 'string'
        && typeof mount.readWrite === 'boolean'
        && isStringOrNull(mount.name))
      || typeof registration.registeredAt !== 'string'
      || (registration.portBindings !== undefined && !validPortBindings(registration.portBindings))
      || (registration.restartRetries !== undefined && registration.restartRetries !== null
        && (!Number.isInteger(registration.restartRetries) || registration.restartRetries < 0))
      || (registration.mappingFingerprint !== undefined && registration.mappingFingerprint !== null
        && !/^[a-f0-9]{64}$/.test(registration.mappingFingerprint))
      || !Number.isFinite(Date.parse(registration.registeredAt))
      || identities.has(registration.id)) {
      return false;
    }

    identities.add(registration.id);
    return true;
  });
}

function validPortBindings(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([key, bindings]) => /^\d+\/(?:tcp|udp|sctp)$/.test(key)
      && (bindings === null || (Array.isArray(bindings) && bindings.every((binding) => binding
        && typeof binding.HostIp === 'string' && typeof binding.HostPort === 'string'
        && Object.keys(binding).every((field) => ['HostIp', 'HostPort'].includes(field))))));
}

function snapshot(server, registeredAt) {
  return {
    id: server.id,
    name: server.name,
    image: server.image,
    imageId: server.imageId,
    version: server.version,
    restartPolicy: server.restartPolicy,
    restartRetries: server.restartRetries,
    networkMode: server.networkMode,
    ports: server.ports,
    mounts: server.mounts,
    portBindings: server.portBindings,
    mappingFingerprint: server.mappingFingerprint ?? null,
    registeredAt,
  };
}

async function removeTemporaryFile(path) {
  try {
    await unlink(path);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('Registration temporary file cleanup failed:', error.message);
    }
  }
}

export class RegistrationStore {
  #filePath;
  #queue = Promise.resolve();

  constructor(filePath) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new TypeError('Registration state file path is required');
    }
    this.#filePath = filePath;
  }

  async list() {
    return this.#serialize(async () => (await this.#read()).registrations);
  }

  async adopt(server) {
    return this.#serialize(async () => {
      const state = await this.#read();
      if (state.registrations.some((registration) => registration.id === server.id)) {
        throw new RegistrationError('This container is already adopted.', 409);
      }
      if (state.registrations.some((registration) => registration.name === server.name)) {
        throw new RegistrationError('A registration already uses this container name; investigate the possible replacement.', 409);
      }

      const registration = snapshot(server, new Date().toISOString());

      if (!isRegistrationState({ version: stateVersion, registrations: [registration] })) {
        throw new RegistrationError('Docker returned incomplete registration details.', 503);
      }

      await this.#write({
        version: stateVersion,
        registrations: [...state.registrations, registration],
      });
      return registration;
    });
  }

  async review(server, expectedRegistration) {
    return this.#serialize(async () => {
      const state = await this.#read();
      const index = state.registrations.findIndex((entry) => entry.id === server.id);
      if (index < 0 || JSON.stringify(state.registrations[index]) !== JSON.stringify(expectedRegistration)) {
        throw new RegistrationError('Registration changed; refresh and review again.', 409);
      }
      if (state.registrations.some((entry) => entry.id !== server.id && entry.name === server.name)) {
        throw new RegistrationError('Another registration already uses this container name.', 409);
      }
      const registration = snapshot(server, state.registrations[index].registeredAt);
      if (!isRegistrationState({ version: stateVersion, registrations: [registration] })) {
        throw new RegistrationError('Docker returned incomplete registration details.', 503);
      }
      state.registrations[index] = registration;
      await this.#write({ version: stateVersion, registrations: state.registrations });
      return registration;
    });
  }

  async replaceRegistration(oldId, newServer) {
    return this.#serialize(async () => {
      if (typeof oldId !== 'string' || !/^[a-f0-9]{64}$/.test(oldId)) {
        throw new RegistrationError('Invalid original server identifier.', 400);
      }
      const state = await this.#read();
      const index = state.registrations.findIndex((entry) => entry.id === oldId);
      if (index < 0) {
        throw new RegistrationError('Original registration was not found.', 404);
      }
      if (newServer?.id !== oldId && state.registrations.some((entry) => entry.id === newServer?.id)) {
        throw new RegistrationError('Another registration already uses the new container ID.', 409);
      }
      if (state.registrations.some((entry, idx) => idx !== index && entry.name === newServer?.name)) {
        throw new RegistrationError('Another registration already uses this container name.', 409);
      }
      const registration = snapshot(newServer, state.registrations[index].registeredAt);
      if (!isRegistrationState({ version: stateVersion, registrations: [registration] })) {
        throw new RegistrationError('Docker returned incomplete registration details.', 503);
      }
      state.registrations[index] = registration;
      await this.#write({ version: stateVersion, registrations: state.registrations });
      return registration;
    });
  }

  async remove(id) {
    return this.#serialize(async () => {
      const state = await this.#read();
      const index = state.registrations.findIndex((entry) => entry.id === id);
      if (index < 0) {
        throw new RegistrationError('This server is not registered.', 404);
      }
      const [removed] = state.registrations.splice(index, 1);
      await this.#write({ version: stateVersion, registrations: state.registrations });
      return removed;
    });
  }

  async #read() {
    let text;
    try {
      text = await readFile(this.#filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { version: stateVersion, registrations: [] };
      }
      throw new RegistrationError('Registration state could not be read.', 503, { cause: error });
    }

    let state;
    try {
      state = JSON.parse(text);
    } catch (error) {
      throw new RegistrationError('Registration state is not valid JSON.', 503, { cause: error });
    }
    if (!isRegistrationState(state)) {
      throw new RegistrationError('Registration state has an unsupported or invalid format.', 503);
    }
    return state;
  }

  async #write(state) {
    const directory = dirname(this.#filePath);
    const temporaryPath = `${this.#filePath}.${randomUUID()}.tmp`;
    let handle;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      handle = await open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporaryPath, this.#filePath);
      const directoryHandle = await open(directory, 'r');
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch (closeError) {
          console.error('Registration temporary file close failed:', closeError.message);
        }
      }
      await removeTemporaryFile(temporaryPath);
      throw new RegistrationError('Registration state could not be saved.', 500, { cause: error });
    }
  }

  async #serialize(action) {
    let release;
    const previous = this.#queue;
    this.#queue = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await action();
    } finally {
      release();
    }
  }
}
