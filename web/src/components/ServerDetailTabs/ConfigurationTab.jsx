import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  FileJson,
  KeyRound,
  RefreshCw,
  Save,
  Trash2,
  Users,
  Wand2,
} from 'lucide-react';
import { apiJson, apiPostJson } from '../../api.js';
import { ConfirmModal } from '../ConfirmModal.jsx';
import { useToast } from '../Toast.jsx';
import {
  applyServerSettingsFieldToOverrides,
  exampleOverridesFor,
  extractServerSettingsForm,
  parsePlayerListLines,
} from '../../utils/format.js';

const TARGET_FILES = ['server-settings.json', 'map-gen-settings.json', 'map-settings.json'];

export function ConfigurationTab({ server, busyAction, actions }) {
  const { pushToast } = useToast();

  const [targetFile, setTargetFile] = useState('server-settings.json');
  const [currentOpen, setCurrentOpen] = useState(false);
  const [currentData, setCurrentData] = useState(null);
  const [currentLoading, setCurrentLoading] = useState(false);
  const [currentError, setCurrentError] = useState('');

  const [templates, setTemplates] = useState([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [savedOverrides, setSavedOverrides] = useState({});
  const [overridesText, setOverridesText] = useState('{}');
  const [previewData, setPreviewData] = useState(null);
  const [previewModalOpen, setPreviewModalOpen] = useState(false);
  const [deleteTemplateModal, setDeleteTemplateModal] = useState(null);
  const [deleteOverridesModal, setDeleteOverridesModal] = useState(false);

  const [credStatus, setCredStatus] = useState(null);
  const [gamePassword, setGamePassword] = useState('');
  const [clearGamePassword, setClearGamePassword] = useState(false);
  const [username, setUsername] = useState('');
  const [clearUsername, setClearUsername] = useState(false);
  const [token, setToken] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const [credConfirm, setCredConfirm] = useState(null);

  const [whitelistText, setWhitelistText] = useState('');
  const [adminlistText, setAdminlistText] = useState('');
  const [banlistText, setBanlistText] = useState('');
  const [plLoading, setPlLoading] = useState(false);
  const [plConfirm, setPlConfirm] = useState(null);

  const eligible = server.adopted && server.ownership?.status === 'verified' && !(server.drift?.length);

  const loadCurrent = useCallback(async (file = targetFile) => {
    if (!eligible) return;
    setCurrentLoading(true);
    setCurrentError('');
    try {
      const data = await apiJson(
        `/api/servers/${server.id}/config/current?targetFile=${encodeURIComponent(file)}`,
      );
      setCurrentData(data);
      if (file === 'server-settings.json') {
        setCredStatus(data.exists ? (data.credentialsStatus ?? null) : null);
      }
    } catch (err) {
      setCurrentError(err.message);
      setCurrentData(null);
    } finally {
      setCurrentLoading(false);
    }
  }, [eligible, server.id, targetFile]);

  const loadCredentialsStatus = useCallback(async () => {
    if (!eligible) return;
    try {
      const data = await apiJson(`/api/servers/${server.id}/config/current?targetFile=server-settings.json`);
      setCredStatus(data.exists ? (data.credentialsStatus ?? null) : null);
    } catch {
      setCredStatus('unknown');
    }
  }, [eligible, server.id]);

  const loadTemplatesAndOverrides = useCallback(async () => {
    if (!eligible) return;
    try {
      const [tplRes, ovRes] = await Promise.all([
        apiJson('/api/config/templates'),
        apiJson(`/api/servers/${server.id}/config/overrides`),
      ]);
      const list = tplRes.templates || [];
      const overridesMap = ovRes.overrides || {};
      setTemplates(list);
      setSavedOverrides(overridesMap);

      setSelectedTemplateId((prev) => {
        const nextId = prev && list.some((t) => t.id === prev)
          ? prev
          : (list.find((t) => t.targetFile === targetFile)?.id || list[0]?.id || '');
        const selected = list.find((t) => t.id === nextId);
        const saved = selected ? overridesMap[selected.targetFile] : null;
        setOverridesText(
          JSON.stringify(saved && selected && saved.templateId === selected.id ? saved.overrides : {}, null, 2),
        );
        return nextId;
      });
    } catch (err) {
      pushToast(`Unable to load templates/overrides: ${err.message}`, { tone: 'error' });
    }
  }, [eligible, server.id, targetFile, pushToast]);

  const loadPlayerLists = useCallback(async () => {
    if (!eligible) return;
    setPlLoading(true);
    try {
      const data = await apiJson(`/api/servers/${server.id}/config/player-lists`);
      setWhitelistText((data.whitelist?.entries || []).join('\n'));
      setAdminlistText((data.adminlist?.entries || []).join('\n'));
      setBanlistText((data.banlist?.entries || []).join('\n'));
    } catch (err) {
      pushToast(`Unable to load player lists: ${err.message}`, { tone: 'error' });
    } finally {
      setPlLoading(false);
    }
  }, [eligible, server.id, pushToast]);

  useEffect(() => {
    if (!eligible) return;
    loadTemplatesAndOverrides();
    loadPlayerLists();
  }, [eligible, loadTemplatesAndOverrides, loadPlayerLists]);

  useEffect(() => {
    if (!eligible) return;
    loadCurrent(targetFile);
    if (targetFile !== 'server-settings.json') {
      loadCredentialsStatus();
    }
  }, [eligible, targetFile, loadCurrent, loadCredentialsStatus]);

  function handleSelectTargetFile(nextFile) {
    setTargetFile(nextFile);
    setPreviewData(null);
    const matching = templates.find((t) => t.targetFile === nextFile);
    if (matching) {
      setSelectedTemplateId(matching.id);
      const saved = savedOverrides[matching.targetFile];
      setOverridesText(
        JSON.stringify(saved && saved.templateId === matching.id ? saved.overrides : {}, null, 2),
      );
    }
  }

  function handleSelectTemplate(nextId) {
    setSelectedTemplateId(nextId);
    setPreviewData(null);
    const selected = templates.find((t) => t.id === nextId);
    if (selected) {
      const saved = savedOverrides[selected.targetFile];
      setOverridesText(
        JSON.stringify(saved && saved.templateId === selected.id ? saved.overrides : {}, null, 2),
      );
      if (selected.targetFile !== targetFile) {
        setTargetFile(selected.targetFile);
      }
    }
  }

  const parsedOverrides = useMemo(() => {
    try {
      const parsed = JSON.parse(overridesText.trim() || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { valid: true, value: parsed };
      }
      return { valid: false, error: 'Overrides must be a JSON object.' };
    } catch (err) {
      return { valid: false, error: err.message };
    }
  }, [overridesText]);

  const friendlyForm = useMemo(() => {
    const live = targetFile === 'server-settings.json' ? currentData?.redactedContent : null;
    return extractServerSettingsForm(parsedOverrides.valid ? parsedOverrides.value : {}, live);
  }, [targetFile, currentData, parsedOverrides]);

  function updateFriendlyField(field, value) {
    const base = parsedOverrides.valid ? parsedOverrides.value : {};
    const next = applyServerSettingsFieldToOverrides(base, field, value);
    setOverridesText(JSON.stringify(next, null, 2));
    setPreviewData(null);
  }

  async function handleImportCurrentAsTemplate() {
    try {
      const data = await apiPostJson(`/api/servers/${server.id}/config/import-template`, { targetFile });
      const tplRes = await apiJson('/api/config/templates');
      const list = tplRes.templates || [];
      setTemplates(list);
      if (data.template?.id) {
        setSelectedTemplateId(data.template.id);
        const saved = savedOverrides[data.template.targetFile];
        setOverridesText(
          JSON.stringify(saved && saved.templateId === data.template.id ? saved.overrides : {}, null, 2),
        );
      }
      setPreviewData(null);
      const stripped = data.strippedSecretFields?.length
        ? ` Stripped secrets: ${data.strippedSecretFields.join(', ')}.`
        : '';
      pushToast(`Imported template "${data.template.name}".${stripped}`, { tone: 'success' });
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Import failed' });
    }
  }

  async function confirmDeleteTemplate() {
    if (!deleteTemplateModal) return;
    try {
      await apiJson(`/api/config/templates/${deleteTemplateModal.id}`, { method: 'DELETE' });
      pushToast(`Deleted template "${deleteTemplateModal.name}".`, { tone: 'success' });
      setDeleteTemplateModal(null);
      setPreviewData(null);
      await loadTemplatesAndOverrides();
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Delete failed' });
    }
  }

  async function handleSaveOverrides() {
    const selected = templates.find((t) => t.id === selectedTemplateId);
    if (!selected) {
      pushToast('Import and select a template first.', { tone: 'warning' });
      return;
    }
    if (!parsedOverrides.valid) {
      pushToast(`Invalid overrides JSON: ${parsedOverrides.error}`, { tone: 'error' });
      return;
    }
    try {
      const data = await apiPostJson(
        `/api/servers/${server.id}/config/overrides`,
        { targetFile: selected.targetFile, templateId: selected.id, overrides: parsedOverrides.value },
        { method: 'PUT' },
      );
      setSavedOverrides((prev) => ({ ...prev, [selected.targetFile]: data.override }));
      pushToast('Overrides saved (live server files were not modified).', { tone: 'success' });
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Save overrides failed' });
    }
  }

  async function confirmDeleteOverrides() {
    const selected = templates.find((t) => t.id === selectedTemplateId);
    const tf = selected ? selected.targetFile : targetFile;
    try {
      const data = await apiJson(
        `/api/servers/${server.id}/config/overrides?targetFile=${encodeURIComponent(tf)}`,
        { method: 'DELETE' },
      );
      setSavedOverrides(data.overrides || {});
      setOverridesText('{}');
      setPreviewData(null);
      setDeleteOverridesModal(false);
      pushToast(
        data.deleted ? `Deleted saved overrides for ${tf}.` : `No saved overrides existed for ${tf}.`,
        { tone: 'info' },
      );
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Delete overrides failed' });
    }
  }

  async function handlePreviewConfig() {
    if (!selectedTemplateId) {
      pushToast('Import and select a template first.', { tone: 'warning' });
      return;
    }
    if (!parsedOverrides.valid) {
      pushToast(`Invalid overrides JSON: ${parsedOverrides.error}`, { tone: 'error' });
      return;
    }
    try {
      const preview = await apiPostJson(`/api/servers/${server.id}/config/preview`, {
        templateId: selectedTemplateId,
        overrides: parsedOverrides.value,
      });
      setPreviewData({ preview, templateId: selectedTemplateId, overrides: parsedOverrides.value });
      setPreviewModalOpen(true);
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Configuration preview failed' });
    }
  }

  async function confirmApplyConfig() {
    if (!previewData) return;
    const { preview, templateId, overrides } = previewData;
    await actions.runOperation(server, 'apply-config', {
      token: preview.token,
      previewToken: preview.fingerprint,
      templateId,
      overrides,
      confirm: true,
    });
    setPreviewModalOpen(false);
    setPreviewData(null);
    await loadCurrent(targetFile);
  }

  function requestSaveCredentials() {
    const credentials = {};
    if (clearGamePassword) credentials.game_password = '';
    else if (gamePassword.length > 0) credentials.game_password = gamePassword;
    if (clearUsername) credentials.username = '';
    else if (username.length > 0) credentials.username = username;
    if (clearToken) credentials.token = '';
    else if (token.length > 0) credentials.token = token;

    const fields = Object.keys(credentials);
    if (fields.length === 0) {
      pushToast('Enter a new value or check Clear for at least one credential field.', { tone: 'warning' });
      return;
    }
    const entry = server.lifecycle?.credentials;
    if (!entry?.available) {
      pushToast(entry?.reason || 'Server must be stopped and verified before updating credentials.', { tone: 'error' });
      return;
    }
    setCredConfirm({ credentials, fields, token: entry.token });
  }

  async function confirmSaveCredentials() {
    if (!credConfirm) return;
    const { credentials, fields, token: opToken } = credConfirm;
    setGamePassword('');
    setClearGamePassword(false);
    setUsername('');
    setClearUsername(false);
    setToken('');
    setClearToken(false);
    setCredConfirm(null);
    await actions.runOperation(server, 'update-credentials', {
      token: opToken,
      confirm: true,
      credentials,
    });
    pushToast(`Credential update requested (${fields.join(', ')}).`, { tone: 'info' });
    await loadCredentialsStatus();
    if (targetFile === 'server-settings.json') await loadCurrent('server-settings.json');
  }

  function requestSavePlayerLists() {
    const entry = server.lifecycle?.playerLists;
    if (!entry?.available) {
      pushToast(entry?.reason || 'Server must be stopped and verified before updating player lists.', { tone: 'error' });
      return;
    }
    const whitelist = parsePlayerListLines(whitelistText);
    const adminlist = parsePlayerListLines(adminlistText);
    const banlist = parsePlayerListLines(banlistText);
    setPlConfirm({ whitelist, adminlist, banlist, token: entry.token });
  }

  async function confirmSavePlayerLists() {
    if (!plConfirm) return;
    const { whitelist, adminlist, banlist, token: opToken } = plConfirm;
    setPlConfirm(null);
    await actions.runOperation(server, 'update-player-lists', {
      token: opToken,
      confirm: true,
      whitelist,
      adminlist,
      banlist,
    });
    await loadPlayerLists();
  }

  if (!eligible) {
    return (
      <div className="card p-6 text-sm text-amber-200">
        Configuration editing requires an adopted, ownership-verified, undrifted server.
      </div>
    );
  }

  const selectedTemplate = templates.find((t) => t.id === selectedTemplateId) || null;
  const previewDiffText = previewData
    ? [
      `Target: ${previewData.preview.targetFile} (${previewData.preview.fileExisted ? 'updating existing file' : 'creating new file'})`,
      `Template: ${previewData.preview.templateName} (Factorio ${previewData.preview.factorioVersion})`,
      `Preserved secrets (redacted): ${previewData.preview.preservedSecretFields.join(', ') || 'none'}`,
      `Preserved files: ${previewData.preview.preservedConfigFiles.join(', ') || 'none'}`,
      '',
      ...(previewData.preview.changes.length
        ? previewData.preview.changes.map((c) => c.change === 'added'
          ? `+ ${c.path}: ${JSON.stringify(c.after)}`
          : c.change === 'removed'
            ? `- ${c.path}: ${JSON.stringify(c.before)}`
            : `~ ${c.path}: ${JSON.stringify(c.before)} -> ${JSON.stringify(c.after)}`)
        : ['(no non-secret field changes)']),
    ].join('\n')
    : '';

  const badgeForCred = (key) => {
    if (credStatus === 'unknown') return <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400">unknown</span>;
    const isSet = Boolean(credStatus && credStatus[key]);
    return isSet
      ? <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-300">set</span>
      : <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400">not set</span>;
  };

  return (
    <div className="space-y-6">
      {/* Target file tabs & live file viewer */}
      <div className="card space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2a3441] pb-3">
          <div className="flex flex-wrap gap-1.5">
            {TARGET_FILES.map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => handleSelectTargetFile(tf)}
                className={`rounded-lg px-3 py-1.5 font-mono text-xs font-medium transition ${
                  targetFile === tf
                    ? 'bg-amber-500 text-slate-950'
                    : 'bg-[#0f1419] text-slate-300 hover:bg-[#1e2631]'
                }`}
              >
                {tf}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => loadCurrent(targetFile)} disabled={currentLoading} className="btn-secondary btn-sm">
              <RefreshCw className={`h-3.5 w-3.5 ${currentLoading ? 'animate-spin' : ''}`} />
              Refresh live file
            </button>
            <button
              type="button"
              disabled={!currentData?.exists}
              onClick={handleImportCurrentAsTemplate}
              className="btn-primary btn-sm"
            >
              <Download className="h-3.5 w-3.5" />
              Import current file as template
            </button>
          </div>
        </div>

        {/* Collapsible Live File Viewer */}
        <div className="rounded-xl border border-[#2a3441] bg-[#0f1419]/60">
          <button
            type="button"
            onClick={() => setCurrentOpen((o) => !o)}
            className="flex w-full items-center justify-between px-4 py-2.5 text-left text-xs font-medium text-slate-300 hover:text-amber-300"
          >
            <span className="flex items-center gap-2">
              {currentOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
              <span>Current server {targetFile} (secrets redacted)</span>
            </span>
            {currentData?.exists && (
              <span className="font-mono text-[11px] text-slate-400">
                sha256 {currentData.sha256.slice(0, 12)}
              </span>
            )}
          </button>
          {currentOpen && (
            <div className="border-t border-[#2a3441] p-4">
              {currentError ? (
                <p className="text-xs text-red-300">{currentError}</p>
              ) : currentLoading ? (
                <p className="text-xs text-slate-400">Loading {targetFile}...</p>
              ) : !currentData?.exists ? (
                <p className="text-xs text-slate-400">{targetFile} does not exist yet on this server.</p>
              ) : (
                <>
                  {currentData.redactedSecretFields?.length > 0 && (
                    <p className="mb-2 text-xs text-amber-300">
                      Redacted secret fields: {currentData.redactedSecretFields.join(', ')}
                    </p>
                  )}
                  <pre className="max-h-64 overflow-auto rounded-lg bg-[#0f1419] p-3 font-mono text-xs text-slate-300">
                    {JSON.stringify(currentData.redactedContent, null, 2)}
                  </pre>
                </>
              )}
            </div>
          )}
        </div>

        {/* Template Selector */}
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[240px] flex-1">
            <label htmlFor="cfg-template-select" className="mb-1 block text-xs font-medium text-slate-400">
              Base Configuration Template
            </label>
            <select
              id="cfg-template-select"
              value={selectedTemplateId}
              onChange={(e) => handleSelectTemplate(e.target.value)}
              className="input-field"
            >
              {templates.length === 0 && <option value="">No templates imported yet</option>}
              {templates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name} ({tpl.targetFile}, v{tpl.factorioVersion})
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            disabled={!selectedTemplate}
            onClick={() => setDeleteTemplateModal(selectedTemplate)}
            className="btn-danger btn-sm"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete template
          </button>
        </div>

        {/* Friendly Form Editor for server-settings.json */}
        {targetFile === 'server-settings.json' && (
          <div className="rounded-xl border border-[#2a3441] bg-[#0f1419]/50 p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-amber-400">
                Friendly Settings Editor (syncs with JSON Overrides below)
              </h4>
              {!parsedOverrides.valid && (
                <span className="text-xs text-red-400">Overrides JSON has syntax errors</span>
              )}
            </div>

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <label htmlFor="fs-name" className="mb-1 block text-xs text-slate-400">Server Name</label>
                <input
                  id="fs-name"
                  type="text"
                  value={friendlyForm.name}
                  onChange={(e) => updateFriendlyField('name', e.target.value)}
                  className="input-field"
                />
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="fs-desc" className="mb-1 block text-xs text-slate-400">Description</label>
                <input
                  id="fs-desc"
                  type="text"
                  value={friendlyForm.description}
                  onChange={(e) => updateFriendlyField('description', e.target.value)}
                  className="input-field"
                />
              </div>
              <div>
                <label htmlFor="fs-max-players" className="mb-1 block text-xs text-slate-400">Max Players (0 = unlimited)</label>
                <input
                  id="fs-max-players"
                  type="number"
                  min="0"
                  value={friendlyForm.max_players}
                  onChange={(e) => updateFriendlyField('max_players', Math.max(0, Number(e.target.value) || 0))}
                  className="input-field"
                />
              </div>
              <div>
                <label htmlFor="fs-autosave-int" className="mb-1 block text-xs text-slate-400">Autosave Interval (minutes)</label>
                <input
                  id="fs-autosave-int"
                  type="number"
                  min="1"
                  value={friendlyForm.autosave_interval}
                  onChange={(e) => updateFriendlyField('autosave_interval', Math.max(1, Number(e.target.value) || 1))}
                  className="input-field"
                />
              </div>
              <div>
                <label htmlFor="fs-autosave-slots" className="mb-1 block text-xs text-slate-400">Autosave Slots</label>
                <input
                  id="fs-autosave-slots"
                  type="number"
                  min="1"
                  value={friendlyForm.autosave_slots}
                  onChange={(e) => updateFriendlyField('autosave_slots', Math.max(1, Number(e.target.value) || 1))}
                  className="input-field"
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-5 pt-1 text-xs text-slate-300">
              <label className="inline-flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={friendlyForm.publicVisible}
                  onChange={(e) => updateFriendlyField('publicVisible', e.target.checked)}
                  className="h-4 w-4 rounded border-[#2a3441] bg-[#0f1419] text-amber-500"
                />
                <span>Public listing (visibility.public)</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={friendlyForm.lanVisible}
                  onChange={(e) => updateFriendlyField('lanVisible', e.target.checked)}
                  className="h-4 w-4 rounded border-[#2a3441] bg-[#0f1419] text-amber-500"
                />
                <span>LAN listing (visibility.lan)</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={friendlyForm.auto_pause}
                  onChange={(e) => updateFriendlyField('auto_pause', e.target.checked)}
                  className="h-4 w-4 rounded border-[#2a3441] bg-[#0f1419] text-amber-500"
                />
                <span>Auto-pause when empty</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={friendlyForm.require_user_verification}
                  onChange={(e) => updateFriendlyField('require_user_verification', e.target.checked)}
                  className="h-4 w-4 rounded border-[#2a3441] bg-[#0f1419] text-amber-500"
                />
                <span>Require user verification</span>
              </label>
            </div>
          </div>
        )}

        {/* Raw JSON Overrides Editor */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="cfg-overrides-json" className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
              <FileJson className="h-4 w-4 text-amber-400" />
              <span>Per-Server JSON Overrides</span>
            </label>
            <button
              type="button"
              onClick={() => {
                const tf = selectedTemplate ? selectedTemplate.targetFile : targetFile;
                setOverridesText(JSON.stringify(exampleOverridesFor(tf), null, 2));
                setPreviewData(null);
              }}
              className="btn-ghost btn-sm"
            >
              <Wand2 className="h-3.5 w-3.5" />
              Insert example
            </button>
          </div>
          <textarea
            id="cfg-overrides-json"
            rows={7}
            value={overridesText}
            onChange={(e) => {
              setOverridesText(e.target.value);
              setPreviewData(null);
            }}
            className="input-field font-mono text-xs"
          />
          {!parsedOverrides.valid && (
            <p className="text-xs text-red-400">{parsedOverrides.error}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#2a3441] pt-4">
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={handleSaveOverrides} className="btn-secondary btn-sm">
              <Save className="h-3.5 w-3.5" />
              Save overrides
            </button>
            <button type="button" onClick={() => setDeleteOverridesModal(true)} className="btn-danger btn-sm">
              <Trash2 className="h-3.5 w-3.5" />
              Delete saved overrides
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={handlePreviewConfig} disabled={!selectedTemplateId} className="btn-secondary">
              <Eye className="h-4 w-4" />
              Preview redacted diff
            </button>
            <button
              type="button"
              disabled={!previewData || busyAction}
              onClick={() => setPreviewModalOpen(true)}
              className="btn-primary"
            >
              Apply configuration (with backup)
            </button>
          </div>
        </div>
      </div>

      {/* Write-Only Server Credentials */}
      <div className="card space-y-4 p-5">
        <div className="flex items-center gap-2 border-b border-[#2a3441] pb-3">
          <KeyRound className="h-4 w-4 text-amber-400" />
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Server Credentials (Write-Only)</h3>
            <p className="text-xs text-slate-400">
              Update <code className="text-slate-300">game_password</code>, <code className="text-slate-300">username</code>, or{' '}
              <code className="text-slate-300">token</code> in <code className="text-slate-300">server-settings.json</code> without exposing current secret values.
            </p>
          </div>
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          <div className="space-y-2 rounded-lg border border-[#2a3441] bg-[#0f1419]/60 p-3.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="cred-pw" className="font-medium text-slate-300">Game Password</label>
              {badgeForCred('game_password')}
            </div>
            <input
              id="cred-pw"
              type="password"
              autoComplete="new-password"
              value={gamePassword}
              disabled={clearGamePassword}
              onChange={(e) => setGamePassword(e.target.value)}
              placeholder="Leave blank to keep"
              className="input-field"
            />
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-400">
              <input
                type="checkbox"
                checked={clearGamePassword}
                onChange={(e) => setClearGamePassword(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-[#2a3441] bg-[#0f1419] text-amber-500"
              />
              <span>Clear game password</span>
            </label>
          </div>

          <div className="space-y-2 rounded-lg border border-[#2a3441] bg-[#0f1419]/60 p-3.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="cred-user" className="font-medium text-slate-300">Factorio.com Username</label>
              {badgeForCred('username')}
            </div>
            <input
              id="cred-user"
              type="text"
              autoComplete="off"
              value={username}
              disabled={clearUsername}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Leave blank to keep"
              className="input-field"
            />
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-400">
              <input
                type="checkbox"
                checked={clearUsername}
                onChange={(e) => setClearUsername(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-[#2a3441] bg-[#0f1419] text-amber-500"
              />
              <span>Clear username</span>
            </label>
          </div>

          <div className="space-y-2 rounded-lg border border-[#2a3441] bg-[#0f1419]/60 p-3.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="cred-tok" className="font-medium text-slate-300">Factorio.com Token</label>
              {badgeForCred('token')}
            </div>
            <input
              id="cred-tok"
              type="password"
              autoComplete="new-password"
              value={token}
              disabled={clearToken}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Leave blank to keep"
              className="input-field"
            />
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-400">
              <input
                type="checkbox"
                checked={clearToken}
                onChange={(e) => setClearToken(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-[#2a3441] bg-[#0f1419] text-amber-500"
              />
              <span>Clear token</span>
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-amber-300/90">
            {!server.lifecycle?.credentials?.available ? server.lifecycle?.credentials?.reason : ''}
          </span>
          <button
            type="button"
            disabled={busyAction || !server.lifecycle?.credentials?.available}
            onClick={requestSaveCredentials}
            className="btn-primary"
          >
            Save credentials (with backup)
          </button>
        </div>
      </div>

      {/* Player Lists */}
      <div className="card space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2a3441] pb-3">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-amber-400" />
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Player Lists</h3>
              <p className="text-xs text-slate-400">
                One Factorio username per line. Saved with a protected backup while stopped.
              </p>
            </div>
          </div>
          <button type="button" onClick={loadPlayerLists} disabled={plLoading} className="btn-secondary btn-sm">
            <RefreshCw className={`h-3.5 w-3.5 ${plLoading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          <div>
            <label htmlFor="pl-whitelist" className="mb-1 block text-xs text-slate-400">
              Whitelist (<code>server-whitelist.json</code>)
            </label>
            <textarea
              id="pl-whitelist"
              rows={5}
              value={whitelistText}
              onChange={(e) => setWhitelistText(e.target.value)}
              placeholder={'alice\nbob'}
              className="input-field font-mono text-xs"
            />
          </div>
          <div>
            <label htmlFor="pl-admins" className="mb-1 block text-xs text-slate-400">
              Admins (<code>server-adminlist.json</code>)
            </label>
            <textarea
              id="pl-admins"
              rows={5}
              value={adminlistText}
              onChange={(e) => setAdminlistText(e.target.value)}
              placeholder={'alice\nbob'}
              className="input-field font-mono text-xs"
            />
          </div>
          <div>
            <label htmlFor="pl-bans" className="mb-1 block text-xs text-slate-400">
              Banlist (<code>server-banlist.json</code>)
            </label>
            <textarea
              id="pl-bans"
              rows={5}
              value={banlistText}
              onChange={(e) => setBanlistText(e.target.value)}
              placeholder="griefer"
              className="input-field font-mono text-xs"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-amber-300/90">
            {!server.lifecycle?.playerLists?.available ? server.lifecycle?.playerLists?.reason : ''}
          </span>
          <button
            type="button"
            disabled={busyAction || !server.lifecycle?.playerLists?.available}
            onClick={requestSavePlayerLists}
            className="btn-primary"
          >
            Save player lists (with backup)
          </button>
        </div>
      </div>

      {/* Modals */}
      <ConfirmModal
        open={previewModalOpen && Boolean(previewData)}
        title="Preview & Apply Configuration"
        message={
          previewData
            ? `Apply template "${previewData.preview.templateName}" to ${previewData.preview.targetFile} on ${server.name}?\n\n${previewData.preview.changes.length} field change(s). Existing live secrets, server-id.json, rconpw, and player lists are preserved untouched.\nA protected pre-change backup and explicit rollback path will be created.`
            : ''
        }
        details={previewDiffText}
        confirmLabel="Apply with backup"
        busy={busyAction}
        onCancel={() => setPreviewModalOpen(false)}
        onConfirm={confirmApplyConfig}
      />

      <ConfirmModal
        open={Boolean(deleteTemplateModal)}
        title="Delete template"
        message={
          deleteTemplateModal
            ? `Delete template "${deleteTemplateModal.name}"? Any saved per-server overrides referencing this template will also be removed (live server files are untouched).`
            : ''
        }
        confirmLabel="Delete template"
        tone="danger"
        onCancel={() => setDeleteTemplateModal(null)}
        onConfirm={confirmDeleteTemplate}
      />

      <ConfirmModal
        open={deleteOverridesModal}
        title="Delete saved overrides"
        message={`Delete saved per-server overrides for ${selectedTemplate?.targetFile || targetFile} on ${server.name}? Live server files are not modified.`}
        confirmLabel="Delete overrides"
        tone="danger"
        onCancel={() => setDeleteOverridesModal(false)}
        onConfirm={confirmDeleteOverrides}
      />

      <ConfirmModal
        open={Boolean(credConfirm)}
        title="Update server credentials"
        message={
          credConfirm
            ? `Update credentials (${credConfirm.fields.join(', ')}) in server-settings.json on ${server.name}?\n\nA protected pre-change backup and explicit rollback path will be created. The server remains stopped.`
            : ''
        }
        confirmLabel="Save credentials"
        busy={busyAction}
        onCancel={() => setCredConfirm(null)}
        onConfirm={confirmSaveCredentials}
      />

      <ConfirmModal
        open={Boolean(plConfirm)}
        title="Save player lists"
        message={
          plConfirm
            ? `Save player lists on ${server.name}?\n\nWhitelist: ${plConfirm.whitelist.length} user(s)\nAdmins: ${plConfirm.adminlist.length} user(s)\nBanlist: ${plConfirm.banlist.length} user(s)\n\nA protected pre-change backup and explicit rollback path will be created. The server remains stopped.`
            : ''
        }
        confirmLabel="Save player lists"
        busy={busyAction}
        onCancel={() => setPlConfirm(null)}
        onConfirm={confirmSavePlayerLists}
      />
    </div>
  );
}
