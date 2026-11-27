import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { appendFile, chmod, mkdir, open, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const SCRYPT_KEY_BYTES = 64;
const SCRYPT_SALT_BYTES = 16;
const SESSION_COOKIE_NAME = 'fdm_session';

const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_MAX_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const DEFAULT_MAX_SESSIONS = 100;

const DEFAULT_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_RATE_MAX_PER_IP = 5;
const DEFAULT_RATE_MAX_GLOBAL = 30;
const DEFAULT_RATE_MAX_TRACKED_IPS = 1000;

const DEFAULT_AUDIT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB per file (rotated to .1)
const DEFAULT_AUDIT_TAIL_BYTES = 256 * 1024; // 256 KiB read cap
const DEFAULT_AUDIT_LIMIT = 50;
const MAX_AUDIT_LIMIT = 200;

export class SecurityError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'SecurityError';
    this.statusCode = statusCode;
  }
}

export function hashPassword(password, { salt = null } = {}) {
  if (typeof password !== 'string' || password.length === 0 || password.length > 1024) {
    throw new SecurityError('Password must be a non-empty string of at most 1024 characters.', 400);
  }
  const saltBuf = salt === null
    ? randomBytes(SCRYPT_SALT_BYTES)
    : (Buffer.isBuffer(salt) ? salt : Buffer.from(String(salt), 'hex'));
  if (saltBuf.length < 16 || saltBuf.length > 64) {
    throw new SecurityError('Password salt must be between 16 and 64 bytes.', 400);
  }
  const derived = scryptSync(password, saltBuf, SCRYPT_KEY_BYTES, SCRYPT_PARAMS);
  return `scrypt$${saltBuf.toString('hex')}$${derived.toString('hex')}`;
}

export function parsePasswordHash(hashString) {
  if (typeof hashString !== 'string') return null;
  const match = /^scrypt\$([a-f0-9]{32,128})\$([a-f0-9]{64,128})$/.exec(hashString);
  if (!match) return null;
  if (match[1].length % 2 !== 0 || match[2].length % 2 !== 0) return null;
  return {
    salt: Buffer.from(match[1], 'hex'),
    key: Buffer.from(match[2], 'hex'),
  };
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || password.length === 0 || password.length > 1024) {
    return false;
  }
  const parsed = parsePasswordHash(storedHash);
  if (!parsed) return false;
  const derived = scryptSync(password, parsed.salt, parsed.key.length, SCRYPT_PARAMS);
  if (derived.length !== parsed.key.length) return false;
  return timingSafeEqual(derived, parsed.key);
}

function parseBooleanEnv(name, value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  throw new SecurityError(`${name} must be true, false, 1, or 0.`, 500);
}

function readPasswordHashFile(filePath) {
  let info;
  try {
    info = lstatSync(filePath);
  } catch (error) {
    throw new SecurityError(`AUTH_PASSWORD_FILE could not be inspected (${error.code || 'error'}).`, 500);
  }
  if (!info.isFile()) {
    throw new SecurityError('AUTH_PASSWORD_FILE must be a regular file (symlinks and directories are rejected).', 500);
  }
  if ((info.mode & 0o077) !== 0) {
    throw new SecurityError('AUTH_PASSWORD_FILE must have owner-only permissions (mode 0600 or 0400).', 500);
  }
  if (info.size > 4096) {
    throw new SecurityError('AUTH_PASSWORD_FILE exceeds the maximum allowed size.', 500);
  }
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new SecurityError(`AUTH_PASSWORD_FILE could not be read (${error.code || 'error'}).`, 500);
  }
  const cleaned = raw.replace(/\r?\n$/, '');
  if (!parsePasswordHash(cleaned)) {
    throw new SecurityError('AUTH_PASSWORD_FILE does not contain a valid scrypt$<saltHex>$<keyHex> password hash.', 500);
  }
  return cleaned;
}

