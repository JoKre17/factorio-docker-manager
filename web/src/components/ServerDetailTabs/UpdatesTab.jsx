import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { apiJson, apiPostJson } from '../../api.js';
import { ConfirmModal } from '../ConfirmModal.jsx';
import { useToast } from '../Toast.jsx';
import { formatLocalTime } from '../../utils/format.js';

export function UpdatesTab({ server, busyAction, onRefreshServers, onServerIdChanged }) {
  const { pushToast } = useToast();

  const [state, setState] = useState(null);
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [error, setError] = useState('');

  // Policy form state
  const [channel, setChannel] = useState('stable');
  const [autoCheckEnabled, setAutoCheckEnabled] = useState(true);
  const [checkIntervalMinutes, setCheckIntervalMinutes] = useState(60);
  const [autoUpgradeEnabled, setAutoUpgradeEnabled] = useState(false);
  const [requireZeroPlayers, setRequireZeroPlayers] = useState(true);
  const [healthTimeoutSeconds, setHealthTimeoutSeconds] = useState(150);

  // Custom target override (optional)
  const [customTargetVersion, setCustomTargetVersion] = useState('');

  // Preview confirmation modal state
  const [previewData, setPreviewData] = useState(null);

  const syncForm = useCallback((data) => {
    const policy = data?.policy || {};
    setChannel(policy.channel || 'stable');
    setAutoCheckEnabled(policy.autoCheckEnabled ?? true);
    setCheckIntervalMinutes(policy.checkIntervalMinutes ?? 60);
    setAutoUpgradeEnabled(Boolean(policy.autoUpgradeEnabled));
    setRequireZeroPlayers(policy.requireZeroPlayers ?? true);
    setHealthTimeoutSeconds(policy.healthTimeoutSeconds ?? 150);
  }, []);

  const loadUpdates = useCallback(async () => {
    if (!server?.adopted) return;
    setLoading(true);
    setError('');
    try {
      const data = await apiJson(`/api/servers/${server.id}/updates`);
      setState(data);
      syncForm(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [server?.adopted, server?.id, syncForm]);

  useEffect(() => {
    loadUpdates();
  }, [loadUpdates]);

  async function handleCheckNow() {
    setChecking(true);
    setError('');
    try {
      const data = await apiPostJson(`/api/servers/${server.id}/updates/check`, { channel });
      setState(data);
      syncForm(data);
      await onRefreshServers?.();
      if (data.lastCheck?.error) {
        pushToast(`Check completed with warning: ${data.lastCheck.error}`, { tone: 'warning' });
      } else if (data.lastCheck?.updateAvailable) {
        pushToast(`Update available: ${data.lastCheck.targetVersion || data.lastCheck.targetImage}`, { tone: 'success' });
      } else {
        pushToast(data.lastCheck?.reason || 'Server is up to date.', { tone: 'success' });
      }
    } catch (err) {
      setError(err.message);
      pushToast(err.message, { tone: 'error', title: 'Update check failed' });
    } finally {
      setChecking(false);
    }
  }

  async function handleSavePolicy(e) {
    e.preventDefault();
    setSavingPolicy(true);
    setError('');
    try {
      const data = await apiPostJson(
        `/api/servers/${server.id}/updates`,
        {
          channel,
          autoCheckEnabled,
          checkIntervalMinutes: Number(checkIntervalMinutes),
          autoUpgradeEnabled,
          requireZeroPlayers,
          healthTimeoutSeconds: Number(healthTimeoutSeconds),
        },
        { method: 'PUT' },
      );
      setState(data);
      syncForm(data);
      await onRefreshServers?.();
      pushToast('Update policy saved.', { tone: 'success' });
    } catch (err) {
      setError(err.message);
      pushToast(err.message, { tone: 'error', title: 'Save failed' });
    } finally {
      setSavingPolicy(false);
    }
  }

  async function handleClearFailedVersion(version) {
    setError('');
    try {
      const data = await apiPostJson(`/api/servers/${server.id}/updates/clear-failed`, { version });
      setState(data);
      await onRefreshServers?.();
      pushToast(`Cleared blocked version ${version}.`, { tone: 'success' });
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Could not clear failed version' });
    }
  }

  async function handleOpenUpgradePreview() {
    setPreviewing(true);
    setError('');
    try {
      const payload = {};
      const trimmed = customTargetVersion.trim();
      if (trimmed) {
        if (trimmed.includes('factoriotools/factorio')) payload.targetImage = trimmed;
        else payload.targetVersion = trimmed;
      }
      const preview = await apiPostJson(`/api/servers/${server.id}/upgrade/preview`, payload);
      setPreviewData(preview);
    } catch (err) {
      setError(err.message);
      pushToast(err.message, { tone: 'error', title: 'Upgrade preview failed' });
    } finally {
      setPreviewing(false);
    }
  }

  async function handleConfirmUpgrade() {
    if (!previewData) return;
    const preview = previewData;
    setPreviewData(null);
    setUpgrading(true);
    setError('');
    try {
      const res = await apiPostJson(`/api/servers/${server.id}/operations/upgrade`, {
        token: preview.token,
        previewToken: preview.fingerprint,
        targetImage: preview.targetImage,
        targetVersion: preview.targetVersion,
        confirm: true,
      });
      const opId = res.operation?.id;
      pushToast(`Upgrade to ${preview.targetVersion ?? preview.targetImage} started.`, { tone: 'success' });

      const deadline = Date.now() + 360_000;
      let finished = null;
      while (Date.now() < deadline) {
        const poll = await apiJson(`/api/servers/${server.id}/operation`);
        const op = poll?.operation;
        if (op && op.id === opId && op.status !== 'running') {
          finished = op;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 750));
      }

      if (finished?.newServerId && finished.newServerId !== server.id) {
        onServerIdChanged?.(finished.newServerId);
      }
      await onRefreshServers?.();

      if (finished?.status === 'succeeded') {
        pushToast(finished.message || 'Factorio upgrade completed and verified.', { tone: 'success' });
      } else if (finished) {
        pushToast(finished.message || `Upgrade ended with status ${finished.status}.`, {
          tone: 'error',
          title: finished.upgradeResult?.rolledBack ? 'Upgrade failed & auto-rolled back' : 'Upgrade failed',
        });
      }
    } catch (err) {
      setError(err.message);
      pushToast(err.message, { tone: 'error', title: 'Upgrade failed' });
    } finally {
      setUpgrading(false);
    }
  }

  if (!server?.adopted) {
    return (
      <div className="card p-6 text-sm text-slate-300">
        Adopt this server first to enable patch checking and managed upgrades.
      </div>
    );
  }

  const lastCheck = state?.lastCheck || null;
  const failedVersions = state?.failedVersions || [];
  const modWarnings = lastCheck?.modCompatibilityWarnings || [];
  const upgradeAvailable = Boolean(server.lifecycle?.upgrade?.available);
  const canUpgradeNow = Boolean(
    upgradeAvailable
    && !busyAction
    && !upgrading
    && (lastCheck?.updateAvailable || customTargetVersion.trim().length > 0),
  );

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-xs text-red-200" role="alert">
          {error}
        </div>
      )}

      {/* Version Status & 1-Click Upgrade */}
      <div className="card space-y-5 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-100">Patch Status &amp; Managed Upgrade</h3>
            <p className="mt-1 text-xs text-slate-400">
              Checks <code className="text-slate-300">factorio.com/api/latest-releases</code> and local images. Upgrades pull the new image first,
              create a protected pre-upgrade backup, recreate the container seamlessly, verify health/logs, and automatically downgrade + restore on failure.
            </p>
          </div>
          <button
            type="button"
            onClick={handleCheckNow}
            disabled={checking || loading || busyAction || upgrading}
            className="btn-secondary btn-sm"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} />
            {checking ? 'Checking...' : 'Check for updates now'}
          </button>
        </div>

        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 text-xs">
          <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] p-3">
            <dt className="text-slate-400">Current Version</dt>
            <dd className="mt-1 flex items-center gap-1.5 font-semibold text-slate-100">
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
              <span>{server.version ?? 'unknown'}</span>
            </dd>
            <dd className="mt-1 truncate font-mono text-[11px] text-slate-400">{server.image}</dd>
          </div>

          <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] p-3">
            <dt className="text-slate-400">Latest ({lastCheck?.channel ?? channel})</dt>
            <dd className="mt-1 flex items-center gap-1.5 font-semibold">
              {lastCheck?.updateAvailable ? (
                <span className="inline-flex items-center gap-1.5 text-amber-300">
                  <ArrowUpCircle className="h-3.5 w-3.5" />
                  <span>{lastCheck.targetVersion ?? lastCheck.targetImage} (Update available)</span>
                </span>
              ) : (
                <span className="text-slate-200">
                  {lastCheck?.targetVersion ?? 'Not checked yet'}
                </span>
              )}
            </dd>
            <dd className="mt-1 text-[11px] text-slate-400">
              Last checked: {state?.lastCheckedAt ? formatLocalTime(state.lastCheckedAt) : 'Never'}
            </dd>
          </div>

          <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] p-3 sm:col-span-2 lg:col-span-1">
            <dt className="text-slate-400">Pinned Image Digest (imageId)</dt>
            <dd className="mt-1 break-all font-mono text-[11px] text-slate-300">{server.imageId ?? 'unknown'}</dd>
          </div>
        </dl>

        {lastCheck?.reason && (
          <p className={`text-xs ${lastCheck.error ? 'text-amber-300' : 'text-slate-300'}`}>
            {lastCheck.reason}
          </p>
        )}

        {/* Mod Compatibility Pre-check Warnings */}
        {modWarnings.length > 0 && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-100 space-y-1.5">
            <div className="flex items-center gap-2 font-semibold text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>Pre-Upgrade Mod Compatibility Warnings ({modWarnings.length})</span>
            </div>
            <ul className="list-disc space-y-1 pl-5 text-amber-200/90">
              {modWarnings.map((w, idx) => (
                <li key={`${w.modName || idx}-${idx}`}>{w.message}</li>
              ))}
            </ul>
          </div>
        )}

        {/* Last Upgrade / Rollback Result */}
        {server.operation?.action === 'upgrade' && server.operation?.upgradeResult && (
          <div
            className={`rounded-xl border p-3.5 text-xs ${
              server.operation.upgradeResult.rolledBack
                ? 'border-red-500/40 bg-red-500/10 text-red-100'
                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-100'
            }`}
          >
            <div className="flex items-center gap-2 font-semibold">
              {server.operation.upgradeResult.rolledBack ? (
                <>
                  <RotateCcw className="h-4 w-4 text-red-400" />
                  <span>Automatic Downgrade &amp; Backup Restore Executed</span>
                </>
              ) : (
                <>
                  <ShieldCheck className="h-4 w-4 text-emerald-400" />
                  <span>Last Upgrade Verified</span>
                </>
              )}
            </div>
            <p className="mt-1">{server.operation.message}</p>
            {server.operation.upgradeResult.errorExcerpt && (
              <pre className="mt-2 overflow-x-auto rounded bg-black/40 p-2 font-mono text-[11px] text-red-200">
                {server.operation.upgradeResult.errorExcerpt}
              </pre>
            )}
          </div>
        )}

        {/* 1-Click Upgrade Bar */}
        <div className="flex flex-wrap items-end justify-between gap-3 border-t border-[#2a3441] pt-4">
          <div className="min-w-[220px] flex-1 max-w-sm">
            <label htmlFor="custom-upgrade-target" className="block text-xs font-medium text-slate-300">
              Target Version or Image Tag (optional override)
            </label>
            <input
              id="custom-upgrade-target"
              type="text"
              value={customTargetVersion}
              onChange={(e) => setCustomTargetVersion(e.target.value)}
              placeholder={lastCheck?.targetVersion || 'e.g. 2.1.25 or factoriotools/factorio:stable'}
              className="input mt-1 w-full font-mono text-xs"
            />
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleOpenUpgradePreview}
              disabled={!canUpgradeNow || previewing}
              className="btn-primary"
            >
              {upgrading || previewing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowUpCircle className="h-4 w-4" />
              )}
              {upgrading
                ? 'Upgrading...'
                : (lastCheck?.targetVersion && !customTargetVersion.trim()
                  ? `Upgrade to ${lastCheck.targetVersion}`
                  : '1-Click Upgrade')}
            </button>
          </div>
        </div>
        {!upgradeAvailable && server.lifecycle?.upgrade?.reason && (
          <p className="text-xs text-amber-300">{server.lifecycle.upgrade.reason}</p>
        )}
      </div>

      {/* Automated Upgrades Policy */}
      <form onSubmit={handleSavePolicy} className="card space-y-5 p-5">
        <div>
          <h3 className="text-base font-semibold text-slate-100">Automated Checks &amp; Unattended Upgrades</h3>
          <p className="mt-1 text-xs text-slate-400">
            Configure periodic patch checks and opt-in unattended auto-upgrades. Unattended upgrades fail closed if incompatible mods are detected,
            if the target version previously failed, or if players are online.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="update-channel" className="block text-xs font-medium text-slate-300">
              Release Channel
            </label>
            <select
              id="update-channel"
              value={channel}
              onChange={(e) => setChannel(e.target.value)}
              className="input mt-1 w-full text-xs"
            >
              <option value="stable">stable (recommended)</option>
              <option value="latest">latest (experimental releases)</option>
              <option value="pinned">pinned (no automatic update detection)</option>
            </select>
          </div>

          <div>
            <label htmlFor="check-interval" className="block text-xs font-medium text-slate-300">
              Check Interval (30–1440 minutes)
            </label>
            <input
              id="check-interval"
              type="number"
              min={30}
              max={1440}
              value={checkIntervalMinutes}
              onChange={(e) => setCheckIntervalMinutes(e.target.value)}
              className="input mt-1 w-full text-xs"
            />
          </div>

          <div>
            <label htmlFor="health-timeout" className="block text-xs font-medium text-slate-300">
              Post-Upgrade Health Timeout (60–300 seconds)
            </label>
            <input
              id="health-timeout"
              type="number"
              min={60}
              max={300}
              value={healthTimeoutSeconds}
              onChange={(e) => setHealthTimeoutSeconds(e.target.value)}
              className="input mt-1 w-full text-xs"
            />
          </div>
        </div>

        <div className="space-y-3 border-t border-[#2a3441] pt-4 text-xs">
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={autoCheckEnabled}
              onChange={(e) => setAutoCheckEnabled(e.target.checked)}
              className="mt-0.5 rounded border-slate-600 bg-[#0f1419]"
            />
            <span>
              <strong className="text-slate-100">Enable periodic patch checks</strong>
              <span className="block text-slate-400">Automatically check for new Factorio releases on the configured interval.</span>
            </span>
          </label>

          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={autoUpgradeEnabled}
              onChange={(e) => setAutoUpgradeEnabled(e.target.checked)}
              className="mt-0.5 rounded border-slate-600 bg-[#0f1419]"
            />
            <span>
              <strong className="text-slate-100">Automatically upgrade when 0 players online</strong>
              <span className="block text-slate-400">
                Opt-in unattended upgrade when a patch is available, mods are compatible, and no players are connected.
              </span>
            </span>
          </label>

          {autoUpgradeEnabled && (
            <label className="ml-6 flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={requireZeroPlayers}
                onChange={(e) => setRequireZeroPlayers(e.target.checked)}
                className="mt-0.5 rounded border-slate-600 bg-[#0f1419]"
              />
              <span>
                <strong className="text-slate-200">Require RCON 0-player verification before stopping</strong>
                <span className="block text-slate-400">
                  {state?.rconEnabled
                    ? 'Local RCON awareness is enabled; running servers will only auto-upgrade when onlineCount === 0.'
                    : 'Warning: RCON_ENABLED=1 is currently off, so running servers will fail closed and skip unattended upgrades while requireZeroPlayers is enabled.'}
                </span>
              </span>
            </label>
          )}
        </div>

        <div className="flex justify-end">
          <button type="submit" disabled={savingPolicy || busyAction} className="btn-primary btn-sm">
            <Save className="h-3.5 w-3.5" />
            {savingPolicy ? 'Saving...' : 'Save Update Policy'}
          </button>
        </div>
      </form>

      {/* Failed / Blocked Versions */}
      <div className="card space-y-3 p-5">
        <div className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 text-amber-400" />
          <h3 className="text-sm font-semibold text-slate-100">Blocked / Failed Versions</h3>
        </div>
        <p className="text-xs text-slate-400">
          Versions or image digests that failed post-upgrade verification and triggered automatic rollback are recorded here to prevent infinite retry loops.
        </p>
        {failedVersions.length === 0 ? (
          <p className="text-xs text-slate-500">No blocked versions recorded for this server.</p>
        ) : (
          <ul className="space-y-2">
            {failedVersions.map((ver) => (
              <li
                key={ver}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs"
              >
                <span className="font-mono text-red-200 break-all">{ver}</span>
                <button
                  type="button"
                  onClick={() => handleClearFailedVersion(ver)}
                  disabled={busyAction}
                  className="btn-secondary btn-sm"
                >
                  <Trash2 className="h-3 w-3" />
                  Clear blocked version
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Upgrade Preview & Confirm Modal */}
      <ConfirmModal
        open={Boolean(previewData)}
        title={`Confirm Factorio Upgrade — ${server.name}`}
        message={
          previewData
            ? `Upgrade ${server.name} from ${previewData.currentVersion ?? previewData.currentImage} to ${previewData.targetVersion ?? previewData.targetImage}?\n\n` +
              `Pipeline:\n` +
              `1. Pull target image (${previewData.targetImage}) before touching the running server.\n` +
              `2. ${previewData.requiresStop ? 'Gracefully stop the running container.' : 'Verify the container remains stopped.'}\n` +
              `3. Create and verify a protected pre-upgrade backup (Factorio saves are forward-compatible only).\n` +
              `4. Recreate the container preserving mounts, ports, environment, networks, labels, and registration.\n` +
              `5. Start the upgraded container and verify Docker health & startup logs.\n` +
              `6. On failure or timeout, automatically downgrade to the previous imageId and restore the protected pre-upgrade backup.`
            : ''
        }
        banner={
          previewData && (previewData.modCompatibilityWarnings?.length > 0 || previewData.failedVersionBlocked) ? (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-100 space-y-1">
              <div className="font-semibold text-amber-300">Warnings</div>
              {previewData.failedVersionBlocked && (
                <p>This version previously failed verification and was auto-rolled back.</p>
              )}
              {previewData.modCompatibilityWarnings?.map((w, i) => (
                <p key={i}>• {w.message}</p>
              ))}
            </div>
          ) : null
        }
        details={
          previewData
            ? `Current imageId: ${previewData.currentImageId}\nTarget image: ${previewData.targetImage}\nBackup required: yes (protected)`
            : null
        }
        confirmLabel="Start Managed Upgrade"
        tone="amber"
        busy={upgrading}
        onCancel={() => setPreviewData(null)}
        onConfirm={handleConfirmUpgrade}
      />
    </div>
  );
}
