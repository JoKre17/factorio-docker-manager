import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { mergeSettings } from './settings.js';

export const supportedConfigFiles = ['server-settings.json', 'map-gen-settings.json', 'map-settings.json'];
export const protectedConfigFiles = [
  'server-id.json',
  'server-adminlist.json',
  'server-banlist.json',
  'server-whitelist.json',
  'rconpw',
];

export const playerListFiles = Object.freeze({
  whitelist: 'server-whitelist.json',
  adminlist: 'server-adminlist.json',
  banlist: 'server-banlist.json',
});

export const allowedCredentialKeys = Object.freeze(['game_password', 'username', 'token']);
const allowedCredentialKeySet = new Set(allowedCredentialKeys);

export const playerListLimits = Object.freeze({
  maxEntries: 1000,
  maxUsernameLength: 64,
});

export const credentialLimits = Object.freeze({
  maxValueLength: 512,
});

export const configTemplateLimits = {
  maxTemplates: 100,
  maxTemplateBytes: 256 * 1024,
  maxOverrideBytes: 64 * 1024,
};

const stateVersion = 1;
const versionPattern = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9._-]+)?$/;
const imageIdPattern = /^sha256:[a-f0-9]{64}$/;
const templateNamePattern = /^[\x20-\x7e]{1,80}$/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const exactSecretKeys = new Set([
  'game_password',
  'token',
  'username',
  'password',
  'rcon_password',
  'rconpw',
  'rcon',
]);
const secretKeyPattern = /(?:password|passwd|secret|token|api[_-]?key|credential|private[_-]?key)/i;

export class ConfigTemplateError extends Error {
  constructor(message, statusCode = 400, options = {}) {
    super(message, options);
    this.name = 'ConfigTemplateError';
    this.statusCode = statusCode;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function isSecretKey(key) {
  if (typeof key !== 'string') return false;
  const lower = key.toLowerCase();
  return exactSecretKeys.has(lower) || secretKeyPattern.test(key);
}

export function findSecretPaths(value, prefix = '') {
  const found = [];
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      found.push(...findSecretPaths(value[index], `${prefix}[${index}]`));
    }
  } else if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (isSecretKey(key)) {
        found.push({ path, value: child });
      } else {
        found.push(...findSecretPaths(child, path));
      }
    }
  }
  return found;
}

export function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (isPlainObject(value)) {
    const result = {};
    for (const [key, child] of Object.entries(value)) {
      result[key] = isSecretKey(key) ? '[REDACTED]' : redactSecrets(child);
    }
    return result;
  }
  return value;
}

function stripSecretsFromTemplate(value, prefix = '', placeholders = []) {
  if (Array.isArray(value)) {
    return value.map((item, index) => stripSecretsFromTemplate(item, `${prefix}[${index}]`, placeholders));
  }
  if (isPlainObject(value)) {
    const result = {};
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (isSecretKey(key)) {
        if (child !== '' && child !== null) {
          throw new ConfigTemplateError(
            `Template contains a non-empty secret field ("${path}"). Clear secret values before importing; protected secret storage is not implemented.`,
            400,
          );
        }
        placeholders.push(path);
      } else {
        result[key] = stripSecretsFromTemplate(child, path, placeholders);
      }
    }
    return result;
  }
  return value;
}

export function stripAllSecrets(value, prefix = '', stripped = []) {
  if (Array.isArray(value)) {
    const cleaned = value.map((item, index) => stripAllSecrets(item, `${prefix}[${index}]`, stripped).cleaned);
    return { cleaned, stripped };
  }
  if (isPlainObject(value)) {
    const cleaned = {};
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (isSecretKey(key)) {
        stripped.push(path);
      } else {
        cleaned[key] = stripAllSecrets(child, path, stripped).cleaned;
      }
    }
    return { cleaned, stripped };
  }
  return { cleaned: value, stripped };
}

function validateJsonObject(value, label, maxBytes) {
  if (!isPlainObject(value)) {
    throw new ConfigTemplateError(`${label} must be a JSON object.`, 400);
  }
  let normalized;
  try {
    normalized = mergeSettings(value, {});
  } catch (error) {
    throw new ConfigTemplateError(`${label} is invalid: ${error.message}`, 400);
  }
  const bytes = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
  if (bytes > maxBytes) {
    throw new ConfigTemplateError(`${label} exceeds the ${maxBytes}-byte limit.`, 413);
  }
  return normalized;
}

