import React, { useCallback, useEffect, useState } from 'react';
import {
  Archive,
  Download,
  HardDrive,
  Lock,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Trash2,
  Unlock,
} from 'lucide-react';
import { apiJson, apiPostJson, backupSaveDownloadUrl } from '../../api.js';
import { ConfirmModal } from '../ConfirmModal.jsx';
import { useToast } from '../Toast.jsx';
import { canOfferBackup, formatBytes, formatLocalTime, isServerStopped } from '../../utils/format.js';

export function BackupsRetentionTab({ server, busyAction, actions }) {
  const { pushToast } = useToast();

  const [backups, setBackups] = useState([]);
  const [incompleteCount, setIncompleteCount] = useState(0);
  const [unrecognizedCount, setUnrecognizedCount] = useState(0);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [backupsError, setBackupsError] = useState('');

  const [disk, setDisk] = useState(null);
  const [policyUpdatedAt, setPolicyUpdatedAt] = useState(null);
  const [isDefaultPolicy, setIsDefaultPolicy] = useState(true);
  const [keepAllMinutes, setKeepAllMinutes] = useState('60');
  const [hourly, setHourly] = useState('24');
  const [daily, setDaily] = useState('7');
  const [weekly, setWeekly] = useState('4');
  const [monthly, setMonthly] = useState('3');
  const [lowDiskMiB, setLowDiskMiB] = useState('1024');

  const [retentionPreview, setRetentionPreview] = useState(null);
  const [pruneModalOpen, setPruneModalOpen] = useState(false);
  const [restoreModal, setRestoreModal] = useState(null);
  const [restoring, setRestoring] = useState(false);

  const loadBackups = useCallback(async () => {
    if (!server?.adopted) return;
    setBackupsLoading(true);
    setBackupsError('');
    try {
      const data = await apiJson(`/api/servers/${server.id}/backups`);
      const sorted = [...(data.backups || [])].sort((a, b) => {
        const left = a.completedAt || a.createdAt || a.id;
        const right = b.completedAt || b.createdAt || b.id;
        return left < right ? 1 : left > right ? -1 : 0;
      });
      setBackups(sorted);
      setIncompleteCount(data.incomplete?.length ?? 0);
      setUnrecognizedCount(data.unrecognized ?? 0);
    } catch (err) {
      setBackupsError(err.message);
    } finally {
      setBackupsLoading(false);
    }
  }, [server?.id, server?.adopted]);

  const loadRetention = useCallback(async () => {
    if (!server?.adopted) return;
    try {
      const data = await apiJson(`/api/servers/${server.id}/retention`);
      setKeepAllMinutes(String(data.policy.keepAllMinutes));
      setHourly(String(data.policy.hourly));
      setDaily(String(data.policy.daily));
      setWeekly(String(data.policy.weekly));
      setMonthly(String(data.policy.monthly));
      setLowDiskMiB(String(Math.round(data.policy.lowDiskBytes / (1024 * 1024))));
      setDisk(data.disk || null);
      setIsDefaultPolicy(Boolean(data.isDefault));
      setPolicyUpdatedAt(data.updatedAt || null);
    } catch (err) {
      pushToast(`Unable to load retention policy: ${err.message}`, { tone: 'error' });
    }
  }, [server?.id, server?.adopted, pushToast]);

  useEffect(() => {
    loadBackups();
    loadRetention();
  }, [loadBackups, loadRetention]);

  function readPolicyInputs() {
    const parseNonNeg = (raw, label) => {
      const text = String(raw).trim();
      if (!/^\d+$/.test(text)) throw new Error(`${label} must be a non-negative integer.`);
      return Number(text);
    };
    return {
      keepAllMinutes: parseNonNeg(keepAllMinutes, 'Keep all newer than (minutes)'),
      hourly: parseNonNeg(hourly, 'Hourly slots'),
      daily: parseNonNeg(daily, 'Daily slots'),
      weekly: parseNonNeg(weekly, 'Weekly slots'),
      monthly: parseNonNeg(monthly, 'Monthly slots'),
      lowDiskBytes: parseNonNeg(lowDiskMiB, 'Low-disk warning (MB)') * 1024 * 1024,
    };
  }

  function invalidatePreview() {
    setRetentionPreview(null);
  }

  async function toggleProtection(backup) {
    try {
      await apiPostJson(
        `/api/servers/${server.id}/backups/${backup.id}/protection`,
        { protected: !backup.manualProtected },
        { method: 'PUT' },
      );
      invalidatePreview();
      pushToast(
        !backup.manualProtected ? `Locked backup ${backup.id} (Keep forever).` : `Unlocked backup ${backup.id} for cleanup.`,
        { tone: 'success' },
      );
      await loadBackups();
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Protection update failed' });
    }
  }

  async function openRestorePreview(backup) {
    try {
      const preview = await apiJson(`/api/servers/${server.id}/backups/${backup.id}/restore-preview`);
      setRestoreModal({ backup, preview });
    } catch (err) {
      pushToast(`Restore preview failed: ${err.message}`, { tone: 'error' });
    }
  }

  async function confirmRestore() {
    if (!restoreModal) return;
    const { backup, preview } = restoreModal;
    setRestoring(true);
    try {
      await actions.runOperation(server, 'restore', {
        token: preview.token,
        previewToken: preview.fingerprint,
        backupId: backup.id,
        confirm: true,
      });
      setRestoreModal(null);
    } finally {
      setRestoring(false);
    }
  }

  async function handleSavePolicy() {
    let policy;
    try {
      policy = readPolicyInputs();
    } catch (err) {
      pushToast(err.message, { tone: 'error' });
      return;
    }
    try {
      await apiPostJson(`/api/servers/${server.id}/retention`, policy, { method: 'PUT' });
      invalidatePreview();
      pushToast('Retention policy saved (no backups were deleted).', { tone: 'success' });
      await Promise.all([loadBackups(), loadRetention()]);
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Save policy failed' });
    }
  }

  async function handlePreviewRetention() {
    let policy;
    try {
      policy = readPolicyInputs();
    } catch (err) {
      pushToast(err.message, { tone: 'error' });
      return;
    }
    try {
      const preview = await apiPostJson(`/api/servers/${server.id}/backups/retention-preview`, { policy });
      setRetentionPreview({ preview, policy });
      if (preview.disk) setDisk(preview.disk);
      pushToast(
        `Preview ready: ${preview.keep.length} kept, ${preview.delete.length} expired (${formatBytes(preview.reclaimableBytes)} reclaimable).`,
        { tone: preview.disk?.lowDiskWarning ? 'warning' : 'info' },
      );
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Retention preview failed' });
    }
  }

  async function confirmPrune() {
    if (!retentionPreview) return;
    const { preview, policy } = retentionPreview;
    await actions.runOperation(server, 'prune-backups', {
      token: preview.token,
      previewToken: preview.fingerprint,
      policy,
      confirm: true,
    });
    setPruneModalOpen(false);
    setRetentionPreview(null);
    await Promise.all([loadBackups(), loadRetention()]);
  }

  if (!server?.adopted) {
    return (
      <div className="card p-6 text-sm text-amber-200">
        Only explicitly adopted servers have backups and retention policies.
      </div>
    );
  }

  const stopped = isServerStopped(server);
  const usedBytes = disk?.totalBytes && disk?.availableBytes !== null
    ? Math.max(0, disk.totalBytes - disk.availableBytes)
    : null;
  const usedPct = disk?.totalBytes > 0 && usedBytes !== null
    ? Math.min(100, Math.max(0, Math.round((usedBytes / disk.totalBytes) * 100)))
    : null;

  return (
    <div className="space-y-6">
      {/* Disk Free Space & Actions */}
      <div className="card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <HardDrive className={`h-5 w-5 ${disk?.lowDiskWarning ? 'text-red-400' : 'text-amber-400'}`} />
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Backup Storage &amp; Snapshots</h3>
              <p className="text-xs text-slate-400">
                Same-disk backups under <code className="text-slate-300">.manager/backups</code>. Restoring creates a safety backup and keeps the server stopped.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => { loadBackups(); loadRetention(); }}
              disabled={backupsLoading}
              className="btn-secondary btn-sm"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${backupsLoading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            {canOfferBackup(server) && (
              <button
                type="button"
                disabled={busyAction}
                onClick={() => actions.backup(server)}
                className="btn-primary btn-sm"
              >
                <Archive className="h-3.5 w-3.5" />
                Create Backup Now
              </button>
            )}
          </div>
        </div>

        {disk && (
          <div className={`rounded-xl border p-3.5 text-xs ${
            disk.lowDiskWarning
              ? 'border-red-500/40 bg-red-500/10 text-red-200'
              : 'border-[#2a3441] bg-[#0f1419]/70 text-slate-300'
          }`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {disk.lowDiskWarning
                  ? `Low-disk warning: ${disk.warningMessage}`
                  : `Backup drive free space: ${formatBytes(disk.availableBytes)} free`}
                {disk.totalBytes ? ` of ${formatBytes(disk.totalBytes)}` : ''}
              </span>
              <span className="text-slate-400">
                Warning below {formatBytes(disk.lowDiskThresholdBytes)}
              </span>
            </div>
            {usedPct !== null && (
              <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[#1e2631]">
                <div
                  className={`h-full transition-all ${disk.lowDiskWarning ? 'bg-red-500' : 'bg-amber-500'}`}
                  style={{ width: `${usedPct}%` }}
                />
              </div>
            )}
          </div>
        )}
      </div>

      {/* Backups Table */}
      <div className="card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2a3441] px-5 py-3.5">
          <div className="text-sm font-semibold text-slate-100">
            Backups ({backups.length})
          </div>
          <div className="text-xs text-slate-400">
            {incompleteCount > 0 && `${incompleteCount} incomplete staging folder(s) · `}
            {unrecognizedCount > 0 && `${unrecognizedCount} unrecognized entry(ies) · `}
            Sorted newest first
          </div>
        </div>

        {backupsError && (
          <div className="m-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
            Backups unavailable: {backupsError}
          </div>
        )}

        {backupsLoading && backups.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-400">Reading backup manifests...</div>
        ) : backups.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-400">No backups recorded yet for this server.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#2a3441] bg-[#1e2631]/70 text-[11px] uppercase tracking-wider text-slate-400">
                <tr>
                  <th className="px-4 py-3">Date &amp; Time (local)</th>
                  <th className="px-4 py-3">Type</th>
                  <th className="px-4 py-3">Size &amp; Contents</th>
                  <th className="px-4 py-3">Cleanup Lock</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2a3441]">
                {backups.map((backup) => {
                  const customModCount = (backup.mods?.files ?? []).filter((f) => /\.zip$/i.test(f.name)).length;
                  const isComplete = backup.status === 'complete';
                  return (
                    <tr key={backup.id} className="hover:bg-[#1e2631]/40">
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-100">
                          {isComplete ? formatLocalTime(backup.completedAt) : 'Invalid entry'}
                        </div>
                        <div className="font-mono text-[11px] text-slate-500">{backup.id}</div>
                      </td>
                      <td className="px-4 py-3">
                        {!isComplete ? (
                          <span className="inline-flex rounded-full border border-red-500/30 bg-red-500/15 px-2.5 py-0.5 text-red-300">
                            Invalid: {backup.reason}
                          </span>
                        ) : backup.manifestProtected ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/15 px-2.5 py-0.5 text-sky-300">
                            <ShieldCheck className="h-3 w-3" />
                            Pre-change safety
                          </span>
                        ) : (
                          <span className="inline-flex rounded-full border border-slate-600/40 bg-slate-800 px-2.5 py-0.5 text-slate-300">
                            Manual
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-slate-300">
                        {isComplete ? (
                          <div className="space-y-1.5">
                            <div>
                              <span className="font-medium text-slate-100">{formatBytes(backup.totalBytes)}</span>
                              {' — '}
                              {backup.saves.length} save(s), Factorio {backup.source?.factorioVersion ?? 'unknown'}
                              {customModCount ? `, ${customModCount} custom mod(s)` : ''}
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {backup.saves.map((s) => (
                                <a
                                  key={s.name}
                                  href={backupSaveDownloadUrl(server.id, backup.id, s.name)}
                                  download={s.name}
                                  className="inline-flex items-center gap-1 rounded-md border border-[#2a3441] bg-[#0f1419] px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-amber-500/50 hover:text-amber-300"
                                  title={`Download ${s.name} (${formatBytes(s.size)})`}
                                >
                                  <Download className="h-3 w-3 text-amber-400" />
                                  <span>{s.name}</span>
                                </a>
                              ))}
                            </div>
                          </div>
                        ) : (
                          <span className="text-slate-500">Unavailable</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {!isComplete ? (
                          <span className="text-slate-500">N/A</span>
                        ) : backup.manifestProtected ? (
                          <span className="inline-flex items-center gap-1 text-sky-300">
                            <Lock className="h-3 w-3" />
                            Locked (safety backup)
                          </span>
                        ) : backup.manualProtected ? (
                          <span className="inline-flex items-center gap-1 text-emerald-300">
                            <Lock className="h-3 w-3" />
                            Keep forever
                          </span>
                        ) : (
                          <span className="text-slate-400">Eligible for cleanup</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {isComplete ? (
                          <div className="flex flex-wrap justify-end gap-2">
                            {!backup.manifestProtected && (
                              <button
                                type="button"
                                onClick={() => toggleProtection(backup)}
                                className="btn-secondary btn-sm"
                              >
                                {backup.manualProtected ? <Unlock className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
                                {backup.manualProtected ? 'Allow cleanup' : 'Keep forever'}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={!stopped || busyAction}
                              onClick={() => openRestorePreview(backup)}
                              className="btn-primary btn-sm"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              Restore...
                            </button>
                          </div>
                        ) : (
                          <div className="text-right text-slate-500">None</div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Retention Policy Editor */}
      <div className="card space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2a3441] pb-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Automatic Cleanup (Retention Policy)</h3>
            <p className="text-xs text-slate-400">
              {isDefaultPolicy
                ? 'Using default retention policy (not yet customized for this server).'
                : `Saved policy (updated ${formatLocalTime(policyUpdatedAt)}).`}
            </p>
          </div>
        </div>

        <div className="rounded-lg border border-[#2a3441] bg-[#0f1419]/60 p-3.5 text-xs text-slate-300 space-y-1">
          <p>Nothing is deleted until you click <strong>Preview cleanup</strong> and confirm.</p>
          <p className="text-slate-400">
            Always preserved: the newest usable backup overall, all locked backups (<strong>Keep forever</strong> or safety backups),
            backups tied to an active rollback, and unreadable/incomplete entries.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <label htmlFor="ret-keep-all" className="mb-1 block text-xs font-medium text-slate-300">
              Keep all newer than (minutes)
            </label>
            <input
              id="ret-keep-all"
              type="number"
              min="0"
              max="10080"
              value={keepAllMinutes}
              onChange={(e) => { setKeepAllMinutes(e.target.value); invalidatePreview(); }}
              className="input-field"
            />
            <p className="mt-1 text-[11px] text-slate-500">Protects every backup made within this recent window.</p>
          </div>
          <div>
            <label htmlFor="ret-hourly" className="mb-1 block text-xs font-medium text-slate-300">Hourly slots</label>
            <input
              id="ret-hourly"
              type="number"
              min="0"
              max="720"
              value={hourly}
              onChange={(e) => { setHourly(e.target.value); invalidatePreview(); }}
              className="input-field"
            />
            <p className="mt-1 text-[11px] text-slate-500">Keeps the newest backup in each of the last N hours.</p>
          </div>
          <div>
            <label htmlFor="ret-daily" className="mb-1 block text-xs font-medium text-slate-300">Daily slots</label>
            <input
              id="ret-daily"
              type="number"
              min="0"
              max="365"
              value={daily}
              onChange={(e) => { setDaily(e.target.value); invalidatePreview(); }}
              className="input-field"
            />
            <p className="mt-1 text-[11px] text-slate-500">Keeps 1 backup per day going backward N days.</p>
          </div>
          <div>
            <label htmlFor="ret-weekly" className="mb-1 block text-xs font-medium text-slate-300">Weekly slots</label>
            <input
              id="ret-weekly"
              type="number"
              min="0"
              max="104"
              value={weekly}
              onChange={(e) => { setWeekly(e.target.value); invalidatePreview(); }}
              className="input-field"
            />
            <p className="mt-1 text-[11px] text-slate-500">Keeps 1 backup per week going backward N weeks.</p>
          </div>
          <div>
            <label htmlFor="ret-monthly" className="mb-1 block text-xs font-medium text-slate-300">Monthly slots</label>
            <input
              id="ret-monthly"
              type="number"
              min="0"
              max="60"
              value={monthly}
              onChange={(e) => { setMonthly(e.target.value); invalidatePreview(); }}
              className="input-field"
            />
            <p className="mt-1 text-[11px] text-slate-500">Keeps 1 backup per month going backward N months.</p>
          </div>
          <div>
            <label htmlFor="ret-low-disk" className="mb-1 block text-xs font-medium text-slate-300">
              Low-disk warning (MB)
            </label>
            <input
              id="ret-low-disk"
              type="number"
              min="0"
              max="1048576"
              value={lowDiskMiB}
              onChange={(e) => { setLowDiskMiB(e.target.value); invalidatePreview(); }}
              className="input-field"
            />
            <p className="mt-1 text-[11px] text-slate-500">Triggers a storage warning if free space drops below this.</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 border-t border-[#2a3441] pt-4">
          <button type="button" onClick={handleSavePolicy} className="btn-secondary">
            <Save className="h-4 w-4" />
            Save policy
          </button>
          <button type="button" onClick={handlePreviewRetention} className="btn-secondary">
            Preview cleanup
          </button>
          <button
            type="button"
            disabled={!retentionPreview || busyAction}
            onClick={() => setPruneModalOpen(true)}
            className="btn-danger"
          >
            <Trash2 className="h-4 w-4" />
            Delete expired backups
          </button>
        </div>

        {retentionPreview && (
          <div className="rounded-xl border border-[#2a3441] bg-[#0f1419] p-4 font-mono text-xs text-slate-300 space-y-2">
            <div className="font-sans font-semibold text-slate-100">
              Cleanup Preview: {retentionPreview.preview.keep.length} kept ({formatBytes(retentionPreview.preview.keptBytes)}),{' '}
              {retentionPreview.preview.delete.length} to delete ({formatBytes(retentionPreview.preview.reclaimableBytes)} reclaimable)
            </div>
            {retentionPreview.preview.warnings?.length > 0 && (
              <div className="text-amber-300">
                {retentionPreview.preview.warnings.map((w, i) => <div key={i}>! {w}</div>)}
              </div>
            )}
            <div>
              <div className="text-emerald-400">Keep ({retentionPreview.preview.keep.length}):</div>
              {retentionPreview.preview.keep.map((b) => (
                <div key={b.id} className="pl-2 text-slate-300">
                  [KEEP] {formatLocalTime(b.createdAt)} ({b.id}, {formatBytes(b.totalBytes)})
                  {b.protected ? ' [LOCKED]' : ''} — {b.reasons.join(', ')}
                </div>
              ))}
            </div>
            <div>
              <div className="text-red-400">Delete ({retentionPreview.preview.delete.length}):</div>
              {retentionPreview.preview.delete.length === 0 ? (
                <div className="pl-2 text-slate-500">(none)</div>
              ) : (
                retentionPreview.preview.delete.map((b) => (
                  <div key={b.id} className="pl-2 text-red-200">
                    [DELETE] {formatLocalTime(b.createdAt)} ({b.id}, {formatBytes(b.totalBytes)})
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      {/* Restore Modal */}
      <ConfirmModal
        open={Boolean(restoreModal)}
        title="Restore backup"
        message={
          restoreModal
            ? `Restore backup from ${formatLocalTime(restoreModal.backup.completedAt)} (${restoreModal.backup.id}) to ${server.name}?\n\nA safety backup of the current live state will be created automatically first. The server remains stopped afterward and an explicit rollback option is kept.`
            : ''
        }
        details={
          restoreModal
            ? `Load mode: ${restoreModal.preview.loadingMode.selection}\nNext startup will load: ${restoreModal.preview.target}\nVerified custom mod archives: ${restoreModal.preview.requiredModFiles.length}\nStaging space required: ~${formatBytes(restoreModal.preview.stageBytes)}`
            : null
        }
        confirmLabel="Restore backup"
        busy={restoring}
        onCancel={() => setRestoreModal(null)}
        onConfirm={confirmRestore}
      />

      {/* Prune Expired Backups Modal */}
      <ConfirmModal
        open={pruneModalOpen && Boolean(retentionPreview)}
        title="Delete expired backups"
        message={
          retentionPreview
            ? `Delete ${retentionPreview.preview.delete.length} expired backup(s) (${formatBytes(retentionPreview.preview.reclaimableBytes)}) for ${server.name}?\n\n${retentionPreview.preview.keep.length} backup(s) will be preserved (including locked backups and the newest usable backup). This action cannot be undone.`
            : ''
        }
        confirmLabel="Delete expired backups"
        tone="danger"
        busy={busyAction}
        onCancel={() => setPruneModalOpen(false)}
        onConfirm={confirmPrune}
      />
    </div>
  );
}
