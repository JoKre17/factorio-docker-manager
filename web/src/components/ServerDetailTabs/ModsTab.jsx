import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Blocks,
  CheckCircle2,
  Eye,
  Info,
  Package,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { apiJson, apiPostJson, waitForServerOperation } from '../../api.js';
import { useToast } from '../Toast.jsx';
import { formatBytes } from '../../utils/format.js';

function CompatibilityBadge({ compatibility }) {
  if (!compatibility) return null;
  if (compatibility.status === 'compatible') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
        <CheckCircle2 className="h-3 w-3" />
        Compatible
      </span>
    );
  }
  if (compatibility.status === 'warning') {
    return (
      <span
        title={compatibility.warning || ''}
        className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300"
      >
        <AlertTriangle className="h-3 w-3" />
        Version warning
      </span>
    );
  }
  if (compatibility.status === 'incompatible') {
    return (
      <span
        title={compatibility.warning || ''}
        className="inline-flex items-center gap-1 rounded-full border border-red-500/30 bg-red-500/15 px-2 py-0.5 text-[11px] font-medium text-red-300"
      >
        <ShieldAlert className="h-3 w-3" />
        Incompatible
      </span>
    );
  }
  return (
    <span
      title={compatibility.warning || ''}
      className="inline-flex items-center gap-1 rounded-full border border-slate-600/40 bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-slate-300"
    >
      <Info className="h-3 w-3" />
      Unverified version
    </span>
  );
}

function libraryCompatPreview(mod, serverVersion) {
  if (!serverVersion) {
    return { status: 'unknown', warning: 'Server Factorio version label is unknown.' };
  }
  if (!mod.factorio_version) {
    return { status: 'unknown', warning: 'Mod does not declare factorio_version.' };
  }
  const [smaj, smin] = String(serverVersion).split('.').map(Number);
  const [mmaj, mmin] = String(mod.factorio_version).split('.').map(Number);
  if (smaj === mmaj && smin === mmin) {
    return { status: 'compatible', warning: null };
  }
  if (smaj === 2 && mmaj === 2 && smin === 1 && mmin === 0) {
    return {
      status: 'warning',
      warning: `Targets Factorio ${mod.factorio_version} while server runs ${serverVersion}.`,
    };
  }
  return {
    status: 'incompatible',
    warning: `Targets Factorio ${mod.factorio_version} (server runs ${serverVersion}).`,
  };
}