export function resolveAuthConfig(env = process.env, overrides = null) {
  const required = overrides?.required !== undefined
    ? parseBooleanEnv('AUTH_REQUIRED', overrides.required, false)
    : parseBooleanEnv('AUTH_REQUIRED', env.AUTH_REQUIRED, false);
  const cookieSecure = overrides?.cookieSecure !== undefined
    ? parseBooleanEnv('COOKIE_SECURE', overrides.cookieSecure, false)
    : parseBooleanEnv('COOKIE_SECURE', env.COOKIE_SECURE, false);

  const hashInput = overrides && Object.prototype.hasOwnProperty.call(overrides, 'passwordHash')
    ? overrides.passwordHash
    : env.AUTH_PASSWORD_HASH;
  const fileInput = overrides && Object.prototype.hasOwnProperty.call(overrides, 'passwordFile')
    ? overrides.passwordFile
    : env.AUTH_PASSWORD_FILE;

  const hasHash = hashInput !== undefined && hashInput !== null && hashInput !== '';
  const hasFile = fileInput !== undefined && fileInput !== null && fileInput !== '';

  if (hasHash && hasFile) {
    throw new SecurityError('Configure either AUTH_PASSWORD_HASH or AUTH_PASSWORD_FILE, not both.', 500);
  }

  let passwordHash = null;
  if (hasFile) {
    if (typeof fileInput !== 'string') {
      throw new SecurityError('AUTH_PASSWORD_FILE must be a file path string.', 500);
    }
    passwordHash = readPasswordHashFile(fileInput);
  } else if (hasHash) {
    if (typeof hashInput !== 'string' || !parsePasswordHash(hashInput)) {
      throw new SecurityError('AUTH_PASSWORD_HASH must be in scrypt$<saltHex>$<keyHex> format.', 500);
    }
    passwordHash = hashInput;
  }

  if (required && !passwordHash) {
    throw new SecurityError('AUTH_REQUIRED is enabled, but neither AUTH_PASSWORD_HASH nor AUTH_PASSWORD_FILE is configured.', 500);
  }

  return {
    enabled: Boolean(passwordHash),
    required,
    passwordHash,
    cookieSecure,
    idleTtlMs: overrides?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
    maxTtlMs: overrides?.maxTtlMs ?? DEFAULT_MAX_TTL_MS,
    maxSessions: overrides?.maxSessions ?? DEFAULT_MAX_SESSIONS,
    rateLimit: {
      windowMs: overrides?.rateLimit?.windowMs ?? DEFAULT_RATE_WINDOW_MS,
      maxPerIp: overrides?.rateLimit?.maxPerIp ?? DEFAULT_RATE_MAX_PER_IP,
      maxGlobal: overrides?.rateLimit?.maxGlobal ?? DEFAULT_RATE_MAX_GLOBAL,
      maxTrackedIps: overrides?.rateLimit?.maxTrackedIps ?? DEFAULT_RATE_MAX_TRACKED_IPS,
    },
  };
}

export function securityHeaders({ isApi = false, isHtml = false } = {}) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=(), interest-cohort=()',
    'Content-Security-Policy': isHtml
      ? "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
      : "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  };
  if (isApi) {
    headers['Cache-Control'] = 'no-store';
  }
  return headers;
}

export function parseCookies(cookieHeader) {
  const result = Object.create(null);
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && !Object.prototype.hasOwnProperty.call(result, key)) {
      result[key] = val;
    }
  }
  return result;
}

