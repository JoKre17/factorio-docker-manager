import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Circle,
  Loader2,
  Play,
  ShieldAlert,
  Sparkles,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import {
  apiJson,
  apiPostJson,
  fetchRconStatus,
  rconAnnounce,
  stageExistingSave,
  uploadSaveZip,
  waitForServerOperation,
} from '../api.js';
import { formatBytes } from '../utils/format.js';

function StepIcon({ status }) {
  if (status === 'done') return <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />;
  if (status === 'running') return <Loader2 className="h-4 w-4 shrink-0 animate-spin text-amber-400" />;
  if (status === 'error') return <XCircle className="h-4 w-4 shrink-0 text-red-400" />;
  if (status === 'skipped') return <CheckCircle2 className="h-4 w-4 shrink-0 text-slate-500" />;
  return <Circle className="h-4 w-4 shrink-0 text-slate-600" />;
}

export function GuidedSaveModal({
  open,
  mode, // 'existing' | 'upload' | 'create'
  server,
  targetName, // string (existing filename, uploaded file name, or new world name)
  file, // File object when mode === 'upload'
  worldGenBody, // object when mode === 'create'
  onClose,
  onFinished,
}) {
  const wasRunning = server?.state === 'running';
  const [autoStart, setAutoStart] = useState(wasRunning);
  const [running, setRunning] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [steps, setSteps] = useState([]);
  const [rconWarning, setRconWarning] = useState(null);
  const [warningText, setWarningText] = useState('Server is switching saves and restarting shortly.');
  const [warnSending, setWarnSending] = useState(false);
  const [warnSent, setWarnSent] = useState(false);

  useEffect(() => {
    if (!open || !server) return;
    const isRunning = server.state === 'running';
    setAutoStart(isRunning);
    setRunning(false);
    setCompleted(false);
    setErrorMessage('');
    setWarnSent(false);
    setRconWarning(null);

    const initial = [];
    if (mode !== 'create') {
      initial.push({
        id: 'stop',
        label: isRunning ? 'Stop running server gracefully' : 'Server stopped (ready)',
        status: isRunning ? 'pending' : 'skipped',
      });
    }
    if (mode === 'existing') {
      initial.push({ id: 'stage', label: `Stage & validate ${targetName}`, status: 'pending' });
    } else if (mode === 'upload') {
      initial.push({
        id: 'stage',
        label: `Upload & validate ${file?.name || targetName} (${formatBytes(file?.size ?? 0)})`,
        status: 'pending',
      });
    } else {
      initial.push({
        id: 'stage',
        label: `Generate ${targetName} in isolated staging`,
        status: 'pending',
      });
    }
    initial.push({ id: 'preview', label: 'Preview fixed-name activation', status: 'pending' });
    initial.push({ id: 'select', label: 'Create safety backup & install as active save', status: 'pending' });
    initial.push({ id: 'start', label: 'Start server (optional)', status: 'pending' });
    setSteps(initial);

    if (isRunning && mode !== 'create') {
      fetchRconStatus(server.id)
        .then((res) => {
          if (res?.available && res.onlineCount > 0) {
            setRconWarning(res);
          }
        })
        .catch(() => {});
    }
  }, [open, server?.id, mode, targetName, file]);

  if (!open || !server) return null;

  const updateStep = (id, status, detail = null) => {
    setSteps((prev) => prev.map((step) => (step.id === id ? { ...step, status, detail } : step)));
  };

  async function refreshSingleServer() {
    const inv = await apiJson('/api/servers');
    const found = (inv.servers || []).find((s) => s.id === server.id);
    if (!found) throw new Error('Server disappeared from Docker inventory.');
    return found;
  }

  async function sendPlayerWarning() {
    if (!warningText.trim()) return;
    setWarnSending(true);
    try {
      await rconAnnounce(server.id, warningText.trim());
      setWarnSent(true);
    } catch (err) {
      setErrorMessage(`Could not announce to players: ${err.message}`);
    } finally {
      setWarnSending(false);
    }
  }

  async function runGuidedFlow() {
    setRunning(true);
    setErrorMessage('');
    let currentStep = null;

    try {
      let currentServer = await refreshSingleServer();

      if (mode !== 'create' && currentServer.state === 'running') {
        currentStep = 'stop';
        updateStep('stop', 'running', 'Stopping container gracefully...');
        const stopEntry = currentServer.lifecycle?.actions?.stop;
        if (!stopEntry?.available) {
          throw new Error(stopEntry?.reason || 'Server cannot be stopped right now.');
        }
        const stopRes = await apiPostJson(`/api/servers/${server.id}/operations/stop`, {
          token: stopEntry.token,
          confirm: true,
        });
        await waitForServerOperation(server.id, stopRes.operation.id);
        currentServer = await refreshSingleServer();
        updateStep('stop', 'done', 'Container stopped cleanly.');
      } else if (mode !== 'create') {
        updateStep('stop', 'skipped', 'Already stopped.');
      }

      currentStep = 'stage';
      let upload;
      if (mode === 'existing') {
        updateStep('stage', 'running', 'Reading and validating save ZIP...');
        const res = await stageExistingSave(server.id, targetName);
        upload = res.upload;
        updateStep('stage', 'done', `Staged (${formatBytes(upload.size)}, SHA-256 ${upload.sha256.slice(0, 12)}…)`);
      } else if (mode === 'upload') {
        updateStep('stage', 'running', 'Uploading and validating save ZIP...');
        const res = await uploadSaveZip(server.id, file);
        upload = res.upload;
        updateStep('stage', 'done', `Uploaded (${formatBytes(upload.size)}, SHA-256 ${upload.sha256.slice(0, 12)}…)`);
      } else {
        updateStep('stage', 'running', 'Running isolated Factorio world generator...');
        const genEntry = currentServer.lifecycle?.generate;
        if (!genEntry?.available) {
          throw new Error(genEntry?.reason || 'Server must be stopped and verified to generate a world.');
        }
        const genRes = await apiPostJson(`/api/servers/${server.id}/operations/generate`, {
          ...worldGenBody,
          token: genEntry.token,
        });
        const finishedGen = await waitForServerOperation(server.id, genRes.operation.id);
        upload = finishedGen.generatedUpload;
        if (!upload?.id) {
          throw new Error('World generation finished without returning a staged upload.');
        }
        updateStep('stage', 'done', `Generated ${upload.name} (${formatBytes(upload.size)})`);
      }

      currentStep = 'preview';
      updateStep('preview', 'running', 'Checking fixed-name mode and live directory...');
      const preview = await apiJson(`/api/servers/${server.id}/uploads/${upload.id}/selection-preview`);
      updateStep('preview', 'done', `Target save: ${preview.target}`);

      currentStep = 'select';
      updateStep('select', 'running', 'Creating protected safety backup and installing save...');
      const selectRes = await apiPostJson(`/api/servers/${server.id}/operations/select`, {
        token: preview.token,
        previewToken: preview.fingerprint,
        uploadId: upload.id,
        confirm: true,
      });
      await waitForServerOperation(server.id, selectRes.operation.id);
      updateStep('select', 'done', `Installed as ${preview.target} (safety backup & rollback kept).`);

      if (autoStart) {
        currentStep = 'start';
        updateStep('start', 'running', 'Starting server...');
        currentServer = await refreshSingleServer();
        const startEntry = currentServer.lifecycle?.actions?.start;
        if (!startEntry?.available) {
          throw new Error(startEntry?.reason || 'Server could not be started automatically.');
        }
        const startRes = await apiPostJson(`/api/servers/${server.id}/operations/start`, {
          token: startEntry.token,
        });
        await waitForServerOperation(server.id, startRes.operation.id);
        updateStep('start', 'done', 'Server started.');
      } else {
        updateStep('start', 'skipped', 'Server left stopped as requested.');
      }

      setCompleted(true);
      await onFinished?.();
    } catch (err) {
      if (currentStep) {
        updateStep(currentStep, 'error', err.message);
      }
      setErrorMessage(err.message);
      await onFinished?.().catch(() => {});
    } finally {
      setRunning(false);
    }
  }

  const title =
    mode === 'existing'
      ? `Load existing save: ${targetName}`
      : mode === 'upload'
        ? `Upload & Load: ${file?.name || targetName}`
        : `Create & Load world: ${targetName}`;

  const HeaderIcon = mode === 'create' ? Sparkles : mode === 'upload' ? Upload : Play;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="guided-save-title"
    >
      <div className="w-full max-w-xl rounded-2xl border border-[#2a3441] bg-[#161c24] shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[#2a3441] px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-400">
              <HeaderIcon className="h-5 w-5" />
            </div>
            <div>
              <h3 id="guided-save-title" className="text-base font-semibold text-slate-100">
                {title}
              </h3>
              <p className="text-xs text-slate-400">
                Guided fixed-name activation on {server.name} with protected safety backup &amp; rollback.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={running}
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-[#1e2631] hover:text-slate-100 disabled:opacity-40"
            aria-label="Close modal"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4 text-xs">
          {wasRunning && mode !== 'create' && !completed && !running && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-amber-100 space-y-2">
              <div className="flex items-center gap-2 font-semibold text-amber-300">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>Server is currently running — graceful stop required</span>
              </div>
              <p>
                Loading a save requires stopping <strong>{server.name}</strong> first. Any connected players will be
                disconnected before the safety backup and save swap run.
              </p>
              {rconWarning && (
                <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-2.5 text-red-100 space-y-2">
                  <div className="flex items-center gap-1.5 font-semibold text-red-300">
                    <ShieldAlert className="h-4 w-4 shrink-0" />
                    <span>
                      {rconWarning.onlineCount} player{rconWarning.onlineCount === 1 ? '' : 's'} currently online
                      {rconWarning.players?.length ? `: ${rconWarning.players.join(', ')}` : ''}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      maxLength={200}
                      value={warningText}
                      onChange={(e) => setWarningText(e.target.value)}
                      className="input-field flex-1 py-1 text-xs"
                      aria-label="In-game warning message"
                    />
                    <button
                      type="button"
                      disabled={warnSending || warnSent || !warningText.trim()}
                      onClick={sendPlayerWarning}
                      className="btn-secondary btn-sm"
                    >
                      {warnSent ? 'Warned!' : warnSending ? 'Sending...' : 'Warn Players'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <ol className="space-y-2 rounded-xl border border-[#2a3441] bg-[#0f1419]/70 p-3.5">
            {steps.map((step, index) => (
              <li key={step.id} className="flex items-start gap-2.5">
                <div className="mt-0.5">
                  <StepIcon status={step.status} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className={`font-medium ${step.status === 'skipped' ? 'text-slate-500' : 'text-slate-200'}`}>
                    {index + 1}. {step.label}
                  </div>
                  {step.detail && (
                    <div className={`mt-0.5 ${step.status === 'error' ? 'text-red-300' : 'text-slate-400'}`}>
                      {step.detail}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ol>

          {!running && !completed && (
            <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-[#2a3441] bg-[#0f1419]/50 px-3 py-2 text-slate-200">
              <input
                type="checkbox"
                checked={autoStart}
                onChange={(e) => setAutoStart(e.target.checked)}
                className="h-4 w-4 accent-amber-500"
              />
              <span>Start server automatically after save is installed</span>
            </label>
          )}

          {errorMessage && (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-red-200">
              <strong>Stopped:</strong> {errorMessage}
            </div>
          )}

          {completed && (
            <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-emerald-200">
              Guided save load completed cleanly. Protected safety backup and explicit rollback remain available.
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2.5 border-t border-[#2a3441] px-5 py-3.5">
          {completed ? (
            <button type="button" onClick={onClose} className="btn-primary">
              Done
            </button>
          ) : (
            <>
              <button type="button" disabled={running} onClick={onClose} className="btn-secondary">
                {errorMessage ? 'Close' : 'Cancel'}
              </button>
              {!errorMessage && (
                <button
                  type="button"
                  disabled={running}
                  onClick={runGuidedFlow}
                  className={wasRunning && mode !== 'create' ? 'btn-danger' : 'btn-primary'}
                >
                  {running ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Running...
                    </>
                  ) : wasRunning && mode !== 'create' ? (
                    'Stop Server & Load Save'
                  ) : (
                    'Start Guided Load'
                  )}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