export function validateTemplateCompleteness(targetFile, content) {
  if (!supportedConfigFiles.includes(targetFile)) {
    throw new ConfigTemplateError(
      `Unsupported target config file "${targetFile}". Supported files: ${supportedConfigFiles.join(', ')}.`,
      400,
    );
  }
  const normalized = validateJsonObject(content, 'Template content', configTemplateLimits.maxTemplateBytes);

  if (targetFile === 'server-settings.json') {
    const missing = [];
    if (typeof normalized.name !== 'string') missing.push('name (string)');
    if (typeof normalized.description !== 'string') missing.push('description (string)');
    if (!Array.isArray(normalized.tags) || !normalized.tags.every((item) => typeof item === 'string')) {
      missing.push('tags (string array)');
    }
    if (!Number.isInteger(normalized.max_players) || normalized.max_players < 0) missing.push('max_players (non-negative integer)');
    if (!isPlainObject(normalized.visibility)
      || typeof normalized.visibility.public !== 'boolean'
      || typeof normalized.visibility.lan !== 'boolean') {
      missing.push('visibility.{public,lan} (booleans)');
    }
    if (!Number.isInteger(normalized.autosave_interval) || normalized.autosave_interval < 0) {
      missing.push('autosave_interval (non-negative integer)');
    }
    if (!Number.isInteger(normalized.autosave_slots) || normalized.autosave_slots < 0) {
      missing.push('autosave_slots (non-negative integer)');
    }
    if (!Number.isInteger(normalized.afk_autokick_interval) || normalized.afk_autokick_interval < 0) {
      missing.push('afk_autokick_interval (non-negative integer)');
    }
    if (typeof normalized.auto_pause !== 'boolean') missing.push('auto_pause (boolean)');
    if (missing.length) {
      throw new ConfigTemplateError(
        `Incomplete server-settings.json template; missing or invalid required fields: ${missing.join(', ')}.`,
        400,
      );
    }
  } else if (targetFile === 'map-gen-settings.json') {
    const missing = [];
    if (typeof normalized.width !== 'number') missing.push('width (number)');
    if (typeof normalized.height !== 'number') missing.push('height (number)');
    if (typeof normalized.starting_area !== 'number') missing.push('starting_area (number)');
    if (typeof normalized.peaceful_mode !== 'boolean') missing.push('peaceful_mode (boolean)');
    if (!isPlainObject(normalized.autoplace_controls)) missing.push('autoplace_controls (object)');
    if (!isPlainObject(normalized.cliff_settings)) missing.push('cliff_settings (object)');
    if (missing.length) {
      throw new ConfigTemplateError(
        `Incomplete map-gen-settings.json template; missing or invalid required fields: ${missing.join(', ')}.`,
        400,
      );
    }
  } else if (targetFile === 'map-settings.json') {
    const requiredObjects = [
      'difficulty_settings',
      'pollution',
      'enemy_evolution',
      'enemy_expansion',
      'unit_group',
      'steering',
      'path_finder',
    ];
    const missing = requiredObjects.filter((field) => !isPlainObject(normalized[field])).map((field) => `${field} (object)`);
    if (typeof normalized.max_failed_behavior_count !== 'number') {
      missing.push('max_failed_behavior_count (number)');
    }
    if (missing.length) {
      throw new ConfigTemplateError(
        `Incomplete map-settings.json template; missing or invalid required fields: ${missing.join(', ')}.`,
        400,
      );
    }
  }

  return normalized;
}

export function validateOverrides(overrides) {
  const normalized = validateJsonObject(overrides, 'Overrides', configTemplateLimits.maxOverrideBytes);
  const secrets = findSecretPaths(normalized);
  if (secrets.length) {
    throw new ConfigTemplateError(
      `Secret fields (${secrets.map((entry) => entry.path).join(', ')}) cannot be edited through plain overrides; existing live secret values are preserved until protected secret storage is implemented.`,
      400,
    );
  }
  return normalized;
}

export function parsePlayerListContent(rawText, fileName) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ConfigTemplateError(`The live ${fileName} is not valid JSON.`, 409);
  }
  if (!Array.isArray(parsed)) {
    throw new ConfigTemplateError(`The live ${fileName} is not a JSON array.`, 409);
  }
  const allowBanObjects = fileName === playerListFiles.banlist;
  const entries = [];
  const seen = new Set();
  for (const item of parsed) {
    let rawName;
    if (typeof item === 'string') {
      rawName = item;
    } else if (allowBanObjects && isPlainObject(item) && typeof item.username === 'string') {
      rawName = item.username;
    } else {
      throw new ConfigTemplateError(`The live ${fileName} contains an unsupported entry format.`, 409);
    }
    const trimmed = rawName.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    entries.push(trimmed);
  }
  return entries;
}

