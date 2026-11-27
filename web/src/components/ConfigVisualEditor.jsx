import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Filter,
  Plus,
  RotateCcw,
  Search,
  Sliders,
  Upload,
  X,
} from 'lucide-react';
import {
  computeSparseOverrides,
  countModifiedLeaves,
  deepEqual,
  deepMerge,
  deletePathAndPrune,
  detectAndExtractConfigImport,
  getValueAtPath,
  humanizeKey,
  isPlainObject,
  setValueAtPath,
} from '../utils/configDiff.js';

const SERVER_SETTINGS_GROUPS = [
  {
    id: 'identity',
    title: 'Identity & Browser Visibility',
    keys: ['name', 'description', 'tags', 'visibility'],
  },
  {
    id: 'access',
    title: 'Access, Moderation & Network',
    keys: [
      'max_players',
      'require_user_verification',
      'allow_commands',
      'ignore_player_limit_for_returning_players',
      'max_upload_in_kilobytes_per_second',
      'max_upload_slots',
      'minimum_latency_in_ticks',
      'max_heartbeats_per_second',
      'minimum_segment_size',
      'minimum_segment_size_peer_count',
      'maximum_segment_size',
      'maximum_segment_size_peer_count',
    ],
  },
  {
    id: 'autosave',
    title: 'Autosave & Pause Behavior',
    keys: [
      'autosave_interval',
      'autosave_slots',
      'afk_autokick_interval',
      'auto_pause',
      'auto_pause_when_players_connect',
      'only_admins_can_pause_the_game',
      'autosave_only_on_server',
      'non_blocking_saving',
    ],
  },
];

const MAP_GEN_SCALAR_KEYS = [
  'seed',
  'width',
  'height',
  'terrain_segmentation',
  'water',
  'starting_area',
  'peaceful_mode',
  'no_enemies_mode',
  'default_enable_all_autoplace_controls',
];

const SECRET_FIELD_RE = /(?:password|passwd|secret|token|api[_-]?key|credential|private[_-]?key)/i;
const EXACT_SECRET_FIELDS = new Set(['game_password', 'username', 'token', 'password', 'rconpw', 'rcon_password']);

function isSecretKey(key) {
  return EXACT_SECRET_FIELDS.has(String(key).toLowerCase()) || SECRET_FIELD_RE.test(String(key));
}

function formatDefaultHint(val) {
  if (val === undefined) return 'unset';
  if (val === null) return 'null (random/auto)';
  if (Array.isArray(val)) return JSON.stringify(val);
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  return String(val);
}

function collectLeafPaths(obj, prefix = []) {
  if (!isPlainObject(obj)) return [];
  const out = [];
  for (const [key, val] of Object.entries(obj)) {
    const nextPath = [...prefix, key];
    if (isPlainObject(val) && Object.keys(val).length > 0) {
      out.push(...collectLeafPaths(val, nextPath));
    } else {
      out.push(nextPath.join('.'));
    }
  }
  return out;
}

