import { createConnection, isIP, isIPv4, isIPv6 } from 'node:net';
import { extractContainerNetworking, isLoopbackIp, normalizeHostIp } from './networking.js';

const RCON_SERVERDATA_RESPONSE_VALUE = 0;
const RCON_SERVERDATA_EXECCOMMAND = 2;
const RCON_SERVERDATA_AUTH_RESPONSE = 2;
const RCON_SERVERDATA_AUTH = 3;

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_REQUEST_BYTES = 4096;
const MAX_PACKET_BYTES = 65536;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_BUFFER_BYTES = 128 * 1024;
const MAX_ANNOUNCE_LENGTH = 200;

export class RconError extends Error {
  constructor(message, statusCode = 503) {
    super(message);
    this.name = 'RconError';
    this.statusCode = statusCode;
  }
}

function parseIpv4Octets(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function isPrivateIpv4(ip) {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  return false;
}

export function isPrivateRconHost(host) {
  if (typeof host !== 'string') return false;
  let cleaned = host.trim();
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1);
  }
  if (!cleaned || isIP(cleaned) === 0) return false;
  if (isIPv4(cleaned)) {
    return isPrivateIpv4(cleaned);
  }
  if (isIPv6(cleaned)) {
    const lower = cleaned.toLowerCase();
    if (lower === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateIpv4(mapped[1]);
    // RFC 4193 Unique Local Addresses fc00::/7
    const firstHextet = lower.split(':')[0];
    if (/^[0-9a-f]{1,4}$/.test(firstHextet)) {
      const value = Number.parseInt(firstHextet, 16);
      if ((value & 0xfe00) === 0xfc00) return true;
    }
    return false;
  }
  return false;
}

export function assertPrivateRconHost(host) {
  if (!isPrivateRconHost(host)) {
    throw new RconError('RCON target host is not a permitted loopback or private Docker network IP.', 409);
  }
}

export function encodeRconPacket(id, type, body = '') {
  const bodyBuf = Buffer.from(String(body), 'utf8');
  if (bodyBuf.length > MAX_REQUEST_BYTES) {
    throw new RconError('RCON command payload exceeds the maximum allowed length.', 400);
  }
  const size = 4 + 4 + bodyBuf.length + 2;
  const packet = Buffer.alloc(4 + size);
  packet.writeInt32LE(size, 0);
  packet.writeInt32LE(id, 4);
  packet.writeInt32LE(type, 8);
  bodyBuf.copy(packet, 12);
  packet[12 + bodyBuf.length] = 0;
  packet[13 + bodyBuf.length] = 0;
  return packet;
}

export function decodeRconPackets(buffer) {
  const packets = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const size = buffer.readInt32LE(offset);
    if (size < 10 || size > MAX_PACKET_BYTES) {
      throw new RconError('Invalid RCON packet length received.', 502);
    }
    if (offset + 4 + size > buffer.length) break;
    const id = buffer.readInt32LE(offset + 4);
    const type = buffer.readInt32LE(offset + 8);
    const bodyEnd = offset + 4 + size - 2;
    if (buffer[bodyEnd] !== 0 || buffer[bodyEnd + 1] !== 0) {
      throw new RconError('Malformed RCON packet terminator received.', 502);
    }
    const body = buffer.subarray(offset + 12, bodyEnd).toString('utf8');
    packets.push({ id, type, body });
    offset += 4 + size;
  }
  return { packets, remaining: buffer.subarray(offset) };
}

export function sanitizeRconAnnouncement(message) {
  if (typeof message !== 'string') {
    throw new RconError('Announcement message must be a string.', 400);
  }
  if (/[\u0000-\u001f\u007f]/u.test(message)) {
    throw new RconError('Announcement must be a single line without newlines or control characters.', 400);
  }
  const trimmed = message.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ANNOUNCE_LENGTH) {
    throw new RconError(`Announcement must be between 1 and ${MAX_ANNOUNCE_LENGTH} characters.`, 400);
  }
  if (trimmed.startsWith('/')) {
    throw new RconError('Announcement cannot start with "/" or execute console commands.', 400);
  }
  return {
    displayMessage: trimmed,
    wireMessage: `[Manager] ${trimmed}`,
  };
}

