const SECRET_KEYS = new Set([
  'game_password',
  'token',
  'username',
  'password',
  'rcon_password',
  'rconpw',
  'rcon',
]);
const SECRET_RE = /(?:password|passwd|secret|token|api[_-]?key|credential|private[_-]?key)/i;

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) return false;
  }
  return true;
}

export function deepMerge(base, overrides) {
  if (!isPlainObject(base)) return overrides;
  if (!isPlainObject(overrides)) return overrides === undefined ? { ...base } : overrides;
  const result = {};
  for (const [key, value] of Object.entries(base)) {
    result[key] = isPlainObject(value) ? deepMerge(value, undefined) : (Array.isArray(value) ? [...value] : value);
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = deepMerge(result[key], value);
    } else if (isPlainObject(value)) {
      result[key] = deepMerge(value, {});
    } else if (Array.isArray(value)) {
      result[key] = value.map((item) => (isPlainObject(item) ? deepMerge(item, {}) : item));
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Compute minimal sparse overrides object containing only keys whose values differ
 * from `baseline` (returning `{}` when everything matches).
 */
export function computeSparseOverrides(baseline, edited) {
  if (!isPlainObject(edited)) return {};
  const baseObj = isPlainObject(baseline) ? baseline : {};
  const diff = {};
  for (const [key, value] of Object.entries(edited)) {
    if (key.startsWith('_comment') || isSecretField(key)) continue;
    const baseValue = Object.hasOwn(baseObj, key) ? baseObj[key] : undefined;
    if (isPlainObject(value) && isPlainObject(baseValue)) {
      const nested = computeSparseOverrides(baseValue, value);
      if (Object.keys(nested).length > 0) {
        diff[key] = nested;
      }
    } else if (!deepEqual(value, baseValue)) {
      diff[key] = value;
    }
  }
  return diff;
}

export function countModifiedLeaves(overrides) {
  if (!isPlainObject(overrides)) return 0;
  let count = 0;
  for (const value of Object.values(overrides)) {
    if (isPlainObject(value)) {
      const keys = Object.keys(value);
      count += keys.length > 0 ? countModifiedLeaves(value) : 1;
    } else {
      count += 1;
    }
  }
  return count;
}

export function getValueAtPath(obj, path) {
  let cursor = obj;
  for (const segment of path) {
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, segment)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

export function setValueAtPath(obj, path, value) {
  if (!path.length) return value;
  const [head, ...rest] = path;
  const base = isPlainObject(obj) ? { ...obj } : {};
  if (rest.length === 0) {
    base[head] = value;
  } else {
    base[head] = setValueAtPath(base[head], rest, value);
  }
  return base;
}

export function deletePathAndPrune(obj, path) {
  if (!isPlainObject(obj) || path.length === 0) return obj;
  const [head, ...rest] = path;
  if (!Object.hasOwn(obj, head)) return obj;
  const next = { ...obj };
  if (rest.length === 0) {
    delete next[head];
    return next;
  }
  const child = deletePathAndPrune(next[head], rest);
  if (!isPlainObject(child) || Object.keys(child).length === 0) {
    delete next[head];
  } else {
    next[head] = child;
  }
  return next;
}

function isSecretField(key) {
  return typeof key === 'string' && (SECRET_KEYS.has(key.toLowerCase()) || SECRET_RE.test(key));
}

function sanitizeImportedObject(node) {
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeImportedObject(item));
  }
  if (!isPlainObject(node)) return node;
  const clean = {};
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith('_comment') || isSecretField(key)) continue;
    clean[key] = sanitizeImportedObject(value);
  }
  return clean;
}

/**
 * Parse pasted or uploaded JSON config, supporting both standalone Factorio configs and
 * wrapped save/exchange exports (`{ map_gen_settings, map_settings }`), while stripping
 * comment and secret fields.
 */
export function detectAndExtractConfigImport(rawText, targetFile) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error('Paste JSON or choose a .json file first.');
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid JSON: ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Imported configuration must be a JSON object.');
  }

  const hasCombinedMapGen = isPlainObject(parsed.map_gen_settings);
  const hasCombinedMapSettings = isPlainObject(parsed.map_settings);

  if (hasCombinedMapGen || hasCombinedMapSettings) {
    const mapGenSettings = hasCombinedMapGen ? sanitizeImportedObject(parsed.map_gen_settings) : null;
    const mapSettings = hasCombinedMapSettings ? sanitizeImportedObject(parsed.map_settings) : null;
    if (targetFile === 'map-gen-settings.json') {
      if (!mapGenSettings) throw new Error('Wrapper JSON does not contain a "map_gen_settings" section.');
      return {
        combined: true,
        extracted: mapGenSettings,
        mapGenSettings,
        mapSettings,
        summary: 'Extracted "map_gen_settings" from combined Factorio export.',
      };
    }
    if (targetFile === 'map-settings.json') {
      if (!mapSettings) throw new Error('Wrapper JSON does not contain a "map_settings" section.');
      return {
        combined: true,
        extracted: mapSettings,
        mapGenSettings,
        mapSettings,
        summary: 'Extracted "map_settings" from combined Factorio export.',
      };
    }
    if (targetFile === 'both') {
      return {
        combined: true,
        extracted: null,
        mapGenSettings,
        mapSettings,
        summary: `Extracted ${[mapGenSettings ? 'map_gen_settings' : '', mapSettings ? 'map_settings' : ''].filter(Boolean).join(' & ')} from combined Factorio export.`,
      };
    }
    throw new Error(`Combined map export cannot be imported into ${targetFile}.`);
  }

  const cleaned = sanitizeImportedObject(parsed);
  return {
    combined: false,
    extracted: cleaned,
    mapGenSettings: targetFile === 'map-gen-settings.json' ? cleaned : null,
    mapSettings: targetFile === 'map-settings.json' ? cleaned : null,
    summary: `Imported standalone ${targetFile} JSON.`,
  };
}

export function humanizeKey(key) {
  return String(key || '')
    .replace(/[_-]+/g, ' ')
    .replace(/^\w/, (c) => c.toUpperCase());
}