function validatePlayerListArray(value, label) {
  if (!Array.isArray(value)) {
    throw new ConfigTemplateError(`${label} must be an array of usernames.`, 400);
  }
  if (value.length > playerListLimits.maxEntries) {
    throw new ConfigTemplateError(`${label} exceeds the maximum of ${playerListLimits.maxEntries} entries.`, 400);
  }
  const result = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new ConfigTemplateError(`${label} entries must be strings.`, 400);
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      throw new ConfigTemplateError(`${label} entries must be non-empty usernames.`, 400);
    }
    if (trimmed.length > playerListLimits.maxUsernameLength) {
      throw new ConfigTemplateError(
        `${label} username exceeds the ${playerListLimits.maxUsernameLength}-character limit.`,
        400,
      );
    }
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
      throw new ConfigTemplateError(`${label} usernames cannot contain control characters or null bytes.`, 400);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

export function validatePlayerListsInput(input) {
  if (!isPlainObject(input)) {
    throw new ConfigTemplateError('Player lists update requires a JSON object.', 400);
  }
  return {
    whitelist: validatePlayerListArray(input.whitelist, 'whitelist'),
    adminlist: validatePlayerListArray(input.adminlist, 'adminlist'),
    banlist: validatePlayerListArray(input.banlist, 'banlist'),
  };
}

export function validateCredentialsInput(credentials) {
  if (!isPlainObject(credentials)) {
    throw new ConfigTemplateError('Credentials update requires a "credentials" JSON object.', 400);
  }
  const keys = Object.keys(credentials);
  if (keys.length === 0) {
    throw new ConfigTemplateError('Provide at least one credential field to update (game_password, username, or token).', 400);
  }
  const cleaned = {};
  for (const key of keys) {
    if (!allowedCredentialKeySet.has(key)) {
      throw new ConfigTemplateError(
        `Unsupported credential field "${key}". Allowed fields: ${allowedCredentialKeys.join(', ')}.`,
        400,
      );
    }
    const value = credentials[key];
    if (typeof value !== 'string') {
      throw new ConfigTemplateError(`Credential field "${key}" must be a string.`, 400);
    }
    if (value.length > credentialLimits.maxValueLength) {
      throw new ConfigTemplateError(
        `Credential field "${key}" exceeds the ${credentialLimits.maxValueLength}-character limit.`,
        400,
      );
    }
    if (/[\0\r\n]/.test(value)) {
      throw new ConfigTemplateError(`Credential field "${key}" cannot contain null bytes or line breaks.`, 400);
    }
    cleaned[key] = value;
  }
  return {
    credentials: cleaned,
    updatedFields: Object.keys(cleaned).sort(),
  };
}

export function credentialsStatusFromConfig(liveConfig) {
  if (!isPlainObject(liveConfig)) {
    return { game_password: false, username: false, token: false };
  }
  return {
    game_password: typeof liveConfig.game_password === 'string' && liveConfig.game_password.length > 0,
    username: typeof liveConfig.username === 'string' && liveConfig.username.length > 0,
    token: typeof liveConfig.token === 'string' && liveConfig.token.length > 0,
  };
}

export function assertVersionCompatible(template, server) {
  if (!server || typeof server.version !== 'string' || !versionPattern.test(server.version)) {
    throw new ConfigTemplateError(
      'The target server Factorio version label is missing or unsupported; template compatibility cannot be verified.',
      409,
    );
  }
  if (template.factorioVersion !== server.version) {
    throw new ConfigTemplateError(
      `Template "${template.name}" targets Factorio ${template.factorioVersion}, which does not match the server's inspected version ${server.version}.`,
      409,
    );
  }
  if (template.imageId !== null && template.imageId !== undefined) {
    if (typeof server.imageId !== 'string' || server.imageId !== template.imageId) {
      throw new ConfigTemplateError(
        `Template "${template.name}" is pinned to a different Factorio image ID than the target server.`,
        409,
      );
    }
  }
}