export function isSameOriginRequest(request) {
  const origin = request.headers.origin;
  if (origin !== undefined) {
    let originHost = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      return false;
    }
    if (!request.headers.host || originHost !== request.headers.host) {
      return false;
    }
  }
  const fetchSite = request.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite.length > 0) {
    const normalized = fetchSite.trim().toLowerCase();
    if (normalized !== 'same-origin' && normalized !== 'none') {
      return false;
    }
  }
  return true;
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function constantTimeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export class AuthManager {
  constructor(config, { nowFn = () => new Date() } = {}) {
    this.enabled = Boolean(config.enabled);
    this.required = Boolean(config.required);
    this.#passwordHash = config.passwordHash ?? null;
    this.cookieSecure = Boolean(config.cookieSecure);
    this.idleTtlMs = config.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.maxTtlMs = config.maxTtlMs ?? DEFAULT_MAX_TTL_MS;
    this.maxSessions = config.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.rateLimit = {
      windowMs: config.rateLimit?.windowMs ?? DEFAULT_RATE_WINDOW_MS,
      maxPerIp: config.rateLimit?.maxPerIp ?? DEFAULT_RATE_MAX_PER_IP,
      maxGlobal: config.rateLimit?.maxGlobal ?? DEFAULT_RATE_MAX_GLOBAL,
      maxTrackedIps: config.rateLimit?.maxTrackedIps ?? DEFAULT_RATE_MAX_TRACKED_IPS,
    };
    this.nowFn = nowFn;
    this.#sessions = new Map();
    this.#ipFailures = new Map();
    this.#globalFailures = [];
  }

  #passwordHash;
  #sessions;
  #ipFailures;
  #globalFailures;

  #nowMs() {
    const val = this.nowFn();
    return val instanceof Date ? val.getTime() : Number(val);
  }

  #pruneSessions(now) {
    for (const [key, session] of this.#sessions) {
      if (now - session.lastSeenAt > this.idleTtlMs || now - session.createdAt > this.maxTtlMs) {
        this.#sessions.delete(key);
      }
    }
  }

  #pruneRateLimits(now) {
    const cutoff = now - this.rateLimit.windowMs;
    while (this.#globalFailures.length > 0 && this.#globalFailures[0] <= cutoff) {
      this.#globalFailures.shift();
    }
    for (const [ip, timestamps] of this.#ipFailures) {
      while (timestamps.length > 0 && timestamps[0] <= cutoff) {
        timestamps.shift();
      }
      if (timestamps.length === 0) {
        this.#ipFailures.delete(ip);
      }
    }
  }

  checkLoginRateLimit(ip) {
    const now = this.#nowMs();
    this.#pruneRateLimits(now);
    const key = typeof ip === 'string' && ip.length > 0 ? ip : 'unknown';
    const ipList = this.#ipFailures.get(key) ?? [];
    if (ipList.length >= this.rateLimit.maxPerIp) {
      const retryAfterMs = Math.max(1000, (ipList[0] + this.rateLimit.windowMs) - now);
      return { allowed: false, retryAfterSeconds: Math.ceil(retryAfterMs / 1000), scope: 'ip' };
    }
    if (this.#globalFailures.length >= this.rateLimit.maxGlobal) {
      const retryAfterMs = Math.max(1000, (this.#globalFailures[0] + this.rateLimit.windowMs) - now);
      return { allowed: false, retryAfterSeconds: Math.ceil(retryAfterMs / 1000), scope: 'global' };
    }
    return { allowed: true, retryAfterSeconds: 0, scope: null };
  }

  recordLoginFailure(ip) {
    const now = this.#nowMs();
    this.#pruneRateLimits(now);
    const key = typeof ip === 'string' && ip.length > 0 ? ip : 'unknown';
    if (!this.#ipFailures.has(key)) {
      if (this.#ipFailures.size >= this.rateLimit.maxTrackedIps) {
        const oldestKey = this.#ipFailures.keys().next().value;
        if (oldestKey !== undefined) this.#ipFailures.delete(oldestKey);
      }
      this.#ipFailures.set(key, []);
    }
    this.#ipFailures.get(key).push(now);
    this.#globalFailures.push(now);
  }

  clearIpFailures(ip) {
    const key = typeof ip === 'string' && ip.length > 0 ? ip : 'unknown';
    this.#ipFailures.delete(key);
  }

  verifyCredentials(password) {
    if (!this.enabled || !this.#passwordHash) return false;
    return verifyPassword(password, this.#passwordHash);
  }

  createSession() {
    const now = this.#nowMs();
    this.#pruneSessions(now);
    while (this.#sessions.size >= this.maxSessions) {
      const oldestKey = this.#sessions.keys().next().value;
      if (oldestKey === undefined) break;
      this.#sessions.delete(oldestKey);
    }
    const rawToken = randomBytes(32).toString('hex');
    const idHash = sha256Hex(rawToken);
    const fingerprint = idHash.slice(0, 12);
    const csrfToken = randomBytes(32).toString('hex');
    const session = {
      idHash,
      fingerprint,
      csrfToken,
      createdAt: now,
      lastSeenAt: now,
    };
    this.#sessions.set(idHash, session);
    return { rawToken, session };
  }

  getSession(request) {
    if (!this.enabled) return null;
    const cookies = parseCookies(request.headers.cookie);
    const rawToken = cookies[SESSION_COOKIE_NAME];
    if (typeof rawToken !== 'string' || !/^[a-f0-9]{64}$/.test(rawToken)) {
      return null;
    }
    const idHash = sha256Hex(rawToken);
    const session = this.#sessions.get(idHash);
    if (!session) return null;
    const now = this.#nowMs();
    if (now - session.lastSeenAt > this.idleTtlMs || now - session.createdAt > this.maxTtlMs) {
      this.#sessions.delete(idHash);
      return null;
    }
    session.lastSeenAt = now;
    return session;
  }

  destroySession(session) {
    if (!session || !session.idHash) return;
    this.#sessions.delete(session.idHash);
  }

  verifyCsrfToken(request, session) {
    if (!session) return false;
    const header = request.headers['x-csrf-token'];
    if (typeof header !== 'string' || header.length === 0) return false;
    return constantTimeStringEqual(header, session.csrfToken);
  }

  sessionCookieHeader(rawToken, request) {
    const secure = this.cookieSecure || Boolean(request?.socket?.encrypted);
    return `${SESSION_COOKIE_NAME}=${rawToken}; HttpOnly; SameSite=Strict; Path=/${secure ? '; Secure' : ''}`;
  }

  clearCookieHeader(request) {
    const secure = this.cookieSecure || Boolean(request?.socket?.encrypted);
    return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
  }
}

export function classifyAuditEvent(method, pathname) {
  if (/^\/api\/servers\/[a-f0-9]{64}\/adopt$/.test(pathname)) return 'server.adopt';
  if (/^\/api\/servers\/[a-f0-9]{64}\/review\/[a-f0-9]{64}$/.test(pathname)) return 'server.review';
  if (/^\/api\/servers\/[a-f0-9]{64}\/registration$/.test(pathname)) return 'server.unregister';
  if (/^\/api\/servers\/[a-f0-9]{64}\/container$/.test(pathname)) return 'server.container_remove';
  const op = /^\/api\/servers\/[a-f0-9]{64}\/operations\/([a-z-]+)$/.exec(pathname);
  if (op) return `server.operation.${op[1]}`;
  if (/^\/api\/servers\/[a-f0-9]{64}\/uploads$/.test(pathname)) return 'server.upload';
  if (/^\/api\/servers\/[a-f0-9]{64}\/uploads\/[^/]+$/.test(pathname) && method === 'DELETE') return 'server.upload.delete';
  if (/^\/api\/servers\/[a-f0-9]{64}\/saves\/[^/]+\/stage$/.test(pathname)) return 'server.save_stage';
  if (/^\/api\/servers\/[a-f0-9]{64}\/rcon\/save$/.test(pathname)) return 'server.rcon_save';
  if (/^\/api\/servers\/[a-f0-9]{64}\/rcon\/announce$/.test(pathname)) return 'server.rcon_announce';
  if (/^\/api\/servers\/[a-f0-9]{64}\/selection-review$/.test(pathname)) return 'server.selection_review';
  if (/^\/api\/servers\/[a-f0-9]{64}\/config\/overrides$/.test(pathname)) return 'server.config_overrides';
  if (/^\/api\/servers\/[a-f0-9]{64}\/config\/import-template$/.test(pathname)) return 'server.config.import_template';
  if (/^\/api\/servers\/[a-f0-9]{64}\/config\/preview$/.test(pathname)) return 'server.config_preview';
  if (/^\/api\/servers\/[a-f0-9]{64}\/mods\/preview$/.test(pathname)) return 'server.mods_preview';
  if (/^\/api\/servers\/[a-f0-9]{64}\/updates\/check$/.test(pathname)) return 'server.update_check';
  if (/^\/api\/servers\/[a-f0-9]{64}\/updates(?:\/clear-failed)?$/.test(pathname)) return 'server.update_policy';
  if (/^\/api\/servers\/[a-f0-9]{64}\/upgrade\/preview$/.test(pathname)) return 'server.upgrade_preview';
  if (pathname === '/api/mods' && method === 'POST') return 'mods.upload';
  if (/^\/api\/mods\/[^/]+\/[^/]+$/.test(pathname) && method === 'DELETE') return 'mods.delete';
  if (/^\/api\/servers\/[a-f0-9]{64}\/retention$/.test(pathname)) return 'server.retention_policy';
  if (/^\/api\/servers\/[a-f0-9]{64}\/backups\/retention-preview$/.test(pathname)) return 'server.retention_preview';
  if (/^\/api\/servers\/[a-f0-9]{64}\/backups\/[^/]+\/protection$/.test(pathname)) return 'server.backup_protection';
  if (pathname === '/api/config/templates' && method === 'POST') return 'config.template_import';
  if (/^\/api\/config\/templates\/[a-f0-9-]{36}$/.test(pathname) && method === 'DELETE') return 'config.template_delete';
  if ((pathname === '/api/server-templates' || pathname === '/api/server-templates/defaults') && method === 'PUT') return 'server.template_update';
  if (pathname === '/api/servers/create-preview' && method === 'POST') return 'server.create_preview';
  if (pathname === '/api/servers/create' && method === 'POST') return 'server.create';
  return 'api.mutation';
}

export function extractServerIdFromPath(pathname) {
  const match = /^\/api\/servers\/([a-f0-9]{64})(?:\/|$)/.exec(pathname);
  return match ? match[1] : null;
}

export class AuditLog {
  constructor(filePath, {
    nowFn = () => new Date(),
    maxFileBytes = DEFAULT_AUDIT_MAX_BYTES,
    tailBytes = DEFAULT_AUDIT_TAIL_BYTES,
  } = {}) {
    this.filePath = filePath;
    this.nowFn = nowFn;
    this.maxFileBytes = maxFileBytes;
    this.tailBytes = tailBytes;
    this.#queue = Promise.resolve();
  }

  #queue;

  record({ event, actor, method = null, path = null, status = null, serverId = null, detail = null }) {
    const now = this.nowFn();
    const timestamp = (now instanceof Date ? now : new Date(now)).toISOString();
    const entry = {
      timestamp,
      event: String(event),
      actor: String(actor || 'anonymous'),
      method: method ? String(method) : null,
      path: path ? String(path) : null,
      status: Number.isInteger(status) ? status : null,
      serverId: typeof serverId === 'string' && /^[a-f0-9]{64}$/.test(serverId) ? serverId : null,
      ...(detail ? { detail: String(detail).slice(0, 240) } : {}),
    };
    const line = `${JSON.stringify(entry)}\n`;
    const task = this.#queue.then(() => this.#appendLine(line));
    this.#queue = task.catch(() => {});
    return task;
  }

  async #appendLine(line) {
    try {
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      try {
        const info = await stat(this.filePath);
        if (info.size >= this.maxFileBytes) {
          await rename(this.filePath, `${this.filePath}.1`);
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await appendFile(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
      await chmod(this.filePath, 0o600).catch(() => {});
    } catch (error) {
      console.error('Audit log write failed:', error.message);
    }
  }

  async flush() {
    await this.#queue;
  }

  async readRecent(limit = DEFAULT_AUDIT_LIMIT) {
    await this.#queue;
    const bounded = Number.isInteger(limit)
      ? Math.max(1, Math.min(MAX_AUDIT_LIMIT, limit))
      : DEFAULT_AUDIT_LIMIT;

    let handle;
    try {
      handle = await open(this.filePath, 'r');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { entries: [], count: 0, truncated: false };
      }
      throw error;
    }

    try {
      const info = await handle.stat();
      if (info.size === 0) {
        return { entries: [], count: 0, truncated: false };
      }
      const readLength = Math.min(info.size, this.tailBytes);
      const startOffset = info.size - readLength;
      const buf = Buffer.alloc(readLength);
      const { bytesRead } = await handle.read(buf, 0, readLength, startOffset);
      let text = buf.subarray(0, bytesRead).toString('utf8');
      const truncatedBySize = startOffset > 0;
      if (truncatedBySize) {
        const firstNewline = text.indexOf('\n');
        text = firstNewline === -1 ? '' : text.slice(firstNewline + 1);
      }
      const lines = text.split('\n').filter((line) => line.trim().length > 0);
      const parsed = [];
      for (const line of lines) {
        try {
          const item = JSON.parse(line);
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            parsed.push(item);
          }
        } catch {
          // Skip malformed lines without failing the entire audit view.
        }
      }
      const truncated = truncatedBySize || parsed.length > bounded;
      const entries = parsed.slice(-bounded).reverse();
      return { entries, count: entries.length, truncated };
    } finally {
      await handle.close();
    }
  }
}
