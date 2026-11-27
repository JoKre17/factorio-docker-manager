export const ACTION_LABELS = Object.freeze({
  start: 'Start',
  stop: 'Stop gracefully',
  restart: 'Restart',
  backup: 'Create offline backup',
  restore: 'Restore backup',
  rollback: 'Roll back restore',
  select: 'Activate uploaded save',
  generate: 'Generate world',
  'apply-config': 'Apply configuration',
  'update-player-lists': 'Update player lists',
  'update-credentials': 'Update server credentials',
  'prune-backups': 'Prune expired backups',
  'apply-mods': 'Apply mod changes',
  upgrade: 'Upgrade Factorio',
  acknowledge: 'Acknowledge result',
});

export const WORLDGEN_PRESETS = Object.freeze([
  { value: '', label: 'Default (none specified)' },
  { value: 'default', label: 'default' },
  { value: 'rich-resources', label: 'rich-resources' },
  { value: 'marathon', label: 'marathon' },
  { value: 'death-world', label: 'death-world' },
  { value: 'death-world-marathon', label: 'death-world-marathon' },
  { value: 'rail-world', label: 'rail-world' },
  { value: 'ribbon-world', label: 'ribbon-world' },
]);

export const BUNDLED_DLC_MODS = new Set(['base', 'elevated-rails', 'quality', 'space-age']);

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = -1;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

export function formatLocalTime(iso) {
  if (!iso) return 'unknown';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? String(iso) : date.toLocaleString();
}

export function parsePlayerListLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function needsAcknowledgement(operation) {
  if (!operation) return false;
  if (operation.needsAcknowledgement !== undefined) {
    return Boolean(operation.needsAcknowledgement);
  }
  return !operation.acknowledged
    && (['interrupted', 'uncertain'].includes(operation.status) || Boolean(operation.requiresAcknowledgement));
}

export function rollbackRestoreIdsFor(server) {
  const op = server?.operation;
  if (!op?.rollbackRestoreIds?.length) return [];
  if (server.state !== 'exited' || server.ownership?.status !== 'verified' || (server.drift?.length ?? 0) > 0) {
    return [];
  }
  return op.rollbackRestoreIds;
}

export function canOfferBackup(server) {
  return Boolean(server?.lifecycle?.backup?.available);
}

export function isServerStopped(server) {
  return server?.state === 'exited' || server?.state === 'created';
}

export function exampleOverridesFor(targetFile) {
  if (targetFile === 'map-gen-settings.json') {
    return { peaceful_mode: false, starting_area: 1.5 };
  }
  if (targetFile === 'map-settings.json') {
    return { pollution: { enabled: true } };
  }
  return {
    name: 'My Factorio Server',
    description: 'Co-op factory',
    max_players: 16,
    visibility: { public: true, lan: true },
    require_user_verification: true,
  };
}

export function extractServerSettingsForm(overrides = {}, liveSettings = null) {
  const ov = overrides && typeof overrides === 'object' && !Array.isArray(overrides) ? overrides : {};
  const live = liveSettings && typeof liveSettings === 'object' && !Array.isArray(liveSettings) ? liveSettings : {};
  const visOv = ov.visibility && typeof ov.visibility === 'object' && !Array.isArray(ov.visibility) ? ov.visibility : {};
  const visLive = live.visibility && typeof live.visibility === 'object' && !Array.isArray(live.visibility) ? live.visibility : {};

  const pick = (key, fallback) => (Object.prototype.hasOwnProperty.call(ov, key)
    ? ov[key]
    : (Object.prototype.hasOwnProperty.call(live, key) ? live[key] : fallback));

  const pickVis = (key, fallback) => (Object.prototype.hasOwnProperty.call(visOv, key)
    ? Boolean(visOv[key])
    : (Object.prototype.hasOwnProperty.call(visLive, key) ? Boolean(visLive[key]) : fallback));

  return {
    name: String(pick('name', '') ?? ''),
    description: String(pick('description', '') ?? ''),
    max_players: pick('max_players', 0),
    publicVisible: pickVis('public', true),
    lanVisible: pickVis('lan', true),
    auto_pause: Boolean(pick('auto_pause', true)),
    require_user_verification: Boolean(pick('require_user_verification', true)),
    autosave_interval: pick('autosave_interval', 10),
    autosave_slots: pick('autosave_slots', 5),
  };
}

export function applyServerSettingsFieldToOverrides(currentOverrides, field, value) {
  const base = currentOverrides && typeof currentOverrides === 'object' && !Array.isArray(currentOverrides)
    ? structuredClone(currentOverrides)
    : {};

  if (field === 'publicVisible' || field === 'lanVisible') {
    const visKey = field === 'publicVisible' ? 'public' : 'lan';
    const existingVis = base.visibility && typeof base.visibility === 'object' && !Array.isArray(base.visibility)
      ? { ...base.visibility }
      : {};
    existingVis[visKey] = Boolean(value);
    base.visibility = existingVis;
    return base;
  }

  base[field] = value;
  return base;
}