function copyLiveSecrets(target, live, prefix = '', preserved = []) {
  if (!isPlainObject(live)) return;
  for (const [key, value] of Object.entries(live)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isSecretKey(key)) {
      target[key] = Array.isArray(value) || isPlainObject(value) ? mergeSettings({ v: value }, {}).v : value;
      preserved.push(path);
    } else if (isPlainObject(value) && isPlainObject(target[key])) {
      copyLiveSecrets(target[key], value, path, preserved);
    }
  }
}

function ensureTopLevelPlaceholders(target, placeholders, preservedSet) {
  for (const path of placeholders) {
    if (preservedSet.has(path)) continue;
    if (!path.includes('.') && !path.includes('[') && !Object.hasOwn(target, path)) {
      target[path] = '';
    }
  }
}

export function diffRedactedConfig(beforeObj, afterObj) {
  const left = redactSecrets(isPlainObject(beforeObj) ? beforeObj : {});
  const right = redactSecrets(isPlainObject(afterObj) ? afterObj : {});
  const changes = [];
  let unchangedCount = 0;

  function walk(a, b, prefix) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const key of keys) {
      if (isSecretKey(key)) continue;
      const path = prefix ? `${prefix}.${key}` : key;
      const hasA = Object.hasOwn(a, key);
      const hasB = Object.hasOwn(b, key);
      if (!hasA && hasB) {
        changes.push({ path, change: 'added', before: null, after: b[key] });
      } else if (hasA && !hasB) {
        changes.push({ path, change: 'removed', before: a[key], after: null });
      } else if (isPlainObject(a[key]) && isPlainObject(b[key])) {
        walk(a[key], b[key], path);
      } else if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) {
        changes.push({ path, change: 'changed', before: a[key], after: b[key] });
      } else {
        unchangedCount++;
      }
    }
  }

  walk(left, right, '');
  return { changes, unchangedCount };
}

export function renderConfigWithPreservedSecrets(template, overrides, liveConfig) {
  const validOverrides = validateOverrides(overrides);
  const merged = mergeSettings(template.content, validOverrides);
  const preservedSecretFields = [];
  if (isPlainObject(liveConfig)) {
    copyLiveSecrets(merged, liveConfig, '', preservedSecretFields);
  }
  const preservedSet = new Set(preservedSecretFields);
  ensureTopLevelPlaceholders(merged, template.secretPlaceholders ?? [], preservedSet);
  preservedSecretFields.sort();

  const { changes, unchangedCount } = diffRedactedConfig(liveConfig ?? {}, merged);
  const renderedText = `${JSON.stringify(merged, null, 2)}\n`;
  const renderedSha256 = createHash('sha256').update(renderedText, 'utf8').digest('hex');

  return {
    rendered: merged,
    renderedText,
    renderedSha256,
    changes,
    unchangedCount,
    hasChanges: changes.length > 0,
    preservedSecretFields,
  };
}

function validTemplateRecord(record) {
  if (!isPlainObject(record)) return false;
  if (typeof record.id !== 'string' || !uuidPattern.test(record.id)) return false;
  if (typeof record.name !== 'string' || !templateNamePattern.test(record.name)) return false;
  if (!supportedConfigFiles.includes(record.targetFile)) return false;
  if (typeof record.factorioVersion !== 'string' || !versionPattern.test(record.factorioVersion)) return false;
  if (record.imageId !== null && (typeof record.imageId !== 'string' || !imageIdPattern.test(record.imageId))) return false;
  if (typeof record.createdAt !== 'string' || !Number.isFinite(Date.parse(record.createdAt))) return false;
  if (typeof record.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.contentSha256)) return false;
  if (!Array.isArray(record.secretPlaceholders) || !record.secretPlaceholders.every((p) => typeof p === 'string')) return false;
  if (!isPlainObject(record.content)) return false;
  if (findSecretPaths(record.content).length > 0) return false;
  return true;
}

function validStoreState(state) {
  if (!isPlainObject(state) || state.version !== stateVersion) return false;
  if (Object.keys(state).some((key) => !['version', 'templates', 'overrides'].includes(key))) return false;
  if (!Array.isArray(state.templates) || !isPlainObject(state.overrides)) return false;
  const ids = new Set();
  for (const template of state.templates) {
    if (!validTemplateRecord(template) || ids.has(template.id)) return false;
    ids.add(template.id);
  }
  for (const [serverId, perFile] of Object.entries(state.overrides)) {
    if (!/^[a-f0-9]{64}$/.test(serverId) || !isPlainObject(perFile)) return false;
    for (const [targetFile, entry] of Object.entries(perFile)) {
      if (!supportedConfigFiles.includes(targetFile) || !isPlainObject(entry)) return false;
      if (entry.templateId !== null && (typeof entry.templateId !== 'string' || !uuidPattern.test(entry.templateId))) return false;
      if (!isPlainObject(entry.overrides) || findSecretPaths(entry.overrides).length > 0) return false;
      if (typeof entry.updatedAt !== 'string' || !Number.isFinite(Date.parse(entry.updatedAt))) return false;
    }
  }
  return true;
}

