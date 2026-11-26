let currentCsrfToken = null;
let unauthorizedHandler = null;

export function setCsrfToken(token) {
  currentCsrfToken = token || null;
}

export function getCsrfToken() {
  return currentCsrfToken;
}

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = typeof fn === 'function' ? fn : null;
}

export class ApiError extends Error {
  constructor(message, status = 500, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

export async function apiFetch(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}) };
  if (currentCsrfToken && ['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
    headers['X-CSRF-Token'] = currentCsrfToken;
  }
  const response = await fetch(url, {
    ...options,
    headers,
    credentials: 'same-origin',
  });
  if (response.status === 401 && url !== '/api/auth/login' && url !== '/api/auth/status') {
    currentCsrfToken = null;
    if (unauthorizedHandler) {
      unauthorizedHandler();
    }
  }
  return response;
}

export async function apiJson(url, options = {}) {
  const response = await apiFetch(url, {
    cache: options.cache ?? 'no-store',
    ...options,
  });
  let data = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!response.ok) {
    throw new ApiError(data?.error || `HTTP ${response.status}`, response.status, data);
  }
  return data;
}

export async function apiPostJson(url, body, options = {}) {
  return apiJson(url, {
    ...options,
    method: options.method || 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    body: JSON.stringify(body),
  });
}

export async function uploadSaveZip(serverId, file) {
  return apiJson(`/api/servers/${serverId}/uploads`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Save-Name': file.name,
    },
    body: file,
  });
}
