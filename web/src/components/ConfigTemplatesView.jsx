import React, { useCallback, useEffect, useState } from 'react';
import { FileCode2, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { apiJson, apiPostJson } from '../api.js';
import { ConfirmModal } from './ConfirmModal.jsx';
import { useToast } from './Toast.jsx';
import { formatLocalTime } from '../utils/format.js';

export function ConfigTemplatesView() {
  const { pushToast } = useToast();
  const [templates, setTemplates] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [name, setName] = useState('');
  const [targetFile, setTargetFile] = useState('server-settings.json');
  const [factorioVersion, setFactorioVersion] = useState('');
  const [imageId, setImageId] = useState('');
  const [rawContent, setRawContent] = useState('');
  const [importing, setImporting] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);

  const loadTemplates = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiJson('/api/config/templates');
      setTemplates(data.templates || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadTemplates();
  }, [loadTemplates]);

  async function handleImport(event) {
    event.preventDefault();
    let content;
    try {
      content = JSON.parse(rawContent.trim());
    } catch (err) {
      pushToast(`Invalid template JSON: ${err.message}`, { tone: 'error', title: 'JSON parse error' });
      return;
    }

    setImporting(true);
    try {
      const data = await apiPostJson('/api/config/templates', {
        name: name.trim(),
        targetFile,
        factorioVersion: factorioVersion.trim(),
        imageId: imageId.trim() || null,
        content,
      });
      pushToast(`Imported template "${data.template.name}".`, { tone: 'success' });
      setName('');
      setRawContent('');
      await loadTemplates();
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Template import failed' });
    } finally {
      setImporting(false);
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await apiJson(`/api/config/templates/${deleteTarget.id}`, { method: 'DELETE' });
      pushToast(`Deleted template "${deleteTarget.name}".`, { tone: 'success' });
      setDeleteTarget(null);
      await loadTemplates();
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Delete failed' });
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-slate-100">Configuration Templates</h2>
          <p className="mt-1 text-sm text-slate-400">
            Import complete, version-compatible templates for <code className="text-amber-300">server-settings.json</code>,{' '}
            <code className="text-amber-300">map-gen-settings.json</code>, or{' '}
            <code className="text-amber-300">map-settings.json</code>. Secret fields must be empty on import; live secrets,{' '}
            <code className="text-slate-300">server-id.json</code>, <code className="text-slate-300">rconpw</code>, and player lists are always preserved.
          </p>
        </div>
        <button type="button" onClick={loadTemplates} disabled={loading} className="btn-secondary">
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      <form onSubmit={handleImport} className="card space-y-4 p-5">
        <div className="flex items-center gap-2 border-b border-[#2a3441] pb-3">
          <Plus className="h-4 w-4 text-amber-400" />
          <h3 className="text-sm font-semibold text-slate-100">Import New Template</h3>
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label htmlFor="tpl-name" className="mb-1 block text-xs font-medium text-slate-400">Template Name</label>
            <input
              id="tpl-name"
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Standard 2.1.24 server"
              className="input-field"
            />
          </div>
          <div>
            <label htmlFor="tpl-target" className="mb-1 block text-xs font-medium text-slate-400">Target File</label>
            <select
              id="tpl-target"
              value={targetFile}
              onChange={(e) => setTargetFile(e.target.value)}
              className="input-field"
            >
              <option value="server-settings.json">server-settings.json</option>
              <option value="map-gen-settings.json">map-gen-settings.json</option>
              <option value="map-settings.json">map-settings.json</option>
            </select>
          </div>
          <div>
            <label htmlFor="tpl-version" className="mb-1 block text-xs font-medium text-slate-400">Factorio Version</label>
            <input
              id="tpl-version"
              type="text"
              required
              value={factorioVersion}
              onChange={(e) => setFactorioVersion(e.target.value)}
              placeholder="2.1.24"
              className="input-field"
            />
          </div>
          <div>
            <label htmlFor="tpl-image-id" className="mb-1 block text-xs font-medium text-slate-400">Image ID (optional)</label>
            <input
              id="tpl-image-id"
              type="text"
              value={imageId}
              onChange={(e) => setImageId(e.target.value)}
              placeholder="sha256:..."
              className="input-field font-mono text-xs"
            />
          </div>
        </div>

        <div>
          <label htmlFor="tpl-content" className="mb-1 block text-xs font-medium text-slate-400">
            Complete Template JSON
          </label>
          <textarea
            id="tpl-content"
            rows={7}
            required
            value={rawContent}
            onChange={(e) => setRawContent(e.target.value)}
            placeholder='{"name": "My Server", ...}'
            className="input-field font-mono text-xs"
          />
        </div>

        <div className="flex justify-end">
          <button type="submit" disabled={importing} className="btn-primary">
            <Plus className="h-4 w-4" />
            {importing ? 'Importing...' : 'Import Template'}
          </button>
        </div>
      </form>

      <div className="card overflow-hidden">
        <div className="flex items-center justify-between border-b border-[#2a3441] px-5 py-3.5">
          <h3 className="text-sm font-semibold text-slate-100">
            Imported Templates ({templates.length})
          </h3>
        </div>

        {error && (
          <div className="m-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300">
            {error}
          </div>
        )}

        {loading && templates.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">Loading templates...</div>
        ) : templates.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">
            No templates imported yet. Import one above or from a server&apos;s Configuration tab.
          </div>
        ) : (
          <div className="divide-y divide-[#2a3441]">
            {templates.map((tpl) => (
              <div key={tpl.id} className="flex flex-wrap items-center justify-between gap-4 px-5 py-4 hover:bg-[#1e2631]/50">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <FileCode2 className="h-4 w-4 text-amber-400" />
                    <span className="font-medium text-slate-100">{tpl.name}</span>
                    <span className="rounded-md border border-[#2a3441] bg-[#0f1419] px-2 py-0.5 font-mono text-xs text-amber-300">
                      {tpl.targetFile}
                    </span>
                    <span className="rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-xs text-sky-300">
                      v{tpl.factorioVersion}
                    </span>
                    {tpl.imageId && (
                      <span className="rounded-md border border-slate-600/40 bg-slate-800 px-2 py-0.5 font-mono text-xs text-slate-300">
                        pinned {tpl.imageId.slice(0, 19)}…
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-400">
                    ID: <span className="font-mono">{tpl.id}</span>
                    {tpl.createdAt && ` · Imported ${formatLocalTime(tpl.createdAt)}`}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setDeleteTarget(tpl)}
                  className="btn-danger btn-sm"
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
        title="Delete configuration template"
        message={
          deleteTarget
            ? `Delete template "${deleteTarget.name}"? Any saved per-server overrides referencing this template will also be removed (live server files are untouched).`
            : ''
        }
        confirmLabel="Delete template"
        tone="danger"
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
      />
    </div>
  );
}