export function parsePlayersOnlineResponse(text) {
  const raw = typeof text === 'string' ? text : '';
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let onlineCount = null;
  const players = [];
  for (const line of lines) {
    const header = /^Online players\s*\((\d+)\)\s*:?\s*$/i.exec(line);
    if (header) {
      onlineCount = Number(header[1]);
      continue;
    }
    if (/^Online players\b/i.test(line)) {
      const countMatch = /\((\d+)\)/.exec(line);
      if (countMatch) onlineCount = Number(countMatch[1]);
      continue;
    }
    const cleaned = line.replace(/\s*\(online\)\s*$/i, '').trim();
    if (cleaned && players.length < 500) {
      players.push(cleaned);
    }
  }
  if (onlineCount === null) {
    onlineCount = players.length;
  }
  return { onlineCount, players };
}

export function resolveRconTargetsFromDetails(details) {
  if (!details || !details.State?.Running) {
    return [];
  }
  const profile = extractContainerNetworking(details, null, { isFactorio: true });
  const rconPort = profile.rconPort;
  const targets = [];
  const seen = new Set();
  const addTarget = (host, port, source) => {
    const norm = normalizeHostIp(host);
    const connectHost = norm === 'localhost' ? '127.0.0.1' : norm;
    if (!isPrivateRconHost(connectHost)) return;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    const key = `${connectHost}:${port}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ host: connectHost, port, source });
  };

  if (profile.isHostNetwork) {
    const hostBind = profile.published.find((ep) => ep.role === 'rcon');
    const rawHost = hostBind?.rawHostIp ?? '';
    if (rawHost === '::1') addTarget('::1', rconPort, 'host-network-loopback');
    else addTarget('127.0.0.1', rconPort, 'host-network-loopback');
    return targets;
  }

  for (const ep of profile.published) {
    if (ep.role !== 'rcon' || ep.hostPort === null) continue;
    if (isLoopbackIp(ep.rawHostIp)) {
      addTarget(ep.rawHostIp, ep.hostPort, 'loopback-published');
    }
  }

  const networks = details.NetworkSettings?.Networks;
  if (networks && typeof networks === 'object' && !Array.isArray(networks)) {
    for (const netConfig of Object.values(networks)) {
      if (!netConfig || typeof netConfig !== 'object') continue;
      if (typeof netConfig.IPAddress === 'string' && netConfig.IPAddress) {
        addTarget(netConfig.IPAddress, rconPort, 'docker-network');
      }
      if (typeof netConfig.GlobalIPv6Address === 'string' && netConfig.GlobalIPv6Address) {
        addTarget(netConfig.GlobalIPv6Address, rconPort, 'docker-network-ipv6');
      }
    }
  }

  return targets;
}

class RconConnectionError extends RconError {
  constructor(message, { authFailed = false } = {}) {
    super(message, authFailed ? 401 : 503);
    this.authFailed = authFailed;
  }
}

export async function executeSingleRconSession({ host, port, password, commands, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  assertPrivateRconHost(host);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RconError('Invalid RCON TCP port.', 400);
  }
  if (typeof password !== 'string' || password.length === 0) {
    throw new RconError('RCON password is missing.', 409);
  }
  if (!Array.isArray(commands) || commands.length === 0) {
    throw new RconError('At least one RCON command is required.', 400);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = Buffer.alloc(0);
    let state = 'connecting';
    let commandIndex = 0;
    let currentChunks = [];
    let currentBytes = 0;
    let collectTimer = null;
    const results = [];

    const authId = 1;
    const cmdBaseId = 100;

    const socket = createConnection({ host, port });

    const cleanup = () => {
      if (collectTimer) {
        clearTimeout(collectTimer);
        collectTimer = null;
      }
      clearTimeout(overallTimer);
      socket.removeAllListeners();
      socket.destroy();
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error instanceof RconError ? error : new RconError('RCON connection failed.', 503));
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(results);
    };

    const overallTimer = setTimeout(() => {
      fail(new RconError(`RCON request timed out after ${timeoutMs} ms.`, 504));
    }, timeoutMs);

    const sendNextCommand = () => {
      if (commandIndex >= commands.length) {
        finish();
        return;
      }
      state = 'command';
      currentChunks = [];
      currentBytes = 0;
      const cmdId = cmdBaseId + commandIndex;
      socket.write(encodeRconPacket(cmdId, RCON_SERVERDATA_EXECCOMMAND, commands[commandIndex]));
    };

    const finalizeCurrentCommand = () => {
      if (collectTimer) {
        clearTimeout(collectTimer);
        collectTimer = null;
      }
      results.push(currentChunks.join(''));
      commandIndex++;
      sendNextCommand();
    };

    socket.on('connect', () => {
      state = 'auth';
      socket.write(encodeRconPacket(authId, RCON_SERVERDATA_AUTH, password));
    });

    socket.on('data', (chunk) => {
      if (settled) return;
      if (buffer.length + chunk.length > MAX_BUFFER_BYTES) {
        fail(new RconError('RCON response exceeded buffer limit.', 502));
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      let decoded;
      try {
        decoded = decodeRconPackets(buffer);
      } catch (error) {
        fail(error);
        return;
      }
      buffer = decoded.remaining;

      for (const packet of decoded.packets) {
        if (state === 'auth') {
          if (packet.id === -1) {
            fail(new RconConnectionError('RCON authentication failed; verify /factorio/config/rconpw matches the running server.', { authFailed: true }));
            return;
          }
          if (packet.type === RCON_SERVERDATA_AUTH_RESPONSE && packet.id === authId) {
            sendNextCommand();
            if (settled) return;
          }
          // Ignore optional empty SERVERDATA_RESPONSE_VALUE sent before AUTH_RESPONSE.
          continue;
        }

        if (state === 'command') {
          const expectedId = cmdBaseId + commandIndex;
          if (packet.id !== expectedId) continue;
          if (currentBytes + Buffer.byteLength(packet.body, 'utf8') > MAX_RESPONSE_BYTES) {
            fail(new RconError('RCON command response exceeded the 64 KiB limit.', 502));
            return;
          }
          currentChunks.push(packet.body);
          currentBytes += Buffer.byteLength(packet.body, 'utf8');
          if (collectTimer) clearTimeout(collectTimer);
          // Single-packet responses (<3500 bytes) settle right away; larger responses allow a brief 40ms window for continuation frames.
          if (Buffer.byteLength(packet.body, 'utf8') < 3500) {
            finalizeCurrentCommand();
            if (settled) return;
          } else {
            collectTimer = setTimeout(finalizeCurrentCommand, 40);
          }
        }
      }
    });

    socket.on('error', (error) => {
      const code = error?.code ? ` (${error.code})` : '';
      fail(new RconConnectionError(`Unable to reach local RCON endpoint${code}.`));
    });

    socket.on('end', () => {
      if (settled) return;
      if (state === 'command' && currentChunks.length > 0) {
        finalizeCurrentCommand();
      } else {
        fail(new RconConnectionError('RCON connection closed unexpectedly before completing the request.'));
      }
    });
  });
}

async function runWithTargets({ targets, password, commands, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new RconError('No private loopback or Docker bridge RCON endpoint is available for this container.', 409);
  }
  let lastError = null;
  for (const target of targets) {
    try {
      return await executeSingleRconSession({
        host: target.host,
        port: target.port,
        password,
        commands,
        timeoutMs,
      });
    } catch (error) {
      lastError = error;
      if (error instanceof RconConnectionError && error.authFailed) {
        throw error;
      }
    }
  }
  throw lastError ?? new RconError('RCON endpoint is unreachable.', 503);
}

export async function runRconStatus({ targets, password, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const responses = await runWithTargets({
    targets,
    password,
    commands: ['/players online', '/time'],
    timeoutMs,
  });
  const parsedPlayers = parsePlayersOnlineResponse(responses[0] ?? '');
  const rawTime = typeof responses[1] === 'string' ? responses[1].trim() : '';
  const uptimeText = rawTime && !/^unknown command/i.test(rawTime)
    ? rawTime.split(/\r?\n/)[0].slice(0, 120)
    : null;
  return {
    onlineCount: parsedPlayers.onlineCount,
    players: parsedPlayers.players,
    uptimeText,
  };
}

export async function runRconCommand({ targets, password, command, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const responses = await runWithTargets({
    targets,
    password,
    commands: [command],
    timeoutMs,
  });
  return String(responses[0] ?? '').trim().slice(0, 500);
}
