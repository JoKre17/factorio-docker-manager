import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Download, FileArchive, Play, RefreshCw, Sparkles, Trash2, Upload } from 'lucide-react';
import { apiJson, liveSaveDownloadUrl, uploadSaveZip } from '../../api.js';
import { ConfigVisualEditor } from '../ConfigVisualEditor.jsx';
import { ConfirmModal } from '../ConfirmModal.jsx';
import { GuidedSaveModal } from '../GuidedSaveModal.jsx';
import { RconControlsCard } from '../RconStatus.jsx';
import { useToast } from '../Toast.jsx';
import { computeSparseOverrides, deepMerge } from '../../utils/configDiff.js';
import { WORLDGEN_PRESETS, formatBytes, formatLocalTime } from '../../utils/format.js';

export function SavesWorldsTab({ server, busyAction, actions, onRefreshServers }) {
  const { pushToast } = useToast();

  const [saves, setSaves] = useState([]);
  const [savesLoading, setSavesLoading] = useState(false);
  const [savesError, setSavesError] = useState('');

  const [uploads, setUploads] = useState([]);
  const [incompleteUploads, setIncompleteUploads] = useState(0);
  const [uploadsLoading, setUploadsLoading] = useState(false);
  const [uploadsError, setUploadsError] = useState('');

  const [selectedFile, setSelectedFile] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef(null);

  const [activateModal, setActivateModal] = useState(null);
  const [activating, setActivating] = useState(false);
  const [deleteUploadTarget, setDeleteUploadTarget] = useState(null);
  const [deletingUpload, setDeletingUpload] = useState(false);
  const [guidedModal, setGuidedModal] = useState(null);

  const [worldName, setWorldName] = useState('');
  const [preset, setPreset] = useState('');
  const [seed, setSeed] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [worldSettingsTab, setWorldSettingsTab] = useState('map-gen');
  const [wgDefaults, setWgDefaults] = useState({ 'map-gen-settings.json': null, 'map-settings.json': null });
  const [wgDefaultsLoading, setWgDefaultsLoading] = useState(false);
  const [wgMapGenOverrides, setWgMapGenOverrides] = useState({});
  const [wgMapSettingsOverrides, setWgMapSettingsOverrides] = useState({});
  const [generating, setGenerating] = useState(false);

  const loadSaves = useCallback(async () => {
    if (!server?.adopted || server.ownership?.status !== 'verified' || server.drift?.length) return;
    setSavesLoading(true);
    setSavesError('');
    try {
      const data = await apiJson(`/api/servers/${server.id}/saves`);
      setSaves(data.saves || []);
    } catch (err) {
      setSavesError(err.message);
    } finally {
      setSavesLoading(false);
    }
  }, [server?.id, server?.adopted, server?.ownership?.status, server?.drift?.length]);

  const loadUploads = useCallback(async () => {
    if (!server?.adopted || server.ownership?.status !== 'verified' || server.drift?.length) return;
    setUploadsLoading(true);
    setUploadsError('');
    try {
      const data = await apiJson(`/api/servers/${server.id}/uploads`);
      setUploads(data.uploads || []);
      setIncompleteUploads(data.incomplete || 0);
    } catch (err) {
      setUploadsError(err.message);
    } finally {
      setUploadsLoading(false);
    }
  }, [server?.id, server?.adopted, server?.ownership?.status, server?.drift?.length]);

  useEffect(() => {
    loadSaves();
    loadUploads();
  }, [loadSaves, loadUploads]);

  const loadWorldGenDefaults = useCallback(async () => {
    if (!server?.adopted || server.ownership?.status !== 'verified' || server.drift?.length) return;
    if (wgDefaults['map-gen-settings.json'] && wgDefaults['map-settings.json']) return;
    setWgDefaultsLoading(true);
    try {
      const [mg, ms] = await Promise.all([
        apiJson(`/api/servers/${server.id}/config/defaults?targetFile=map-gen-settings.json`).catch(() => null),
        apiJson(`/api/servers/${server.id}/config/defaults?targetFile=map-settings.json`).catch(() => null),
      ]);
      setWgDefaults({
        'map-gen-settings.json': mg,
        'map-settings.json': ms,
      });
    } finally {
      setWgDefaultsLoading(false);
    }
  }, [server?.id, server?.adopted, server?.ownership?.status, server?.drift?.length, wgDefaults]);

  useEffect(() => {
    if (advancedOpen) {
      loadWorldGenDefaults();
    }
  }, [advancedOpen, loadWorldGenDefaults]);

  async function handleLoadLiveWorldSettings() {
    try {
      await loadWorldGenDefaults();
      const [mgCur, msCur, mgDef, msDef] = await Promise.all([
        apiJson(`/api/servers/${server.id}/config/current?targetFile=map-gen-settings.json`),
        apiJson(`/api/servers/${server.id}/config/current?targetFile=map-settings.json`),
        wgDefaults['map-gen-settings.json']
          ? Promise.resolve(wgDefaults['map-gen-settings.json'])
          : apiJson(`/api/servers/${server.id}/config/defaults?targetFile=map-gen-settings.json`),
        wgDefaults['map-settings.json']
          ? Promise.resolve(wgDefaults['map-settings.json'])
          : apiJson(`/api/servers/${server.id}/config/defaults?targetFile=map-settings.json`),
      ]);
      setWgDefaults({ 'map-gen-settings.json': mgDef, 'map-settings.json': msDef });
      setWgMapGenOverrides(mgCur?.exists && mgCur.content ? computeSparseOverrides(mgDef?.defaults || {}, mgCur.content) : {});
      setWgMapSettingsOverrides(msCur?.exists && msCur.content ? computeSparseOverrides(msDef?.defaults || {}, msCur.content) : {});
      pushToast('Loaded differences from server live map-gen-settings.json and map-settings.json.', { tone: 'success' });
    } catch (err) {
      pushToast(`Unable to load live world settings: ${err.message}`, { tone: 'error' });
    }
  }

  async function handleUpload() {
    if (!selectedFile) {
      pushToast('Choose a .zip save file first.', { tone: 'warning' });
      return;
    }
    setUploading(true);
    try {
      const data = await uploadSaveZip(server.id, selectedFile);
      pushToast(data.message || `Staged ${selectedFile.name}.`, { tone: 'success' });
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      await loadUploads();
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Upload failed' });
    } finally {
      setUploading(false);
    }
  }

  async function openActivationPreview(upload) {
    try {
      const preview = await apiJson(`/api/servers/${server.id}/uploads/${upload.id}/selection-preview`);
      setActivateModal({ upload, preview });
    } catch (err) {
      pushToast(`Activation preview failed: ${err.message}`, { tone: 'error' });
    }
  }

  async function confirmActivation() {
    if (!activateModal) return;
    const { upload, preview } = activateModal;
    setActivating(true);
    try {
      await actions.runOperation(server, 'select', {
        token: preview.token,
        previewToken: preview.fingerprint,
        uploadId: upload.id,
        confirm: true,
      });
      setActivateModal(null);
      await Promise.all([loadSaves(), loadUploads()]);
    } finally {
      setActivating(false);
    }
  }

  async function confirmDeleteUpload() {
    if (!deleteUploadTarget) return;
    setDeletingUpload(true);
    try {
      await apiJson(
        `/api/servers/${server.id}/uploads/${encodeURIComponent(deleteUploadTarget.id)}`,
        { method: 'DELETE' },
      );
      pushToast(
        `Deleted staged upload "${deleteUploadTarget.name || deleteUploadTarget.id}". Live saves were not modified.`,
        { tone: 'success' },
      );
      setDeleteUploadTarget(null);
      await loadUploads();
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Delete staged upload failed' });
    } finally {
      setDeletingUpload(false);
    }
  }

  function buildWorldGenPayload() {
    const cleanName = worldName.trim();
    if (!cleanName) {
      pushToast('Enter a save filename ending in .zip.', { tone: 'warning' });
      return null;
    }
    const body = { name: cleanName };
    if (preset) body.preset = preset;
    if (seed.trim()) {
      if (!/^\d+$/.test(seed.trim())) {
        pushToast('Seed must be a non-negative integer (0-4294967295).', { tone: 'error' });
        return null;
      }
      body.seed = Number(seed.trim());
    }
    if (Object.keys(wgMapGenOverrides).length > 0) {
      body.mapGenSettings = deepMerge(wgDefaults['map-gen-settings.json']?.defaults || {}, wgMapGenOverrides);
    }
    if (Object.keys(wgMapSettingsOverrides).length > 0) {
      body.mapSettings = deepMerge(wgDefaults['map-settings.json']?.defaults || {}, wgMapSettingsOverrides);
    }
    return body;
  }

  async function handleGenerateWorld(event) {
    event.preventDefault();
    const entry = server.lifecycle?.generate;
    if (!entry?.available) {
      pushToast(entry?.reason || 'Server must be stopped and verified to generate a world.', { tone: 'error' });
      return;
    }
    const payload = buildWorldGenPayload();
    if (!payload) return;

    setGenerating(true);
    try {
      await actions.runOperation(server, 'generate', { ...payload, token: entry.token });
      pushToast('Isolated world generation started; refresh Staged Uploads when complete.', { tone: 'info' });
      await onRefreshServers?.();
    } finally {
      setGenerating(false);
    }
  }

  function handleOpenCreateAndLoad() {
    const entry = server.lifecycle?.generate;
    if (!entry?.available) {
      pushToast(entry?.reason || 'Server must be stopped and verified to generate a world.', { tone: 'error' });
      return;
    }
    const payload = buildWorldGenPayload();
    if (!payload) return;
    setGuidedModal({
      mode: 'create',
      targetName: payload.name,
      worldGenBody: payload,
    });
  }

  function handleOpenUploadAndLoad() {
    if (!selectedFile) {
      pushToast('Choose a .zip save file first.', { tone: 'warning' });
      return;
    }
    setGuidedModal({
      mode: 'upload',
      targetName: selectedFile.name,
      file: selectedFile,
    });
  }

  const eligible = server.adopted && server.ownership?.status === 'verified' && !(server.drift?.length);
  if (!eligible) {
    return (
      <div className="card p-6 text-sm text-amber-200">
        Save inventory, uploads, and isolated world creation require an adopted, ownership-verified, undrifted server.
      </div>
    );
  }

  const activeTarget = server.operation?.selection?.target || null;
  const activeUploadId = server.operation?.selection?.uploadId || null;
  const canGuidedStopOrBackup = Boolean(
    server.lifecycle?.backup?.available
    || (server.state === 'running' && server.lifecycle?.actions?.stop?.available),
  );

  return (
    <div className="space-y-6">
      <RconControlsCard server={server} compact />

      {server.operation?.selection && !server.operation.selection.hasStarted && (
        <div className="card flex flex-wrap items-center justify-between gap-3 border-sky-500/40 bg-sky-500/10 p-4 text-xs text-sky-100">
          <div>
            <div className="font-semibold text-sky-300">Pending Pre-Start Save Verification</div>
            <p className="mt-1">
              Target: <code className="font-mono">{server.operation.selection.target}</code> — its SHA-256 will be verified on the next server start, then cleared automatically so Factorio can save normally.
            </p>
          </div>
          {server.state === 'exited' && (
            <button
              type="button"
              disabled={busyAction}
              onClick={() => actions.reviewSelection(server)}
              className="btn-secondary btn-sm"
            >
              Review current selected save
            </button>
          )}
        </div>
      )}

      {/* Live Saves List */}
      <div className="card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2a3441] px-5 py-3.5">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Live Saves Folder (/factorio/saves)</h3>
            <p className="text-xs text-slate-400">
              Bounded read-only snapshot; running and next-start worlds are not inferred from timestamps.
            </p>
          </div>
          <button type="button" onClick={loadSaves} disabled={savesLoading} className="btn-secondary btn-sm">
            <RefreshCw className={`h-3.5 w-3.5 ${savesLoading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        {savesError ? (
          <div className="m-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
            {savesError}
          </div>
        ) : savesLoading && saves.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-400">Inspecting saves...</div>
        ) : saves.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-400">No .zip saves found in /factorio/saves.</div>
        ) : (
          <div className="divide-y divide-[#2a3441]">
            {saves.map((save) => {
              const isActiveTarget = activeTarget === save.name;
              return (
                <div key={save.name} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-xs hover:bg-[#1e2631]/40">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <FileArchive className="h-4 w-4 text-amber-400" />
                    <span className="font-mono font-medium text-slate-100">{save.name}</span>
                    {isActiveTarget && (
                      <span className="rounded-full border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-300">
                        Active target
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-slate-400">
                    <span>{formatBytes(save.size)}</span>
                    <span>Modified {formatLocalTime(save.modifiedAt)}</span>
                    <a
                      href={liveSaveDownloadUrl(server.id, save.name)}
                      download={save.name}
                      className="btn-secondary btn-sm"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Download
                    </a>
                    {!isActiveTarget && (
                      <button
                        type="button"
                        disabled={busyAction || !canGuidedStopOrBackup}
                        onClick={() => setGuidedModal({ mode: 'existing', targetName: save.name })}
                        className="btn-primary btn-sm"
                      >
                        <Play className="h-3.5 w-3.5" />
                        Load this save
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Upload Save & Staged Uploads */}
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="card space-y-4 p-5">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Upload Save (Staged)</h3>
            <p className="mt-1 text-xs text-slate-400">
              Uploads are staged privately without altering live data. Activation requires a stopped server in fixed-name mode.
            </p>
          </div>

          <div
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const file = e.dataTransfer?.files?.[0];
              if (file) setSelectedFile(file);
            }}
            onClick={() => fileInputRef.current?.click()}
            className={`cursor-pointer rounded-xl border-2 border-dashed p-6 text-center transition ${
              dragOver
                ? 'border-amber-400 bg-amber-500/10'
                : 'border-[#2a3441] bg-[#0f1419]/60 hover:border-slate-500'
            }`}
          >
            <Upload className="mx-auto h-6 w-6 text-amber-400" />
            <p className="mt-2 text-xs font-medium text-slate-200">
              {selectedFile ? `${selectedFile.name} (${formatBytes(selectedFile.size)})` : 'Drop a Factorio .zip save here or click to browse'}
            </p>
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
            />
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <button
              type="button"
              disabled={uploading || !selectedFile || !server.lifecycle?.backup?.available}
              onClick={handleUpload}
              className="btn-secondary w-full"
            >
              <Upload className="h-4 w-4" />
              {uploading ? 'Staging upload...' : 'Stage Only'}
            </button>
            <button
              type="button"
              disabled={uploading || busyAction || !selectedFile || !canGuidedStopOrBackup}
              onClick={handleOpenUploadAndLoad}
              className="btn-primary w-full"
            >
              <Play className="h-4 w-4" />
              Upload &amp; Load...
            </button>
          </div>
          {!server.lifecycle?.backup?.available && (
            <p className="text-xs text-amber-300/90">
              {server.state === 'running'
                ? 'Server is running: "Upload & Load..." will guide you through stopping safely first. "Stage Only" requires a stopped server.'
                : server.lifecycle?.backup?.reason}
            </p>
          )}
        </div>

        <div className="card flex flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-[#2a3441] px-5 py-3.5">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Staged Uploads &amp; Generated Worlds ({uploads.length})</h3>
              <p className="text-xs text-slate-400">
                Activating an item installs it as <code className="font-mono text-slate-300">{activeTarget || server.saveName || 'the configured SAVE_NAME'}</code> (keeping all other live saves untouched with a protected backup) and keeps the staged archive here for start-time hash verification.{' '}
                {incompleteUploads > 0 ? `(${incompleteUploads} incomplete/unrecognized item(s)).` : ''}
              </p>
            </div>
            <button type="button" onClick={loadUploads} disabled={uploadsLoading} className="btn-secondary btn-sm">
              <RefreshCw className={`h-3.5 w-3.5 ${uploadsLoading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>

          {uploadsError ? (
            <div className="m-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
              {uploadsError}
            </div>
          ) : uploads.length === 0 ? (
            <div className="flex flex-1 items-center justify-center p-6 text-xs text-slate-400">
              No staged uploads waiting for activation.
            </div>
          ) : (
            <div className="divide-y divide-[#2a3441]">
              {uploads.map((upload) => {
                const isPendingActive = activeUploadId === upload.id && !server.operation?.selection?.hasStarted;
                return (
                  <div key={upload.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-xs">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-medium text-slate-100">{upload.name ?? upload.id}</span>
                        {isPendingActive ? (
                          <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                            Pending start (installed as {activeTarget || 'configured save'})
                          </span>
                        ) : (
                          <span className="rounded-full border border-[#2a3441] bg-[#0f1419] px-2 py-0.5 text-[11px] text-slate-400">
                            {upload.status === 'staged-unverified' ? 'Staged (ready to activate)' : upload.status}
                          </span>
                        )}
                      </div>
                      {isPendingActive && (
                        <div className="text-[11px] text-slate-400">
                          Kept in staging until the next server start verifies its hash, then unlocks automatically.
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {upload.status === 'staged-unverified' && (
                        <button
                          type="button"
                          disabled={busyAction}
                          onClick={() => openActivationPreview(upload)}
                          className={isPendingActive ? 'btn-secondary btn-sm' : 'btn-primary btn-sm'}
                        >
                          <Play className="h-3.5 w-3.5" />
                          {isPendingActive ? 'Re-install as active save' : 'Preview & Activate'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isPendingActive || busyAction || deletingUpload}
                        title={isPendingActive ? 'Cannot delete the pending save before the server starts with it' : 'Delete staged upload'}
                        onClick={() => setDeleteUploadTarget(upload)}
                        className="btn-danger btn-sm"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Delete
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Create New World (Isolated) */}
      <form onSubmit={handleGenerateWorld} className="card space-y-4 p-5">
        <div className="flex items-center gap-2 border-b border-[#2a3441] pb-3">
          <Sparkles className="h-4 w-4 text-amber-400" />
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Create New World (Isolated Staging)</h3>
            <p className="text-xs text-slate-400">
              Runs a disposable, network-isolated container pinned to this server&apos;s image. Generated archives appear in Staged Uploads above.
            </p>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label htmlFor="wg-name" className="mb-1 block text-xs text-slate-400">Save Filename (.zip)</label>
            <input
              id="wg-name"
              type="text"
              value={worldName}
              onChange={(e) => setWorldName(e.target.value)}
              placeholder="new-world.zip"
              className="input-field"
            />
          </div>
          <div>
            <label htmlFor="wg-preset" className="mb-1 block text-xs text-slate-400">Map Preset</label>
            <select
              id="wg-preset"
              value={preset}
              onChange={(e) => setPreset(e.target.value)}
              className="input-field"
            >
              {WORLDGEN_PRESETS.map((p) => (
                <option key={p.value} value={p.value}>{p.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="wg-seed" className="mb-1 block text-xs text-slate-400">Seed (optional, 0–4294967295)</label>
            <input
              id="wg-seed"
              type="text"
              value={seed}
              onChange={(e) => setSeed(e.target.value)}
              placeholder="Random if blank"
              className="input-field"
            />
          </div>
        </div>

        <div className="rounded-xl border border-[#2a3441] bg-[#0f1419]/60">
          <button
            type="button"
            onClick={() => setAdvancedOpen((o) => !o)}
            className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-xs font-medium text-slate-300 hover:text-amber-300"
          >
            <span className="flex items-center gap-2">
              {advancedOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
              <span>World Generation Settings (map-gen-settings.json &amp; map-settings.json)</span>
            </span>
            {(Object.keys(wgMapGenOverrides).length > 0 || Object.keys(wgMapSettingsOverrides).length > 0) && (
              <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-300">
                Customized
              </span>
            )}
          </button>
          {advancedOpen && (
            <div className="space-y-4 border-t border-[#2a3441] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex rounded-lg border border-[#2a3441] bg-[#161c24] p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setWorldSettingsTab('map-gen')}
                    className={`rounded-md px-3 py-1.5 font-mono ${
                      worldSettingsTab === 'map-gen' ? 'bg-amber-500 text-slate-950 font-medium' : 'text-slate-300 hover:text-slate-100'
                    }`}
                  >
                    map-gen-settings.json
                  </button>
                  <button
                    type="button"
                    onClick={() => setWorldSettingsTab('map-settings')}
                    className={`rounded-md px-3 py-1.5 font-mono ${
                      worldSettingsTab === 'map-settings' ? 'bg-amber-500 text-slate-950 font-medium' : 'text-slate-300 hover:text-slate-100'
                    }`}
                  >
                    map-settings.json
                  </button>
                </div>

                <button type="button" onClick={handleLoadLiveWorldSettings} className="btn-secondary btn-sm">
                  Load from server&apos;s live config
                </button>
              </div>

              {wgDefaultsLoading && !wgDefaults['map-gen-settings.json'] ? (
                <div className="p-4 text-center text-xs text-slate-400">Loading official world-generation defaults from container...</div>
              ) : worldSettingsTab === 'map-gen' ? (
                <ConfigVisualEditor
                  targetFile="map-gen-settings.json"
                  baseline={wgDefaults['map-gen-settings.json']?.defaults || {}}
                  comments={wgDefaults['map-gen-settings.json']?.comments || {}}
                  overrides={wgMapGenOverrides}
                  onChangeOverrides={setWgMapGenOverrides}
                  spaceAgeControls={wgDefaults['map-gen-settings.json']?.spaceAgeControls || []}
                  allowCombinedImport
                  onCombinedImport={(res) => {
                    if (res.mapGenSettings) {
                      setWgMapGenOverrides(computeSparseOverrides(wgDefaults['map-gen-settings.json']?.defaults || {}, res.mapGenSettings));
                    }
                    if (res.mapSettings) {
                      setWgMapSettingsOverrides(computeSparseOverrides(wgDefaults['map-settings.json']?.defaults || {}, res.mapSettings));
                    }
                    pushToast(res.summary, { tone: 'success' });
                  }}
                />
              ) : (
                <ConfigVisualEditor
                  targetFile="map-settings.json"
                  baseline={wgDefaults['map-settings.json']?.defaults || {}}
                  comments={wgDefaults['map-settings.json']?.comments || {}}
                  overrides={wgMapSettingsOverrides}
                  onChangeOverrides={setWgMapSettingsOverrides}
                  allowCombinedImport
                  onCombinedImport={(res) => {
                    if (res.mapGenSettings) {
                      setWgMapGenOverrides(computeSparseOverrides(wgDefaults['map-gen-settings.json']?.defaults || {}, res.mapGenSettings));
                    }
                    if (res.mapSettings) {
                      setWgMapSettingsOverrides(computeSparseOverrides(wgDefaults['map-settings.json']?.defaults || {}, res.mapSettings));
                    }
                    pushToast(res.summary, { tone: 'success' });
                  }}
                />
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs text-amber-300/90">
            {!server.lifecycle?.generate?.available ? server.lifecycle?.generate?.reason : ''}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={generating || busyAction || !server.lifecycle?.generate?.available}
              className="btn-secondary"
            >
              <Sparkles className="h-4 w-4" />
              {generating ? 'Requesting generation...' : 'Generate World in Isolated Staging'}
            </button>
            <button
              type="button"
              disabled={generating || busyAction || !server.lifecycle?.generate?.available}
              onClick={handleOpenCreateAndLoad}
              className="btn-primary"
            >
              <Play className="h-4 w-4" />
              Create &amp; Load...
            </button>
          </div>
        </div>
      </form>

      <GuidedSaveModal
        open={Boolean(guidedModal)}
        mode={guidedModal?.mode || 'existing'}
        server={server}
        targetName={guidedModal?.targetName || ''}
        file={guidedModal?.file || null}
        worldGenBody={guidedModal?.worldGenBody || null}
        onClose={() => {
          setGuidedModal(null);
        }}
        onFinished={async () => {
          if (guidedModal?.mode === 'upload') {
            setSelectedFile(null);
            if (fileInputRef.current) fileInputRef.current.value = '';
          }
          await Promise.all([onRefreshServers?.(), loadSaves(), loadUploads()]);
        }}
      />

      <ConfirmModal
        open={Boolean(activateModal)}
        title="Activate staged save (fixed SAVE_NAME slot)"
        message={
          activateModal
            ? `Install staged archive "${activateModal.preview.uploadName}" into this server's configured active save slot (${activateModal.preview.target})?\n\nOther .zip files in /factorio/saves remain untouched. A protected pre-change backup and explicit rollback point are created first, and the server remains stopped.`
            : ''
        }
        details={
          activateModal
            ? [
                `Staged archive SHA-256: ${activateModal.preview.uploadSha256}`,
                `Current ${activateModal.preview.target} SHA-256: ${activateModal.preview.currentSha256 ?? '(none yet — will be created)'}`,
                `Mode note: Because this container uses fixed SAVE_NAME mode (${activateModal.preview.target}), the active file is copied into ${activateModal.preview.target} and kept in staging until the next server start verifies its hash.`,
                ...(activateModal.preview.warnings?.map((w) => `Warning: ${w}`) ?? []),
              ].join('\n')
            : null
        }
        confirmLabel="Install as Active Save"
        tone="amber"
        busy={activating}
        onCancel={() => setActivateModal(null)}
        onConfirm={confirmActivation}
      />

      <ConfirmModal
        open={Boolean(deleteUploadTarget)}
        title="Delete staged upload"
        message={
          deleteUploadTarget
            ? `Delete staged archive "${deleteUploadTarget.name || deleteUploadTarget.id}" from .manager/uploads/? Live saves in /factorio/saves/ are not touched.`
            : ''
        }
        confirmLabel="Delete staged upload"
        tone="danger"
        busy={deletingUpload}
        onCancel={() => setDeleteUploadTarget(null)}
        onConfirm={confirmDeleteUpload}
      />
    </div>
  );
}