export function ConfigVisualEditor({
  targetFile,
  baseline = {},
  comments = {},
  overrides = {},
  onChangeOverrides,
  spaceAgeControls = [],
  allowCombinedImport = false,
  onCombinedImport = null,
  wideMode = false,
  readOnly = false,
}) {
  const [search, setSearch] = useState('');
  const [modifiedOnly, setModifiedOnly] = useState(false);
  const [viewMode, setViewMode] = useState('visual');
  const [rawText, setRawText] = useState(() => JSON.stringify(overrides || {}, null, 2));
  const [rawError, setRawError] = useState('');
  const [collapsed, setCollapsed] = useState(() => ({
    path_finder: true,
    unit_group: true,
    steering: true,
    property_expression_names: true,
    autoplace_settings: true,
  }));

  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [importError, setImportError] = useState('');
  const [selectedSpaceAgeKey, setSelectedSpaceAgeKey] = useState('');
  const [customControlKey, setCustomControlKey] = useState('');

  const effective = useMemo(
    () => deepMerge(baseline || {}, overrides || {}),
    [baseline, overrides],
  );
  const modifiedCount = useMemo(() => countModifiedLeaves(overrides || {}), [overrides]);
  const modifiedLeafPaths = useMemo(() => collectLeafPaths(overrides || {}), [overrides]);

  useEffect(() => {
    if (viewMode !== 'raw') {
      setRawText(JSON.stringify(overrides || {}, null, 2));
      setRawError('');
    }
  }, [overrides, viewMode]);

  function commitField(path, nextValue) {
    if (readOnly) return;
    const baseVal = getValueAtPath(baseline || {}, path);
    if (deepEqual(nextValue, baseVal)) {
      onChangeOverrides(deletePathAndPrune(overrides || {}, path));
    } else {
      onChangeOverrides(setValueAtPath(overrides || {}, path, nextValue));
    }
  }

  function resetField(path) {
    if (readOnly) return;
    onChangeOverrides(deletePathAndPrune(overrides || {}, path));
  }

  function isFieldModified(path) {
    return getValueAtPath(overrides || {}, path) !== undefined;
  }

  function countModifiedUnder(path) {
    const node = getValueAtPath(overrides || {}, path);
    if (node === undefined) return 0;
    return isPlainObject(node) ? countModifiedLeaves(node) : 1;
  }

  function toggleViewMode(nextMode) {
    if (nextMode === 'raw') {
      setRawText(JSON.stringify(overrides || {}, null, 2));
      setRawError('');
      setViewMode('raw');
      return;
    }
    if (rawError) return;
    setViewMode('visual');
  }

  function handleRawTextChange(nextText) {
    setRawText(nextText);
    try {
      const parsed = JSON.parse(nextText.trim() || '{}');
      if (!isPlainObject(parsed)) {
        setRawError('Overrides must be a plain JSON object.');
        return;
      }
      setRawError('');
      const sparse = computeSparseOverrides(baseline || {}, deepMerge(baseline || {}, parsed));
      onChangeOverrides(sparse);
    } catch (err) {
      setRawError(err.message);
    }
  }

  function handleImportFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setImportText(typeof reader.result === 'string' ? reader.result : '');
      setImportError('');
    };
    reader.readAsText(file);
  }

  function handleApplyImport() {
    setImportError('');
    try {
      if (allowCombinedImport && onCombinedImport) {
        const res = detectAndExtractConfigImport(importText, 'both');
        if (res.combined && (res.mapGenSettings || res.mapSettings)) {
          onCombinedImport(res);
          setImportOpen(false);
          setImportText('');
          return;
        }
      }
      const res = detectAndExtractConfigImport(importText, targetFile);
      const sparse = computeSparseOverrides(baseline || {}, res.extracted || {});
      onChangeOverrides(sparse);
      setImportOpen(false);
      setImportText('');
    } catch (err) {
      setImportError(err.message);
    }
  }

  const normalizedQuery = search.trim().toLowerCase();

  function matchesFilter(path, commentText = '') {
    if (modifiedOnly && !isFieldModified(path) && countModifiedUnder(path) === 0) {
      return false;
    }
    if (!normalizedQuery) return true;
    const dotPath = path.join('.').toLowerCase();
    const label = humanizeKey(path[path.length - 1] || '').toLowerCase();
    return (
      dotPath.includes(normalizedQuery)
      || label.includes(normalizedQuery)
      || String(commentText || '').toLowerCase().includes(normalizedQuery)
    );
  }

  function renderFieldRow(path, labelOverride = null) {
    const key = path[path.length - 1];
    if (isSecretKey(key)) return null;
    const dotPath = path.join('.');
    const commentText = comments[dotPath] || comments[key] || '';
    const value = getValueAtPath(effective, path);
    const baseVal = getValueAtPath(baseline || {}, path);
    const modified = isFieldModified(path);

    if (!matchesFilter(path, commentText)) return null;

    const label = labelOverride || humanizeKey(key);

    if (typeof value === 'boolean') {
      return (
        <div
          key={dotPath}
          className={`flex flex-wrap items-start justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-xs ${
            modified ? 'border-amber-500/40 bg-amber-500/10' : 'border-[#2a3441] bg-[#0f1419]/70'
          }`}
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-slate-100">{label}</span>
              <code className="font-mono text-[10px] text-slate-500">{dotPath}</code>
              {modified && (
                <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                  Modified
                </span>
              )}
            </div>
            {commentText && <p className="mt-0.5 text-[11px] text-slate-400">{commentText}</p>}
            <p className="mt-0.5 text-[10px] text-slate-500">Default: {formatDefaultHint(baseVal)}</p>
          </div>
          <div className="flex items-center gap-2">
            <label className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={value}
                disabled={readOnly}
                onChange={(e) => commitField(path, e.target.checked)}
                className="h-4 w-4 accent-amber-500"
              />
              <span className="font-mono text-slate-200">{value ? 'true' : 'false'}</span>
            </label>
            {modified && !readOnly && (
              <button
                type="button"
                title="Reset to default"
                onClick={() => resetField(path)}
                className="rounded p-1 text-amber-300 hover:bg-amber-500/20"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      );
    }

    if (key === 'allow_commands') {
      const currentStr = String(value ?? 'admins-only');
      return (
        <div
          key={dotPath}
          className={`space-y-1.5 rounded-lg border px-3.5 py-2.5 text-xs ${
            modified ? 'border-amber-500/40 bg-amber-500/10' : 'border-[#2a3441] bg-[#0f1419]/70'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-slate-100">{label}</span>
              <code className="font-mono text-[10px] text-slate-500">{dotPath}</code>
              {modified && (
                <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                  Modified
                </span>
              )}
            </div>
            {modified && !readOnly && (
              <button
                type="button"
                title="Reset to default"
                onClick={() => resetField(path)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-amber-300 hover:bg-amber-500/20"
              >
                <RotateCcw className="h-3 w-3" />
                Reset
              </button>
            )}
          </div>
          {commentText && <p className="text-[11px] text-slate-400">{commentText}</p>}
          <select
            value={currentStr}
            disabled={readOnly}
            onChange={(e) => commitField(path, e.target.value)}
            className="input-field py-1.5 text-xs"
          >
            <option value="admins-only">admins-only (Admins only)</option>
            <option value="true">true (Everyone)</option>
            <option value="false">false (Disabled)</option>
          </select>
          <p className="text-[10px] text-slate-500">Default: {formatDefaultHint(baseVal)}</p>
        </div>
      );
    }

    if (typeof value === 'number' || (key === 'seed' && (value === null || typeof value === 'number'))) {
      const displayVal = value === null || value === undefined ? '' : String(value);
      return (
        <div
          key={dotPath}
          className={`space-y-1.5 rounded-lg border px-3.5 py-2.5 text-xs ${
            modified ? 'border-amber-500/40 bg-amber-500/10' : 'border-[#2a3441] bg-[#0f1419]/70'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-slate-100">{label}</span>
              <code className="font-mono text-[10px] text-slate-500">{dotPath}</code>
              {modified && (
                <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                  Modified
                </span>
              )}
            </div>
            {modified && !readOnly && (
              <button
                type="button"
                title="Reset to default"
                onClick={() => resetField(path)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-amber-300 hover:bg-amber-500/20"
              >
                <RotateCcw className="h-3 w-3" />
                Reset
              </button>
            )}
          </div>
          {commentText && <p className="text-[11px] text-slate-400">{commentText}</p>}
          <input
            type="number"
            step="any"
            disabled={readOnly}
            value={displayVal}
            placeholder={key === 'seed' ? 'Random (null)' : undefined}
            onChange={(e) => {
              const raw = e.target.value;
              if (raw === '' && key === 'seed') {
                commitField(path, null);
                return;
              }
              const parsed = Number(raw);
              if (raw !== '' && Number.isFinite(parsed)) {
                commitField(path, parsed);
              }
            }}
            className="input-field py-1.5 font-mono text-xs"
          />
          <p className="text-[10px] text-slate-500">Default: {formatDefaultHint(baseVal)}</p>
        </div>
      );
    }

    if (key === 'tags' && Array.isArray(value)) {
      return (
        <div
          key={dotPath}
          className={`space-y-1.5 rounded-lg border px-3.5 py-2.5 text-xs ${
            modified ? 'border-amber-500/40 bg-amber-500/10' : 'border-[#2a3441] bg-[#0f1419]/70'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-slate-100">{label}</span>
              <code className="font-mono text-[10px] text-slate-500">{dotPath}</code>
              {modified && (
                <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                  Modified
                </span>
              )}
            </div>
            {modified && !readOnly && (
              <button
                type="button"
                onClick={() => resetField(path)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-amber-300 hover:bg-amber-500/20"
              >
                <RotateCcw className="h-3 w-3" />
                Reset
              </button>
            )}
          </div>
          <p className="text-[11px] text-slate-400">Comma-separated tags shown in the server browser.</p>
          <input
            type="text"
            disabled={readOnly}
            value={value.join(', ')}
            onChange={(e) => {
              const items = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
              commitField(path, items);
            }}
            className="input-field py-1.5 text-xs"
          />
          <p className="text-[10px] text-slate-500">Default: {formatDefaultHint(baseVal)}</p>
        </div>
      );
    }

    if (typeof value === 'string' || value === null) {
      return (
        <div
          key={dotPath}
          className={`space-y-1.5 rounded-lg border px-3.5 py-2.5 text-xs ${
            modified ? 'border-amber-500/40 bg-amber-500/10' : 'border-[#2a3441] bg-[#0f1419]/70'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-slate-100">{label}</span>
              <code className="font-mono text-[10px] text-slate-500">{dotPath}</code>
              {modified && (
                <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                  Modified
                </span>
              )}
            </div>
            {modified && !readOnly && (
              <button
                type="button"
                onClick={() => resetField(path)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-amber-300 hover:bg-amber-500/20"
              >
                <RotateCcw className="h-3 w-3" />
                Reset
              </button>
            )}
          </div>
          {commentText && <p className="text-[11px] text-slate-400">{commentText}</p>}
          <input
            type="text"
            disabled={readOnly}
            value={value ?? ''}
            onChange={(e) => commitField(path, e.target.value)}
            className="input-field py-1.5 text-xs"
          />
          <p className="text-[10px] text-slate-500">Default: {formatDefaultHint(baseVal)}</p>
        </div>
      );
    }

    if (Array.isArray(value)) {
      return (
        <JsonLeafInput
          key={dotPath}
          dotPath={dotPath}
          label={label}
          commentText={commentText}
          value={value}
          baseVal={baseVal}
          modified={modified}
          readOnly={readOnly}
          onCommit={(parsed) => commitField(path, parsed)}
          onReset={() => resetField(path)}
        />
      );
    }

    return null;
  }

  function renderSectionCard(sectionKey, title, obj, pathPrefix = [], defaultExpanded = true) {
    if (!isPlainObject(obj)) return null;
    const keys = Object.keys(obj).filter((k) => !isSecretKey(k));
    const modCount = countModifiedUnder(pathPrefix);
    const forceOpen = Boolean(normalizedQuery) || modifiedOnly;
    const isCollapsed = !forceOpen && (collapsed[sectionKey] ?? !defaultExpanded);

    const renderedChildren = keys.map((k) => {
      const childPath = [...pathPrefix, k];
      const childVal = obj[k];
      if (isPlainObject(childVal)) {
        const subKeys = Object.keys(childVal).filter((sk) => !isSecretKey(sk));
        if (subKeys.length === 0) return null;
        return (
          <div key={childPath.join('.')} className="space-y-2 rounded-lg border border-[#2a3441]/80 bg-[#0b0f14] p-3 md:col-span-2">
            <div className="flex items-center justify-between text-xs font-semibold text-slate-200">
              <span>{humanizeKey(k)}</span>
              {comments[childPath.join('.')] && (
                <span className="text-[11px] font-normal text-slate-400">{comments[childPath.join('.')]}</span>
              )}
            </div>
            <div className="grid gap-2.5 md:grid-cols-2">
              {subKeys.map((sk) => renderFieldRow([...childPath, sk]))}
            </div>
          </div>
        );
      }
      return renderFieldRow(childPath);
    }).filter(Boolean);

    if (renderedChildren.length === 0) return null;

    return (
      <div key={sectionKey} className="rounded-xl border border-[#2a3441] bg-[#11161d] overflow-hidden">
        <button
          type="button"
          onClick={() => setCollapsed((prev) => ({ ...prev, [sectionKey]: !isCollapsed }))}
          className="flex w-full items-center justify-between gap-2 bg-[#161c24] px-4 py-3 text-left hover:bg-[#1b232e]"
        >
          <div className="flex items-center gap-2">
            {isCollapsed ? <ChevronRight className="h-4 w-4 text-slate-400" /> : <ChevronDown className="h-4 w-4 text-slate-400" />}
            <span className="text-sm font-semibold text-slate-100">{title}</span>
            {modCount > 0 && (
              <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
                {modCount} modified
              </span>
            )}
          </div>
          {comments[sectionKey] && (
            <span className="hidden truncate text-xs text-slate-400 sm:inline max-w-md">{comments[sectionKey]}</span>
          )}
        </button>
        {!isCollapsed && (
          <div className={`grid gap-3 p-4 ${wideMode ? 'md:grid-cols-2 xl:grid-cols-3' : 'md:grid-cols-2'}`}>
            {renderedChildren}
          </div>
        )}
      </div>
    );
  }

  function renderAutoplaceControlsSection() {
    const controls = isPlainObject(effective.autoplace_controls) ? effective.autoplace_controls : {};
    const spaceAgeByKey = new Map(spaceAgeControls.map((c) => [c.key, c]));
    const keys = Object.keys(controls).sort((a, b) => a.localeCompare(b));
    const availableSpaceAge = spaceAgeControls.filter((c) => !Object.hasOwn(controls, c.key));

    const visibleKeys = keys.filter((key) => {
      const path = ['autoplace_controls', key];
      const mod = isFieldModified(path) || countModifiedUnder(path) > 0;
      if (modifiedOnly && !mod) return false;
      if (!normalizedQuery) return true;
      const meta = spaceAgeByKey.get(key);
      return (
        key.toLowerCase().includes(normalizedQuery)
        || humanizeKey(key).toLowerCase().includes(normalizedQuery)
        || (meta?.planet || '').toLowerCase().includes(normalizedQuery)
      );
    });

    function addControl(rawKey) {
      const key = String(rawKey || '').trim();
      if (!key || readOnly) return;
      commitField(['autoplace_controls', key], { frequency: 1, size: 1, richness: 1 });
      setCustomControlKey('');
      setSelectedSpaceAgeKey('');
    }

    const modCount = countModifiedUnder(['autoplace_controls']);

    return (
      <div className="rounded-xl border border-[#2a3441] bg-[#11161d] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 bg-[#161c24] px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-slate-100">Resources &amp; Autoplace Controls</span>
            {modCount > 0 && (
              <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
                {modCount} modified
              </span>
            )}
          </div>
          {comments.autoplace_controls && (
            <span className="text-xs text-slate-400">{comments.autoplace_controls}</span>
          )}
        </div>

        <div className="space-y-3 p-4">
          {visibleKeys.length === 0 ? (
            <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] p-4 text-xs text-slate-400">
              {modifiedOnly ? 'No resource controls differ from baseline.' : 'No autoplace controls match your filter.'}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-[#2a3441]">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#0f1419] text-[11px] uppercase tracking-wider text-slate-400">
                  <tr>
                    <th className="px-3 py-2">Resource / Control</th>
                    <th className="px-3 py-2">Frequency</th>
                    <th className="px-3 py-2">Size</th>
                    <th className="px-3 py-2">Richness</th>
                    <th className="px-3 py-2 text-right">Reset</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#2a3441]">
                  {visibleKeys.map((key) => {
                    const ctrl = isPlainObject(controls[key]) ? controls[key] : {};
                    const path = ['autoplace_controls', key];
                    const rowMod = countModifiedUnder(path) > 0 || isFieldModified(path);
                    const saMeta = spaceAgeByKey.get(key);
                    return (
                      <tr key={key} className={rowMod ? 'bg-amber-500/5' : 'hover:bg-[#161c24]/60'}>
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-slate-100">{saMeta?.label || humanizeKey(key)}</span>
                            {saMeta?.planet && (
                              <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-300">
                                {saMeta.planet}
                              </span>
                            )}
                            {rowMod && (
                              <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-300">
                                Modified
                              </span>
                            )}
                          </div>
                          <div className="font-mono text-[10px] text-slate-500">{key}</div>
                        </td>
                        {['frequency', 'size', 'richness'].map((prop) => {
                          const propPath = ['autoplace_controls', key, prop];
                          const val = ctrl[prop] ?? 1;
                          const propMod = isFieldModified(propPath);
                          return (
                            <td key={prop} className="px-3 py-2">
                              <input
                                type="number"
                                min="0"
                                step="any"
                                disabled={readOnly}
                                value={val}
                                onChange={(e) => {
                                  const num = Number(e.target.value);
                                  if (e.target.value !== '' && Number.isFinite(num) && num >= 0) {
                                    commitField(propPath, num);
                                  }
                                }}
                                className={`input-field w-24 py-1 font-mono text-xs ${
                                  propMod ? 'border-amber-500/60' : ''
                                }`}
                              />
                            </td>
                          );
                        })}
                        <td className="px-3 py-2 text-right">
                          {rowMod && !readOnly && (
                            <button
                              type="button"
                              title="Reset control to baseline"
                              onClick={() => resetField(path)}
                              className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-amber-300 hover:bg-amber-500/20"
                            >
                              <RotateCcw className="h-3 w-3" />
                              Reset
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {!readOnly && (
            <div className="flex flex-wrap items-center gap-2 border-t border-[#2a3441] pt-3 text-xs">
              {availableSpaceAge.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <select
                    value={selectedSpaceAgeKey}
                    onChange={(e) => setSelectedSpaceAgeKey(e.target.value)}
                    className="input-field py-1.5 text-xs"
                  >
                    <option value="">Add Space Age control...</option>
                    {availableSpaceAge.map((c) => (
                      <option key={c.key} value={c.key}>
                        {c.planet}: {c.label} ({c.key})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={!selectedSpaceAgeKey}
                    onClick={() => addControl(selectedSpaceAgeKey)}
                    className="btn-secondary btn-sm"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add
                  </button>
                </div>
              )}
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={customControlKey}
                  onChange={(e) => setCustomControlKey(e.target.value)}
                  placeholder="Custom / modded resource key..."
                  className="input-field w-52 py-1.5 font-mono text-xs"
                />
                <button
                  type="button"
                  disabled={!customControlKey.trim()}
                  onClick={() => addControl(customControlKey)}
                  className="btn-secondary btn-sm"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Custom
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  function renderVisualBody() {
    if (targetFile === 'server-settings.json') {
      const groupedKeys = new Set(SERVER_SETTINGS_GROUPS.flatMap((g) => g.keys));
      const extraKeys = Object.keys(effective).filter((k) => !groupedKeys.has(k) && !isSecretKey(k));
      const groups = extraKeys.length > 0
        ? [...SERVER_SETTINGS_GROUPS, { id: 'other', title: 'Other Settings', keys: extraKeys }]
        : SERVER_SETTINGS_GROUPS;

      return (
        <div className="space-y-4">
          {groups.map((group) => {
            const subObj = {};
            for (const k of group.keys) {
              if (Object.hasOwn(effective, k)) subObj[k] = effective[k];
            }
            return renderSectionCard(group.id, group.title, subObj, [], true);
          })}
        </div>
      );
    }

    if (targetFile === 'map-gen-settings.json') {
      const scalarObj = {};
      for (const k of MAP_GEN_SCALAR_KEYS) {
        if (Object.hasOwn(effective, k)) scalarObj[k] = effective[k];
      }
      const handled = new Set([...MAP_GEN_SCALAR_KEYS, 'autoplace_controls']);
      const extraKeys = Object.keys(effective).filter((k) => !handled.has(k));

      return (
        <div className="space-y-4">
          {renderSectionCard('world-scalars', 'World & Enemies', scalarObj, [], true)}
          {renderAutoplaceControlsSection()}
          {extraKeys.map((key) => {
            const val = effective[key];
            if (isPlainObject(val)) {
              return renderSectionCard(key, humanizeKey(key), val, [key], key === 'cliff_settings');
            }
            return renderFieldRow([key]);
          })}
        </div>
      );
    }

    // map-settings.json (and fallback for arbitrary object sections)
    const sectionKeys = Object.keys(effective);
    const scalarTop = {};
    const objectTop = [];
    for (const key of sectionKeys) {
      if (isSecretKey(key)) continue;
      if (isPlainObject(effective[key])) {
        objectTop.push(key);
      } else {
        scalarTop[key] = effective[key];
      }
    }

    return (
      <div className="space-y-4">
        {objectTop.map((key) => renderSectionCard(key, humanizeKey(key), effective[key], [key], !['path_finder', 'unit_group', 'steering'].includes(key)))}
        {Object.keys(scalarTop).length > 0 && renderSectionCard('general-map', 'General Map Rules', scalarTop, [], true)}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#2a3441] bg-[#0f1419] p-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={`Search ${targetFile} settings...`}
              className="input-field w-56 py-1.5 pl-8 text-xs"
            />
          </div>
          <button
            type="button"
            onClick={() => setModifiedOnly((v) => !v)}
            className={modifiedOnly ? 'btn-primary btn-sm' : 'btn-secondary btn-sm'}
          >
            <Filter className="h-3.5 w-3.5" />
            Modified only ({modifiedCount})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!readOnly && (
            <button
              type="button"
              onClick={() => {
                setImportError('');
                setImportOpen(true);
              }}
              className="btn-secondary btn-sm"
            >
              <Upload className="h-3.5 w-3.5" />
              Import JSON / Save Export
            </button>
          )}
          <div className="inline-flex rounded-lg border border-[#2a3441] bg-[#161c24] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => toggleViewMode('visual')}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 ${
                viewMode === 'visual' ? 'bg-amber-500 text-slate-950 font-medium' : 'text-slate-300 hover:text-slate-100'
              }`}
            >
              <Sliders className="h-3.5 w-3.5" />
              Visual
            </button>
            <button
              type="button"
              onClick={() => toggleViewMode('raw')}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 ${
                viewMode === 'raw' ? 'bg-amber-500 text-slate-950 font-medium' : 'text-slate-300 hover:text-slate-100'
              }`}
            >
              <Code2 className="h-3.5 w-3.5" />
              Raw Overrides JSON
            </button>
          </div>
          {modifiedCount > 0 && !readOnly && (
            <button
              type="button"
              onClick={() => onChangeOverrides({})}
              className="btn-ghost btn-sm text-amber-300 hover:text-amber-200"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset all ({modifiedCount})
            </button>
          )}
        </div>
      </div>

      {/* Modified Summary Banner */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#2a3441] bg-[#0f1419]/60 px-3.5 py-2 text-xs text-slate-400">
        <span>
          {modifiedCount === 0 ? (
            'All settings match the selected baseline (0 overrides stored).'
          ) : (
            <>
              <strong className="text-amber-300">{modifiedCount} setting(s)</strong> differ from baseline and will be stored as overrides:{' '}
              <span className="font-mono text-slate-300">
                {modifiedLeafPaths.slice(0, 5).join(', ')}
                {modifiedLeafPaths.length > 5 ? ` (+${modifiedLeafPaths.length - 5} more)` : ''}
              </span>
            </>
          )}
        </span>
        {targetFile === 'server-settings.json' && (
          <span className="text-[11px] text-slate-500">Passwords &amp; tokens stay in the Credentials card below.</span>
        )}
      </div>

      {/* Main Editor Body */}
      {viewMode === 'raw' ? (
        <div className="space-y-2">
          <textarea
            rows={14}
            readOnly={readOnly}
            value={rawText}
            onChange={(e) => handleRawTextChange(e.target.value)}
            className="input-field font-mono text-xs"
            spellCheck={false}
          />
          {rawError ? (
            <div className="text-xs text-red-400">Invalid JSON: {rawError}</div>
          ) : (
            <div className="text-xs text-emerald-400">Valid sparse overrides JSON ({modifiedCount} modified setting(s)).</div>
          )}
        </div>
      ) : (
        renderVisualBody()
      )}

      {/* Import JSON / Save Export Modal */}
      {importOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-2xl rounded-2xl border border-[#2a3441] bg-[#161c24] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#2a3441] px-5 py-4">
              <h3 className="text-base font-semibold text-slate-100">
                Import JSON / Save Export — {targetFile}
              </h3>
              <button
                type="button"
                onClick={() => setImportOpen(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-[#1e2631] hover:text-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="space-y-3 p-5 text-xs text-slate-300">
              <p className="text-slate-400">
                Paste a standalone <code className="font-mono text-amber-300">{targetFile}</code> JSON object or a Factorio save/exchange wrapper (<code className="font-mono">{'{ "map_gen_settings": ..., "map_settings": ... }'}</code>), or choose a <code className="font-mono">.json</code> file. Only values differing from the baseline are kept as overrides; comments and secret keys are stripped automatically.
              </p>
              <input
                type="file"
                accept=".json,application/json"
                onChange={handleImportFile}
                className="block w-full text-xs text-slate-300 file:mr-3 file:rounded-lg file:border file:border-[#2a3441] file:bg-[#0f1419] file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-slate-200 hover:file:bg-[#1e2631]"
              />
              <textarea
                rows={12}
                value={importText}
                onChange={(e) => { setImportText(e.target.value); setImportError(''); }}
                placeholder='{ "map_gen_settings": { ... }, "map_settings": { ... } }'
                className="input-field font-mono text-xs"
                spellCheck={false}
              />
              {importError && (
                <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-2.5 text-red-300">
                  {importError}
                </div>
              )}
            </div>
            <div className="flex items-center justify-end gap-2.5 border-t border-[#2a3441] px-5 py-3.5">
              <button type="button" onClick={() => setImportOpen(false)} className="btn-secondary">
                Cancel
              </button>
              <button type="button" onClick={handleApplyImport} className="btn-primary">
                Import as Overrides
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function JsonLeafInput({ dotPath, label, commentText, value, baseVal, modified, readOnly, onCommit, onReset }) {
  const serialized = useMemo(() => JSON.stringify(value), [value]);
  const [text, setText] = useState(serialized);
  const [err, setErr] = useState('');

  useEffect(() => {
    setText(serialized);
    setErr('');
  }, [serialized]);

  return (
    <div
      className={`space-y-1.5 rounded-lg border px-3.5 py-2.5 text-xs ${
        modified ? 'border-amber-500/40 bg-amber-500/10' : 'border-[#2a3441] bg-[#0f1419]/70'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-slate-100">{label}</span>
          <code className="font-mono text-[10px] text-slate-500">{dotPath}</code>
          {modified && (
            <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
              Modified
            </span>
          )}
        </div>
        {modified && !readOnly && (
          <button
            type="button"
            onClick={onReset}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-amber-300 hover:bg-amber-500/20"
          >
            <RotateCcw className="h-3 w-3" />
            Reset
          </button>
        )}
      </div>
      {commentText && <p className="text-[11px] text-slate-400">{commentText}</p>}
      <input
        type="text"
        disabled={readOnly}
        value={text}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          try {
            const parsed = JSON.parse(next);
            setErr('');
            onCommit(parsed);
          } catch {
            setErr('Invalid JSON array');
          }
        }}
        className="input-field py-1.5 font-mono text-xs"
      />
      {err && <p className="text-[10px] text-red-400">{err}</p>}
      <p className="text-[10px] text-slate-500">Default: {formatDefaultHint(baseVal)}</p>
    </div>
  );
}