export class ConfigTemplateStore {
  #filePath;
  #queue = Promise.resolve();

  constructor(filePath) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new TypeError('Config templates state file path is required');
    }
    this.#filePath = filePath;
  }

  async listTemplates() {
    return this.#serialize(async () => {
      const state = await this.#read();
      return state.templates.map((template) => ({
        id: template.id,
        name: template.name,
        targetFile: template.targetFile,
        factorioVersion: template.factorioVersion,
        imageId: template.imageId,
        createdAt: template.createdAt,
        contentSha256: template.contentSha256,
        secretPlaceholders: [...template.secretPlaceholders],
        content: redactSecrets(template.content),
      }));
    });
  }

  async getTemplate(templateId) {
    if (typeof templateId !== 'string' || !uuidPattern.test(templateId)) {
      throw new ConfigTemplateError('Invalid template identifier.', 400);
    }
    return this.#serialize(async () => {
      const state = await this.#read();
      const found = state.templates.find((item) => item.id === templateId);
      if (!found) throw new ConfigTemplateError('Configuration template not found.', 404);
      return found;
    });
  }

  async importTemplate({ name, targetFile, factorioVersion, imageId = null, content } = {}) {
    if (typeof name !== 'string' || !templateNamePattern.test(name.trim())) {
      throw new ConfigTemplateError('Template name must be 1–80 printable ASCII characters.', 400);
    }
    const cleanName = name.trim();
    if (!supportedConfigFiles.includes(targetFile)) {
      throw new ConfigTemplateError(
        `Unsupported target config file. Supported files: ${supportedConfigFiles.join(', ')}.`,
        400,
      );
    }
    if (typeof factorioVersion !== 'string' || !versionPattern.test(factorioVersion.trim())) {
      throw new ConfigTemplateError('factorioVersion must be a valid Factorio version string (e.g. 2.1.24).', 400);
    }
    const cleanVersion = factorioVersion.trim();
    let cleanImageId = null;
    if (imageId !== null && imageId !== undefined && imageId !== '') {
      if (typeof imageId !== 'string' || !imageIdPattern.test(imageId.trim())) {
        throw new ConfigTemplateError('imageId must be a valid sha256 Docker image ID when provided.', 400);
      }
      cleanImageId = imageId.trim();
    }
    const validated = validateTemplateCompleteness(targetFile, content);
    const placeholders = [];
    const stripped = stripSecretsFromTemplate(validated, '', placeholders);
    placeholders.sort();
    const contentSha256 = createHash('sha256').update(JSON.stringify(stripped), 'utf8').digest('hex');

    return this.#serialize(async () => {
      const state = await this.#read();
      if (state.templates.length >= configTemplateLimits.maxTemplates) {
        throw new ConfigTemplateError(`Maximum of ${configTemplateLimits.maxTemplates} templates reached.`, 409);
      }
      const record = {
        id: randomUUID(),
        name: cleanName,
        targetFile,
        factorioVersion: cleanVersion,
        imageId: cleanImageId,
        createdAt: new Date().toISOString(),
        contentSha256,
        secretPlaceholders: placeholders,
        content: stripped,
      };
      state.templates.push(record);
      await this.#write(state);
      return {
        ...record,
        content: redactSecrets(record.content),
      };
    });
  }

  async deleteTemplate(templateId) {
    if (typeof templateId !== 'string' || !uuidPattern.test(templateId)) {
      throw new ConfigTemplateError('Invalid template identifier.', 400);
    }
    return this.#serialize(async () => {
      const state = await this.#read();
      const index = state.templates.findIndex((item) => item.id === templateId);
      if (index < 0) throw new ConfigTemplateError('Configuration template not found.', 404);
      const [removed] = state.templates.splice(index, 1);
      for (const perFile of Object.values(state.overrides)) {
        for (const [file, entry] of Object.entries(perFile)) {
          if (entry.templateId === templateId) delete perFile[file];
        }
      }
      await this.#write(state);
      return { deleted: removed.id };
    });
  }

  async getServerOverrides(serverId) {
    if (!/^[a-f0-9]{64}$/.test(serverId ?? '')) {
      throw new ConfigTemplateError('Invalid server identifier.', 400);
    }
    return this.#serialize(async () => {
      const state = await this.#read();
      return state.overrides[serverId] ?? {};
    });
  }

  async setServerOverrides(serverId, { targetFile, templateId = null, overrides } = {}) {
    if (!/^[a-f0-9]{64}$/.test(serverId ?? '')) {
      throw new ConfigTemplateError('Invalid server identifier.', 400);
    }
    if (!supportedConfigFiles.includes(targetFile)) {
      throw new ConfigTemplateError(
        `Unsupported target config file. Supported files: ${supportedConfigFiles.join(', ')}.`,
        400,
      );
    }
    const cleanTemplateId = templateId === undefined ? null : templateId;
    if (cleanTemplateId !== null && (typeof cleanTemplateId !== 'string' || !uuidPattern.test(cleanTemplateId))) {
      throw new ConfigTemplateError('A valid templateId (or null for official defaults) is required.', 400);
    }
    const validOverrides = validateOverrides(overrides);

    return this.#serialize(async () => {
      const state = await this.#read();
      if (cleanTemplateId !== null) {
        const template = state.templates.find((item) => item.id === cleanTemplateId);
        if (!template) throw new ConfigTemplateError('Configuration template not found.', 404);
        if (template.targetFile !== targetFile) {
          throw new ConfigTemplateError(
            `Template "${template.name}" is for ${template.targetFile}, not ${targetFile}.`,
            400,
          );
        }
      }
      const entry = {
        templateId: cleanTemplateId,
        overrides: validOverrides,
        updatedAt: new Date().toISOString(),
      };
      state.overrides[serverId] = {
        ...(state.overrides[serverId] ?? {}),
        [targetFile]: entry,
      };
      await this.#write(state);
      return entry;
    });
  }

  async deleteServerOverrides(serverId, targetFile) {
    if (!/^[a-f0-9]{64}$/.test(serverId ?? '')) {
      throw new ConfigTemplateError('Invalid server identifier.', 400);
    }
    if (!supportedConfigFiles.includes(targetFile)) {
      throw new ConfigTemplateError(
        `Unsupported target config file. Supported files: ${supportedConfigFiles.join(', ')}.`,
        400,
      );
    }
    return this.#serialize(async () => {
      const state = await this.#read();
      const existing = state.overrides[serverId];
      if (!existing || !Object.hasOwn(existing, targetFile)) {
        return { deleted: false, targetFile, overrides: existing ?? {} };
      }
      delete existing[targetFile];
      if (Object.keys(existing).length === 0) {
        delete state.overrides[serverId];
      }
      await this.#write(state);
      return { deleted: true, targetFile, overrides: state.overrides[serverId] ?? {} };
    });
  }

  async migrateServerId(oldId, newId) {
    if (!/^[a-f0-9]{64}$/.test(oldId ?? '') || !/^[a-f0-9]{64}$/.test(newId ?? '')) {
      throw new ConfigTemplateError('Invalid server identifier for overrides migration.', 400);
    }
    if (oldId === newId) return { migrated: false };
    return this.#serialize(async () => {
      const state = await this.#read();
      const existing = state.overrides[oldId];
      if (!existing) return { migrated: false };
      state.overrides[newId] = existing;
      delete state.overrides[oldId];
      await this.#write(state);
      return { migrated: true };
    });
  }

  async #read() {
    let text;
    try {
      text = await readFile(this.#filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { version: stateVersion, templates: [], overrides: {} };
      }
      throw new ConfigTemplateError('Configuration templates state could not be read.', 503, { cause: error });
    }
    let state;
    try {
      state = JSON.parse(text);
    } catch (error) {
      throw new ConfigTemplateError('Configuration templates state is not valid JSON.', 503, { cause: error });
    }
    if (!validStoreState(state)) {
      throw new ConfigTemplateError('Configuration templates state has an unsupported or invalid format.', 503);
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
      try { await handle?.close(); } catch { /* Already failed. */ }
      try { await unlink(temporaryPath); } catch { /* Temporary file may not exist. */ }
      throw new ConfigTemplateError('Configuration templates state could not be saved.', 503, { cause: error });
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
