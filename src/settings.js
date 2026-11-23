function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateJson(value) {
  if (Array.isArray(value)) {
    value.forEach(validateJson);
  } else if (isObject(value)) {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new TypeError('Settings must contain only JSON values');
    }
    for (const [key, child] of Object.entries(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) {
        throw new TypeError(`Unsupported settings key: ${key}`);
      }
      validateJson(child);
    }
  } else if (value !== null && typeof value !== 'string' && typeof value !== 'boolean'
    && (typeof value !== 'number' || !Number.isFinite(value))) {
    throw new TypeError('Settings must contain only JSON values');
  }
}

function merge(base, overrides) {
  const result = {};
  for (const [key, value] of Object.entries(base)) {
    result[key] = clone(value);
  }
  for (const [key, value] of Object.entries(overrides)) {
    result[key] = isObject(value) && isObject(result[key])
      ? merge(result[key], value)
      : clone(value);
  }
  return result;
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (isObject(value)) return merge(value, {});
  return value;
}

export function mergeSettings(template, overrides) {
  if (!isObject(template) || !isObject(overrides)) {
    throw new TypeError('Template and overrides must be JSON objects');
  }
  validateJson(template);
  validateJson(overrides);
  return merge(template, overrides);
}
