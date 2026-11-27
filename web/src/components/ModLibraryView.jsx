import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Blocks, Package, RefreshCw, Search, Trash2, Upload } from 'lucide-react';
import { apiJson, uploadModZip } from '../api.js';
import { ConfirmModal } from './ConfirmModal.jsx';
import { useToast } from './Toast.jsx';
import { formatBytes, formatLocalTime } from '../utils/format.js';

export function ModLibraryView() {
  const { pushToast } = useToast();
  const [mods, setMods] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [query, setQuery] = useState('');
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const fileInputRef = useRef(null);

  const loadMods = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiJson('/api/mods');
      setMods(data.mods || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadMods();
  }, [loadMods]);

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    setUploading(true);
    try {
      for (const file of files) {
        if (!/\.zip$/i.test(file.name)) {
          pushToast(`Skipped "${file.name}": only .zip mod archives are accepted.`, { tone: 'error' });
          continue;
        }
        const res = await uploadModZip(file);
        const mod = res.mod;
        const modWarnings = res.warnings?.length ? res.warnings : (mod.warnings || []);
        if (modWarnings.length > 0) {
          pushToast(
            `${mod.title} (${mod.name} v${mod.version}) ${res.deduplicated ? 'is already in the library, with' : 'was uploaded with'} config warnings — it may not load cleanly in Factorio: ${modWarnings.join(' ')}`,
            {
              tone: 'warning',
              title: res.deduplicated ? 'Already in library (with config warnings)' : 'Uploaded with config warnings',
              duration: 9000,
            },
          );
        } else {
          pushToast(
            res.deduplicated
              ? `${mod.title} (${mod.name} v${mod.version}) is already in the library (identical SHA-256).`
              : `Uploaded ${mod.title} (${mod.name} v${mod.version}) to mod library.`,
            { tone: 'success' },
          );
        }
      }
      await loadMods();
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Mod upload failed' });
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await apiJson(
        `/api/mods/${encodeURIComponent(deleteTarget.name)}/${encodeURIComponent(deleteTarget.version)}`,
        { method: 'DELETE' },
      );
      pushToast(`Deleted ${deleteTarget.name} v${deleteTarget.version} from mod library.`, { tone: 'success' });
      setDeleteTarget(null);
      await loadMods();
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Delete failed' });
    } finally {
      setDeleting(false);
    }
  }

  const filteredMods = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return mods;
    return mods.filter((mod) => (
      mod.name.toLowerCase().includes(q)
      || (mod.title || '').toLowerCase().includes(q)
      || (mod.author || '').toLowerCase().includes(q)
      || mod.version.toLowerCase().includes(q)
    ));
  }, [mods, query]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-slate-100">Shared Mod Library</h2>
          <p className="mt-1 text-sm text-slate-400">
            Upload Factorio mod <code className="text-amber-300">.zip</code> archives into{' '}
            <code className="text-slate-300">.manager/mods-library/</code>. Archives are structurally validated and{' '}
            <code className="text-slate-300">info.json</code> is parsed safely without disk extraction before deployment to servers.
          </p>
        </div>
        <button type="button" onClick={loadMods} disabled={loading} className="btn-secondary">
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {/* Upload Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragActive(false);
          if (!uploading) handleFiles(e.dataTransfer.files);
        }}
        className={`card flex flex-col items-center justify-center gap-3 border-2 border-dashed p-8 text-center transition ${
          dragActive
            ? 'border-amber-400 bg-amber-500/10'
            : 'border-[#2a3441] bg-[#161c24] hover:border-slate-500'
        }`}
      >
        <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-amber-500/30 bg-amber-500/15 text-amber-400">
          <Upload className="h-5 w-5" />
        </div>
        <div className="space-y-1">
          <p className="text-sm font-medium text-slate-100">
            {uploading ? 'Validating & storing mod archive...' : 'Drop Factorio mod .zip archive(s) here'}
          </p>
          <p className="text-xs text-slate-400">
            Up to 256 MiB per archive · Must contain <code className="font-mono">&lt;modFolder&gt;/info.json</code> · Duplicate SHA-256 uploads deduplicate safely
          </p>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept=".zip,application/zip"
          multiple
          disabled={uploading}
          onChange={(e) => handleFiles(e.target.files)}
          className="hidden"
        />
        <button
          type="button"
          disabled={uploading}
          onClick={() => fileInputRef.current?.click()}
          className="btn-primary btn-sm"
        >
          <Upload className="h-3.5 w-3.5" />
          {uploading ? 'Uploading...' : 'Select .zip file(s)'}
        </button>
      </div>

      {/* Library List */}
      <div className="card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2a3441] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Blocks className="h-4 w-4 text-amber-400" />
            <h3 className="text-sm font-semibold text-slate-100">
              Library Archives ({filteredMods.length}{filteredMods.length !== mods.length ? ` of ${mods.length}` : ''})
            </h3>
          </div>
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter by name, title, author..."
              className="input-field py-1.5 pl-8 text-xs"
            />
          </div>
        </div>

        {error && (
          <div className="m-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300">
            {error}
          </div>
        )}

        {loading && mods.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">Loading mod library...</div>
        ) : filteredMods.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">
            {mods.length === 0
              ? 'No mods uploaded to the shared library yet.'
              : 'No library mods match your filter.'}
          </div>
        ) : (
          <div className="divide-y divide-[#2a3441]">
            {filteredMods.map((mod) => (
              <div
                key={`${mod.name}:${mod.version}`}
                className="flex flex-wrap items-start justify-between gap-4 px-5 py-4 hover:bg-[#1e2631]/40"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Package className="h-4 w-4 shrink-0 text-amber-400" />
                    <span className="font-semibold text-slate-100">{mod.title}</span>
                    <span className="rounded-md border border-[#2a3441] bg-[#0f1419] px-2 py-0.5 font-mono text-xs text-amber-300">
                      {mod.name} v{mod.version}
                    </span>
                    {mod.factorio_version ? (
                      <span className="rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-xs text-sky-300">
                        Factorio {mod.factorio_version}
                      </span>
                    ) : (
                      <span className="rounded-md border border-slate-600/40 bg-slate-800 px-2 py-0.5 text-xs text-slate-400">
                        factorio_version unspecified
                      </span>
                    )}
                    {mod.warnings?.length > 0 && (
                      <span
                        title={mod.warnings.join('\n')}
                        className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300"
                      >
                        <AlertTriangle className="h-3 w-3" />
                        Config warning
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
                    {mod.author && <span>Author: <span className="text-slate-300">{mod.author}</span></span>}
                    <span>File: <span className="font-mono text-slate-300">{mod.filename}</span></span>
                    <span>Size: <span className="text-slate-300">{formatBytes(mod.size)}</span></span>
                    <span title={mod.sha256}>
                      SHA-256: <span className="font-mono text-slate-300">{mod.sha256.slice(0, 16)}…</span>
                    </span>
                    {mod.uploadedAt && <span>Uploaded {formatLocalTime(mod.uploadedAt)}</span>}
                  </div>

                  {mod.warnings?.length > 0 && (
                    <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                      <div className="font-medium text-amber-300">
                        This mod may not work properly in Factorio due to non-standard config:
                      </div>
                      <ul className="mt-1 list-disc space-y-0.5 pl-4">
                        {mod.warnings.map((w, idx) => (
                          <li key={idx}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {mod.dependencies?.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <span className="text-[11px] text-slate-500">Dependencies:</span>
                      {mod.dependencies.map((dep) => (
                        <span
                          key={dep}
                          className="rounded border border-[#2a3441] bg-[#0f1419] px-1.5 py-0.5 font-mono text-[11px] text-slate-300"
                        >
                          {dep}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setDeleteTarget(mod)}
                  className="btn-danger btn-sm shrink-0"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title="Delete mod from shared library"
        message={
          deleteTarget
            ? `Delete "${deleteTarget.title}" (${deleteTarget.filename}) from .manager/mods-library/? Servers that already deployed this mod keep their own copy in /factorio/mods/.`
            : ''
        }
        confirmLabel="Delete mod"
        tone="danger"
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
      />
    </div>
  );
}