export function ModsTab({ server, busyAction, onRefreshServers }) {
  const { pushToast } = useToast();

  const [modsData, setModsData] = useState(null);
  const [libraryMods, setLibraryMods] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Pending edits
  const [toggles, setToggles] = useState(() => new Map());
  const [installs, setInstalls] = useState(() => new Map()); // modName -> libraryMod
  const [removals, setRemovals] = useState(() => new Set()); // filename

  const [previewing, setPreviewing] = useState(false);
  const [previewData, setPreviewData] = useState(null);
  const [pendingPayload, setPendingPayload] = useState(null);
  const [applying, setApplying] = useState(false);

  const eligible = Boolean(
    server?.adopted
    && server?.ownership?.status === 'verified'
    && !(server?.drift?.length),
  );
  const canApply = Boolean(server?.lifecycle?.mods?.available);

  const loadData = useCallback(async () => {
    if (!eligible) return;
    setLoading(true);
    setError('');
    try {
      const [srvMods, libRes] = await Promise.all([
        apiJson(`/api/servers/${server.id}/mods`),
        apiJson('/api/mods').catch(() => ({ mods: [] })),
      ]);
      setModsData(srvMods);
      setLibraryMods(libRes.mods || srvMods.libraryMods || []);
    } catch (err) {
      setError(err.message);
      setModsData(null);
    } finally {
      setLoading(false);
    }
  }, [eligible, server?.id]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  function resetPending() {
    setToggles(new Map());
    setInstalls(new Map());
    setRemovals(new Set());
    setPreviewData(null);
    setPendingPayload(null);
  }

  function effectiveEnabled(modName, currentEnabled) {
    return toggles.has(modName) ? toggles.get(modName) : currentEnabled;
  }

  function setModEnabled(modName, nextEnabled, currentEnabled) {
    setToggles((prev) => {
      const next = new Map(prev);
      if (nextEnabled === currentEnabled) {
        next.delete(modName);
      } else {
        next.set(modName, nextEnabled);
      }
      return next;
    });
    setPreviewData(null);
  }

  function toggleRemoval(mod) {
    setRemovals((prev) => {
      const next = new Set(prev);
      if (next.has(mod.filename)) {
        next.delete(mod.filename);
      } else {
        next.add(mod.filename);
      }
      return next;
    });
    if (mod.name) {
      setToggles((prev) => {
        const next = new Map(prev);
        next.delete(mod.name);
        return next;
      });
    }
    setPreviewData(null);
  }

  function toggleInstall(libMod) {
    setInstalls((prev) => {
      const next = new Map(prev);
      const existing = next.get(libMod.name);
      if (existing && existing.version === libMod.version) {
        next.delete(libMod.name);
      } else {
        next.set(libMod.name, libMod);
      }
      return next;
    });
    setPreviewData(null);
  }

  const changePlan = useMemo(() => {
    const enable = [];
    const disable = [];
    for (const [name, desired] of toggles.entries()) {
      if (desired) enable.push(name);
      else disable.push(name);
    }
    const install = [...installs.values()].map((m) => ({ name: m.name, version: m.version }));
    const remove = [...removals.values()];
    return { enable, disable, install, remove };
  }, [toggles, installs, removals]);

  const hasPendingChanges = (
    changePlan.enable.length > 0
    || changePlan.disable.length > 0
    || changePlan.install.length > 0
    || changePlan.remove.length > 0
  );

  async function handlePreview() {
    setPreviewing(true);
    try {
      const preview = await apiPostJson(`/api/servers/${server.id}/mods/preview`, changePlan);
      setPreviewData(preview);
      setPendingPayload(changePlan);
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Mod preview failed' });
    } finally {
      setPreviewing(false);
    }
  }

  async function handleApply() {
    if (!previewData || !pendingPayload) return;
    setApplying(true);
    try {
      const res = await apiPostJson(`/api/servers/${server.id}/operations/apply-mods`, {
        token: previewData.token,
        previewToken: previewData.fingerprint,
        confirm: true,
        ...pendingPayload,
      });
      const op = await waitForServerOperation(server.id, res.operation.id);
      pushToast(op.message || 'Mod changes applied with protected safety backup.', { tone: 'success' });
      resetPending();
      await loadData();
      await onRefreshServers?.();
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Mod deployment failed' });
      await onRefreshServers?.();
    } finally {
      setApplying(false);
    }
  }

  if (!eligible) {
    return (
      <div className="card flex items-center gap-3 p-6 text-sm text-slate-300">
        <Info className="h-5 w-5 shrink-0 text-amber-400" />
        <span>
          Live mod inspection and deployment require an adopted server with verified ownership and no unreviewed drift.
        </span>
      </div>
    );
  }

  const installedByName = new Map();
  for (const mod of modsData?.customMods || []) {
    if (mod.name) installedByName.set(mod.name, mod);
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-slate-100">Server Mods &amp; DLC Configuration</h3>
          <p className="mt-0.5 text-xs text-slate-400">
            Live inspection of <code className="text-amber-300">/factorio/mods/</code> and{' '}
            <code className="text-slate-300">mod-list.json</code>. Applying changes requires the server to be stopped,
            creates a verified protected backup, and supports explicit rollback.
          </p>
        </div>
        <button type="button" onClick={loadData} disabled={loading} className="btn-secondary btn-sm">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {!canApply && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div>
            <strong>Read-only while unavailable:</strong> {server.lifecycle?.mods?.reason || 'Stop the server before applying mod changes.'}
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-xs text-red-200">
          {error}
        </div>
      )}

      {modsData && (modsData.compatibilityWarnings?.length > 0 || modsData.dependencyWarnings?.length > 0 || modsData.warnings?.length > 0) && (
        <div className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-100">
          <div className="flex items-center gap-2 font-semibold text-amber-300">
            <AlertTriangle className="h-4 w-4" />
            <span>Mod Compatibility &amp; Dependency Warnings</span>
          </div>
          <ul className="list-disc space-y-1 pl-5 text-amber-200/90">
            {modsData.warnings?.map((w, i) => <li key={`w-${i}`}>{w}</li>)}
            {modsData.compatibilityWarnings?.map((w, i) => <li key={`cw-${i}`}>{w.message}</li>)}
            {modsData.dependencyWarnings?.map((w, i) => <li key={`dw-${i}`}>{w.message}</li>)}
          </ul>
        </div>
      )}

      {loading && !modsData ? (
        <div className="card p-8 text-center text-sm text-slate-400">Inspecting server mods...</div>
      ) : modsData && (
        <>
          {/* Bundled DLC Mods */}
          <div className="card space-y-3 p-5">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold text-slate-100">Bundled Base &amp; DLC Mods</h4>
              <span className="text-xs text-slate-400">
                Factorio {modsData.serverFactorioVersion ?? 'unknown'}
              </span>
            </div>
            <div className="grid gap-2.5 sm:grid-cols-2">
              {modsData.bundledMods.map((dlc) => {
                const enabled = effectiveEnabled(dlc.name, dlc.enabled);
                const changed = toggles.has(dlc.name);
                return (
                  <label
                    key={dlc.name}
                    className={`flex items-center justify-between rounded-lg border px-3.5 py-2.5 text-xs transition ${
                      changed
                        ? 'border-amber-500/40 bg-amber-500/10'
                        : 'border-[#2a3441] bg-[#0f1419]'
                    }`}
                  >
                    <div>
                      <span className="font-mono font-medium text-slate-100">{dlc.name}</span>
                      <span className="ml-2 text-[11px] text-slate-400">
                        {dlc.name === 'base' ? 'Core game' : 'Official DLC'}
                      </span>
                    </div>
                    <input
                      type="checkbox"
                      checked={enabled}
                      disabled={!canApply || busyAction || applying}
                      onChange={(e) => setModEnabled(dlc.name, e.target.checked, dlc.enabled)}
                      className="h-4 w-4 accent-amber-500"
                    />
                  </label>
                );
              })}
            </div>
          </div>

          {/* Installed Custom Mods */}
          <div className="card space-y-3 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-semibold text-slate-100">
                Installed Custom Mods ({modsData.customMods.length})
              </h4>
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <span className="rounded border border-[#2a3441] bg-[#0f1419] px-2 py-0.5">
                  mod-settings.dat: {modsData.modSettingsPresent ? 'present (preserved)' : 'not present'}
                </span>
              </div>
            </div>

            {modsData.customMods.length === 0 ? (
              <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] p-4 text-xs text-slate-400">
                No custom <code className="font-mono">.zip</code> mod archives installed in <code className="font-mono">/factorio/mods/</code>.
              </div>
            ) : (
              <div className="divide-y divide-[#2a3441] rounded-lg border border-[#2a3441] bg-[#0f1419]/60">
                {modsData.customMods.map((mod) => {
                  const markedRemoved = removals.has(mod.filename);
                  const queuedReplacement = mod.name ? installs.get(mod.name) : null;
                  const enabled = mod.name ? effectiveEnabled(mod.name, mod.enabled) : mod.enabled;
                  const toggled = mod.name && toggles.has(mod.name);
                  return (
                    <div
                      key={mod.filename}
                      className={`flex flex-wrap items-center justify-between gap-3 px-4 py-3 ${
                        markedRemoved ? 'opacity-60' : ''
                      }`}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Package className="h-4 w-4 shrink-0 text-amber-400" />
                          <span className={`text-sm font-medium ${markedRemoved ? 'line-through text-red-300' : 'text-slate-100'}`}>
                            {mod.title || mod.filename}
                          </span>
                          {mod.version && (
                            <span className="rounded bg-[#161c24] px-2 py-0.5 font-mono text-xs text-amber-300">
                              v{mod.version}
                            </span>
                          )}
                          <CompatibilityBadge compatibility={mod.compatibility} />
                          {mod.configWarnings?.length > 0 && (
                            <span
                              title={mod.configWarnings.join('\n')}
                              className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300"
                            >
                              <AlertTriangle className="h-3 w-3" />
                              Config warning
                            </span>
                          )}
                          {mod.inLibrary && (
                            <span className="rounded bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-300">
                              In library
                            </span>
                          )}
                          {markedRemoved && (
                            <span className="rounded bg-red-500/20 px-2 py-0.5 text-[11px] text-red-300">
                              Marked for removal
                            </span>
                          )}
                          {queuedReplacement && !markedRemoved && (
                            <span className="rounded bg-amber-500/20 px-2 py-0.5 text-[11px] text-amber-300">
                              Replacing with v{queuedReplacement.version}
                            </span>
                          )}
                          {toggled && !markedRemoved && (
                            <span className="rounded bg-amber-500/20 px-2 py-0.5 text-[11px] text-amber-300">
                              Pending toggle
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-xs text-slate-400">
                          <span className="font-mono">{mod.filename}</span>
                          <span>{formatBytes(mod.size)}</span>
                          {mod.factorio_version && <span>Target: Factorio {mod.factorio_version}</span>}
                          <span title={mod.sha256}>SHA-256: <span className="font-mono">{mod.sha256.slice(0, 12)}…</span></span>
                        </div>
                        {mod.infoError && (
                          <div className="text-xs text-red-300">info.json error: {mod.infoError}</div>
                        )}
                        {mod.configWarnings?.length > 0 && (
                          <div className="rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                            {mod.configWarnings.map((w, idx) => (
                              <div key={idx}>{w}</div>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-3 shrink-0">
                        {mod.name && (
                          <label className="inline-flex items-center gap-1.5 text-xs text-slate-300">
                            <input
                              type="checkbox"
                              checked={enabled}
                              disabled={!canApply || markedRemoved || busyAction || applying}
                              onChange={(e) => setModEnabled(mod.name, e.target.checked, mod.enabled)}
                              className="h-4 w-4 accent-amber-500"
                            />
                            <span>Enabled</span>
                          </label>
                        )}
                        <button
                          type="button"
                          disabled={!canApply || busyAction || applying}
                          onClick={() => toggleRemoval(mod)}
                          className={markedRemoved ? 'btn-secondary btn-sm' : 'btn-danger btn-sm'}
                        >
                          {markedRemoved ? <RotateCcw className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                          {markedRemoved ? 'Keep' : 'Remove'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Deploy from Shared Mod Library */}
          <div className="card space-y-3 p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Blocks className="h-4 w-4 text-amber-400" />
                <h4 className="text-sm font-semibold text-slate-100">
                  Deploy from Shared Mod Library ({libraryMods.length})
                </h4>
              </div>
            </div>

            {libraryMods.length === 0 ? (
              <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] p-4 text-xs text-slate-400">
                No mods in the shared library yet. Open <strong>Mod Library</strong> in the sidebar to upload <code className="font-mono">.zip</code> mod archives.
              </div>
            ) : (
              <div className="divide-y divide-[#2a3441] rounded-lg border border-[#2a3441] bg-[#0f1419]/60">
                {libraryMods.map((libMod) => {
                  const queued = installs.get(libMod.name);
                  const isQueued = queued && queued.version === libMod.version;
                  const installed = installedByName.get(libMod.name);
                  const alreadyExact = installed && installed.sha256 === libMod.sha256 && !removals.has(installed.filename);
                  const compat = libraryCompatPreview(libMod, modsData.serverFactorioVersion);
                  return (
                    <div key={`${libMod.name}:${libMod.version}`} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-slate-100">{libMod.title}</span>
                          <span className="rounded bg-[#161c24] px-2 py-0.5 font-mono text-xs text-amber-300">
                            {libMod.name} v{libMod.version}
                          </span>
                          <CompatibilityBadge compatibility={compat} />
                          {libMod.warnings?.length > 0 && (
                            <span
                              title={libMod.warnings.join('\n')}
                              className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300"
                            >
                              <AlertTriangle className="h-3 w-3" />
                              Config warning
                            </span>
                          )}
                          {installed && !alreadyExact && (
                            <span className="rounded bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-300">
                              Installed: v{installed.version || '?'}
                            </span>
                          )}
                          {alreadyExact && (
                            <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-300">
                              Installed
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-4 text-xs text-slate-400">
                          <span className="font-mono">{libMod.filename}</span>
                          <span>{formatBytes(libMod.size)}</span>
                          {libMod.dependencies?.length > 0 && (
                            <span>Deps: {libMod.dependencies.join(', ')}</span>
                          )}
                        </div>
                        {libMod.warnings?.length > 0 && (
                          <div className="rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                            {libMod.warnings.map((w, idx) => (
                              <div key={idx}>{w}</div>
                            ))}
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        disabled={!canApply || alreadyExact || busyAction || applying}
                        onClick={() => toggleInstall(libMod)}
                        className={isQueued ? 'btn-primary btn-sm' : 'btn-secondary btn-sm'}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        {alreadyExact ? 'Installed' : isQueued ? 'Queued (click to undo)' : (installed ? 'Update' : 'Deploy')}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Pending Changes Action Bar */}
          <div className="card flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="text-xs text-slate-300">
              {hasPendingChanges ? (
                <span>
                  Pending changes:{' '}
                  <strong>{changePlan.install.length}</strong> install(s),{' '}
                  <strong>{changePlan.remove.length}</strong> removal(s),{' '}
                  <strong>{changePlan.enable.length + changePlan.disable.length}</strong> toggle(s).
                </span>
              ) : (
                <span className="text-slate-400">Toggle mods, remove archives, or queue library mods above to preview changes.</span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {hasPendingChanges && (
                <button
                  type="button"
                  disabled={previewing || applying}
                  onClick={resetPending}
                  className="btn-secondary btn-sm"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Reset
                </button>
              )}
              <button
                type="button"
                disabled={!canApply || !hasPendingChanges || previewing || applying || busyAction}
                onClick={handlePreview}
                className="btn-primary btn-sm"
              >
                <Eye className="h-3.5 w-3.5" />
                {previewing ? 'Computing preview...' : 'Preview & Apply Changes'}
              </button>
            </div>
          </div>
        </>
      )}

      {/* Preview Diff Modal */}
      {previewData && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="mod-preview-modal-title"
        >
          <div className="w-full max-w-2xl rounded-2xl border border-[#2a3441] bg-[#161c24] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#2a3441] px-5 py-4">
              <h3 id="mod-preview-modal-title" className="text-base font-semibold text-slate-100">
                Preview Mod Changes — {server.name}
              </h3>
              <button
                type="button"
                disabled={applying}
                onClick={() => setPreviewData(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-[#1e2631] hover:text-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="max-h-[70vh] space-y-4 overflow-y-auto px-5 py-4 text-xs text-slate-300">
              {previewData.warnings?.length > 0 && (
                <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-amber-200">
                  <div className="mb-1 font-semibold text-amber-300">Warnings</div>
                  <ul className="list-disc space-y-1 pl-4">
                    {previewData.warnings.map((w, i) => <li key={i}>{w}</li>)}
                  </ul>
                </div>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] p-3">
                  <div className="mb-1.5 font-semibold text-emerald-300">
                    Files to Add ({previewData.filesToAdd.length})
                  </div>
                  {previewData.filesToAdd.length === 0 ? (
                    <p className="text-slate-500">None</p>
                  ) : (
                    <ul className="space-y-1 font-mono">
                      {previewData.filesToAdd.map((f) => (
                        <li key={f.filename}>+ {f.filename} ({formatBytes(f.size)})</li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] p-3">
                  <div className="mb-1.5 font-semibold text-red-300">
                    Files to Remove ({previewData.filesToRemove.length})
                  </div>
                  {previewData.filesToRemove.length === 0 ? (
                    <p className="text-slate-500">None</p>
                  ) : (
                    <ul className="space-y-1 font-mono">
                      {previewData.filesToRemove.map((name) => (
                        <li key={name}>- {name}</li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>

              <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] p-3">
                <div className="mb-1.5 font-semibold text-slate-200">
                  mod-list.json Changes ({previewData.modListChanges.length})
                </div>
                {previewData.modListChanges.length === 0 ? (
                  <p className="text-slate-500">No mod-list.json toggle changes</p>
                ) : (
                  <ul className="space-y-1 font-mono">
                    {previewData.modListChanges.map((c) => (
                      <li key={c.name}>
                        {c.name}: {c.previous === null ? 'absent' : String(c.previous)} → {c.current === null ? 'removed' : String(c.current)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-slate-400">
                <span>mod-settings.dat: {previewData.modSettingsPreserved ? 'Preserved untouched' : 'Not present'}</span>
                <span>Staging size: {formatBytes(previewData.stageBytes)}</span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2.5 border-t border-[#2a3441] px-5 py-3.5">
              <button type="button" disabled={applying} onClick={() => setPreviewData(null)} className="btn-secondary">
                Cancel
              </button>
              <button type="button" disabled={applying} onClick={handleApply} className="btn-primary">
                {applying ? 'Applying & creating backup...' : 'Apply Changes (creates safety backup)'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
