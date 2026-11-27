import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  KeyRound,
  RefreshCw,
  Save,
  Trash2,
  Users,
} from 'lucide-react';
import { apiJson, apiPostJson } from '../../api.js';
import { ConfigVisualEditor } from '../ConfigVisualEditor.jsx';
import { ConfirmModal } from '../ConfirmModal.jsx';
import { useToast } from '../Toast.jsx';
import { computeSparseOverrides } from '../../utils/configDiff.js';
import { parsePlayerListLines } from '../../utils/format.js';

const TARGET_FILES = ['server-settings.json', 'map-gen-settings.json', 'map-settings.json'];
const DEFAULTS_BASELINE_ID = '__defaults__';

export function ConfigurationTab({ server, busyAction, actions, wideMode = false }) {
  const { pushToast } = useToast();

  const [targetFile, setTargetFile] = useState('server-settings.json');
  const [currentOpen, setCurrentOpen] = useState(false);
  const [currentData, setCurrentData] = useState(null);
  const [currentLoading, setCurrentLoading] = useState(false);
  const [currentError, setCurrentError] = useState('');

  const [defaultsByFile, setDefaultsByFile] = useState({});
  const [defaultsLoading, setDefaultsLoading] = useState(false);

  const [templates, setTemplates] = useState([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState(DEFAULTS_BASELINE_ID);
  const [savedOverrides, setSavedOverrides] = useState({});
  const [overridesObj, setOverridesObj] = useState({});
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
  const defaultsCacheRef = useRef(defaultsByFile);
  defaultsCacheRef.current = defaultsByFile;

  const computeInitialOverrides = useCallback((file, tplId, current, defInfo, overridesMap, tplList) => {
    const saved = overridesMap[file];
    const desiredId = tplId === DEFAULTS_BASELINE_ID ? null : tplId;
    if (saved && saved.templateId === desiredId) {
      return saved.overrides || {};
    }
    if (desiredId === null && current?.exists && current.content) {
      const base = defInfo?.defaults || {};
      return computeSparseOverrides(base, current.content);
    }
    if (desiredId) {
      const tpl = tplList.find((t) => t.id === desiredId);
      if (tpl && current?.exists && current.content) {
        return {};
      }
    }
    return {};
  }, []);

  const loadDefaultsAndCurrent = useCallback(async (file = targetFile, { forceDefaults = false } = {}) => {
    if (!eligible) return { current: null, defInfo: null };
    setCurrentLoading(true);
    setCurrentError('');
    const needDefaults = forceDefaults || !defaultsCacheRef.current[file];
    if (needDefaults) setDefaultsLoading(true);

    try {
      const [currentRes, defaultsRes] = await Promise.all([
        apiJson(`/api/servers/${server.id}/config/current?targetFile=${encodeURIComponent(file)}`),
        needDefaults
          ? apiJson(`/api/servers/${server.id}/config/defaults?targetFile=${encodeURIComponent(file)}`).catch(() => null)
          : Promise.resolve(defaultsCacheRef.current[file]),
      ]);
      setCurrentData(currentRes);
      if (file === 'server-settings.json') {
        setCredStatus(currentRes.exists ? (currentRes.credentialsStatus ?? null) : null);
      }
      if (defaultsRes) {
        setDefaultsByFile((prev) => ({ ...prev, [file]: defaultsRes }));
      }
      return { current: currentRes, defInfo: defaultsRes };
    } catch (err) {
      setCurrentError(err.message);
      setCurrentData(null);
      return { current: null, defInfo: defaultsCacheRef.current[file] || null };
    } finally {
      setCurrentLoading(false);
      setDefaultsLoading(false);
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

  const loadAllForTarget = useCallback(async (file = targetFile, { forceDefaults = false } = {}) => {
    if (!eligible) return;
    try {
      const [tplRes, ovRes, loaded] = await Promise.all([
        apiJson('/api/config/templates'),
        apiJson(`/api/servers/${server.id}/config/overrides`),
        loadDefaultsAndCurrent(file, { forceDefaults }),
      ]);
      const list = tplRes.templates || [];
      const overridesMap = ovRes.overrides || {};
      setTemplates(list);
      setSavedOverrides(overridesMap);

      const saved = overridesMap[file];
      let nextTplId = DEFAULTS_BASELINE_ID;
      if (saved && saved.templateId && list.some((t) => t.id === saved.templateId && t.targetFile === file)) {
        nextTplId = saved.templateId;
      }
      setSelectedTemplateId(nextTplId);
      setOverridesObj(
        computeInitialOverrides(file, nextTplId, loaded.current, loaded.defInfo, overridesMap, list),
      );
    } catch (err) {
      pushToast(`Unable to load configuration metadata: ${err.message}`, { tone: 'error' });
    }
  }, [eligible, server.id, targetFile, loadDefaultsAndCurrent, computeInitialOverrides, pushToast]);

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
    loadPlayerLists();
  }, [eligible, loadPlayerLists]);

  useEffect(() => {
    if (!eligible) return;
    loadAllForTarget(targetFile);
    if (targetFile !== 'server-settings.json') {
      loadCredentialsStatus();
    }
  }, [eligible, targetFile, loadAllForTarget, loadCredentialsStatus]);

  function handleSelectTargetFile(nextFile) {
    if (nextFile === targetFile) return;
    setPreviewData(null);
    setTargetFile(nextFile);
  }

  function handleSelectTemplate(nextId) {
    setSelectedTemplateId(nextId);
    setPreviewData(null);
    if (nextId !== DEFAULTS_BASELINE_ID) {
      const selected = templates.find((t) => t.id === nextId);
      if (selected && selected.targetFile !== targetFile) {
        setTargetFile(selected.targetFile);
        return;
      }
    }
    setOverridesObj(
      computeInitialOverrides(
        targetFile,
        nextId,
        currentData,
        defaultsByFile[targetFile],
        savedOverrides,
        templates,
      ),
    );
  }

  const activeBaselineInfo = defaultsByFile[targetFile] || null;
  const selectedTemplate = selectedTemplateId === DEFAULTS_BASELINE_ID
    ? null
    : (templates.find((t) => t.id === selectedTemplateId) || null);
  const activeBaselineContent = selectedTemplate
    ? selectedTemplate.content
    : (activeBaselineInfo?.defaults || {});
  const activeComments = activeBaselineInfo?.comments || {};
  const matchingTemplates = useMemo(
    () => templates.filter((t) => t.targetFile === targetFile),
    [templates, targetFile],
  );

  async function handleImportCurrentAsTemplate() {
    try {
      const data = await apiPostJson(`/api/servers/${server.id}/config/import-template`, { targetFile });
      const tplRes = await apiJson('/api/config/templates');
      const list = tplRes.templates || [];
      setTemplates(list);
      if (data.template?.id) {
        setSelectedTemplateId(data.template.id);
        const saved = savedOverrides[data.template.targetFile];
        setOverridesObj(saved && saved.templateId === data.template.id ? saved.overrides : {});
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
      await loadAllForTarget(targetFile);
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Delete failed' });
    }
  }

  async function handleSaveOverrides() {
    const apiTemplateId = selectedTemplateId === DEFAULTS_BASELINE_ID ? null : selectedTemplateId;
    try {
      const data = await apiPostJson(
        `/api/servers/${server.id}/config/overrides`,
        { targetFile, templateId: apiTemplateId, overrides: overridesObj },
        { method: 'PUT' },
      );
      setSavedOverrides((prev) => ({ ...prev, [targetFile]: data.override }));
      pushToast(`Saved overrides for ${targetFile} (live server files were not modified).`, { tone: 'success' });
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Save overrides failed' });
    }
  }

  async function confirmDeleteOverrides() {
    try {
      const data = await apiJson(
        `/api/servers/${server.id}/config/overrides?targetFile=${encodeURIComponent(targetFile)}`,
        { method: 'DELETE' },
      );
      setSavedOverrides(data.overrides || {});
      setOverridesObj({});
      setPreviewData(null);
      setDeleteOverridesModal(false);
      pushToast(
        data.deleted ? `Deleted saved overrides for ${targetFile}.` : `No saved overrides existed for ${targetFile}.`,
        { tone: 'info' },
      );
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Delete overrides failed' });
    }
  }

  async function handlePreviewConfig() {
    const apiTemplateId = selectedTemplateId === DEFAULTS_BASELINE_ID ? null : selectedTemplateId;
    try {
      const preview = await apiPostJson(`/api/servers/${server.id}/config/preview`, {
        templateId: apiTemplateId,
        targetFile,
        overrides: overridesObj,
      });
      setPreviewData({ preview, templateId: apiTemplateId, targetFile, overrides: overridesObj });
      setPreviewModalOpen(true);
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Configuration preview failed' });
    }
  }

  async function confirmApplyConfig() {
    if (!previewData) return;
    const { preview, templateId, targetFile: file, overrides } = previewData;
    await actions.runOperation(server, 'apply-config', {
      token: preview.token,
      previewToken: preview.fingerprint,
      templateId,
      targetFile: file,
      overrides,
      confirm: true,
    });
    setPreviewModalOpen(false);
    setPreviewData(null);
    await loadAllForTarget(file);
  }

  function handleLoadDiffFromLive() {
    if (!currentData?.exists || !currentData.content) {
      pushToast(`${targetFile} does not exist yet on this server.`, { tone: 'info' });
      return;
    }
    setOverridesObj(computeSparseOverrides(activeBaselineContent, currentData.content));
    setPreviewData(null);
    pushToast(`Computed diff from live ${targetFile} relative to the selected baseline.`, { tone: 'info' });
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
    if (targetFile === 'server-settings.json') await loadDefaultsAndCurrent('server-settings.json');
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

  const previewDiffText = previewData
    ? [
      `Target: ${previewData.preview.targetFile} (${previewData.preview.fileExisted ? 'updating existing file' : 'creating new file'})`,
      `Baseline: ${previewData.preview.templateName} (Factorio ${previewData.preview.factorioVersion})`,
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
      {/* Main Visual Configuration Editor Card */}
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
            <button
              type="button"
              onClick={() => loadAllForTarget(targetFile, { forceDefaults: true })}
              disabled={currentLoading || defaultsLoading}
              className="btn-secondary btn-sm"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${currentLoading || defaultsLoading ? 'animate-spin' : ''}`} />
              Refresh defaults &amp; live
            </button>
            <button
              type="button"
              disabled={!currentData?.exists}
              onClick={handleImportCurrentAsTemplate}
              className="btn-secondary btn-sm"
            >
              <Download className="h-3.5 w-3.5" />
              Save live as reusable template
            </button>
          </div>
        </div>

        {/* Baseline Selector */}
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[260px] flex-1">
            <label htmlFor="cfg-template-select" className="mb-1 block text-xs font-medium text-slate-400">
              Baseline (only settings differing from this baseline are stored as overrides)
            </label>
            <select
              id="cfg-template-select"
              value={selectedTemplateId}
              onChange={(e) => handleSelectTemplate(e.target.value)}
              className="input-field"
            >
              <option value={DEFAULTS_BASELINE_ID}>
                Official Factorio defaults — {targetFile}
                {activeBaselineInfo?.source === 'container'
                  ? ` (from container ${activeBaselineInfo.factorioVersion || ''})`
                  : ' (built-in fallback)'}
              </option>
              {matchingTemplates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  Template: {tpl.name} (v{tpl.factorioVersion})
                </option>
              ))}
            </select>
          </div>
          {currentData?.exists && (
            <button type="button" onClick={handleLoadDiffFromLive} className="btn-secondary btn-sm">
              Sync diff from live file
            </button>
          )}
          {selectedTemplate && (
            <button
              type="button"
              onClick={() => setDeleteTemplateModal(selectedTemplate)}
              className="btn-danger btn-sm"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete template
            </button>
          )}
        </div>

        {activeBaselineInfo?.warning && selectedTemplateId === DEFAULTS_BASELINE_ID && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            {activeBaselineInfo.warning}
          </div>
        )}

        {(targetFile === 'map-gen-settings.json' || targetFile === 'map-settings.json') && (
          <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs text-sky-200">
            Note: changes to <code className="font-mono">{targetFile}</code> only apply when generating new worlds; existing save files are not altered retroactively.
          </div>
        )}

        {/* Visual Settings & Diff Editor */}
        {defaultsLoading && !activeBaselineInfo ? (
          <div className="rounded-xl border border-[#2a3441] bg-[#0f1419] p-6 text-center text-xs text-slate-400">
            Reading official {targetFile} defaults from container...
          </div>
        ) : (
          <ConfigVisualEditor
            targetFile={targetFile}
            baseline={activeBaselineContent}
            comments={activeComments}
            overrides={overridesObj}
            onChangeOverrides={(next) => {
              setOverridesObj(next);
              setPreviewData(null);
            }}
            spaceAgeControls={activeBaselineInfo?.spaceAgeControls || []}
            wideMode={wideMode}
          />
        )}

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#2a3441] pt-4">
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={handleSaveOverrides} className="btn-secondary btn-sm">
              <Save className="h-3.5 w-3.5" />
              Save draft overrides
            </button>
            <button type="button" onClick={() => setDeleteOverridesModal(true)} className="btn-danger btn-sm">
              <Trash2 className="h-3.5 w-3.5" />
              Delete saved draft
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={handlePreviewConfig} className="btn-primary">
              <Eye className="h-4 w-4" />
              Preview &amp; Apply to Server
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
              <span>Inspect live server {targetFile} on disk (secrets redacted)</span>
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
                <p className="text-xs text-slate-400">{targetFile} does not exist yet on this server; applying will create it.</p>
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
      </div>

      <div className={wideMode ? 'grid gap-6 2xl:grid-cols-2' : 'space-y-6'}>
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
      </div>

      {/* Modals */}
      <ConfirmModal
        open={previewModalOpen && Boolean(previewData)}
        title="Preview & Apply Configuration"
        message={
          previewData
            ? `Apply ${previewData.preview.targetFile} (${previewData.preview.templateName}) on ${server.name}?\n\n${previewData.preview.changes.length} field change(s). Existing live secrets, server-id.json, rconpw, and player lists are preserved untouched.\nA protected pre-change backup and explicit rollback path will be created.`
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
        title="Delete saved draft overrides"
        message={`Delete saved per-server draft overrides for ${targetFile} on ${server.name}? Live server files are not modified.`}
        confirmLabel="Delete draft"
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
