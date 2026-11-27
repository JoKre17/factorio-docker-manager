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

export async function uploadModZip(file) {
  return apiJson('/api/mods', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Mod-Filename': file.name,
    },
    body: file,
  });
}

export function liveSaveDownloadUrl(serverId, name) {
  return `/api/servers/${serverId}/saves/${encodeURIComponent(name)}/download`;
}

export function backupSaveDownloadUrl(serverId, backupId, name) {
  return `/api/servers/${serverId}/backups/${encodeURIComponent(backupId)}/saves/${encodeURIComponent(name)}/download`;
}

export async function stageExistingSave(serverId, name) {
  return apiPostJson(`/api/servers/${serverId}/saves/${encodeURIComponent(name)}/stage`, {});
}

export async function fetchRconStatus(serverId, options = {}) {
  return apiJson(`/api/servers/${serverId}/rcon/status`, options);
}

export async function rconSaveNow(serverId) {
  return apiPostJson(`/api/servers/${serverId}/rcon/save`, {});
}

export async function rconAnnounce(serverId, message) {
  return apiPostJson(`/api/servers/${serverId}/rcon/announce`, { message });
}

export async function waitForServerOperation(
  serverId,
  operationId,
  { timeoutMs = 180000, intervalMs = 600 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const data = await apiJson(`/api/servers/${serverId}/operation`);
    const op = data?.operation;
    if (op && op.id === operationId && op.status !== 'running') {
      if (op.status !== 'succeeded') {
        throw new Error(op.message || `Operation ${op.action} ended with status ${op.status}.`);
      }
      return op;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for the operation to complete.');
}
