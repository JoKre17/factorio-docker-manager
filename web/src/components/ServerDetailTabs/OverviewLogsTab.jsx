import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  HardDrive,
  History,
  Network,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Terminal,
  Trash2,
} from 'lucide-react';
import { apiJson } from '../../api.js';
import { RconControlsCard } from '../RconStatus.jsx';
import { formatLocalTime } from '../../utils/format.js';

export function OverviewLogsTab({ server, busyAction, actions, wideMode = false }) {
  const [logsText, setLogsText] = useState('');
  const [logsTruncated, setLogsTruncated] = useState(false);
  const [logsUpdatedAt, setLogsUpdatedAt] = useState(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState('');
  const abortRef = useRef(null);

  const [historyData, setHistoryData] = useState(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [copiedAddr, setCopiedAddr] = useState('');

  function copyAddress(value) {
    if (!value) return;
    navigator.clipboard?.writeText(value).then(() => {
      setCopiedAddr(value);
      setTimeout(() => setCopiedAddr((curr) => (curr === value ? '' : curr)), 2000);
    }).catch(() => {});
  }

  const loadLogs = useCallback(async () => {
    if (!server || server.registrationStatus === 'missing') return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLogsLoading(true);
    setLogsError('');
    try {
      const data = await apiJson(`/api/servers/${server.id}/logs`, { signal: controller.signal });
      if (abortRef.current !== controller) return;
      setLogsText(data.text || '');
      setLogsTruncated(Boolean(data.truncated));
      setLogsUpdatedAt(new Date());
    } catch (err) {
      if (controller.signal.aborted) return;
      setLogsError(`${err.message}. Refresh to retry.`);
    } finally {
      if (abortRef.current === controller) {
        setLogsLoading(false);
      }
    }
  }, [server?.id, server?.registrationStatus]);

  const loadHistory = useCallback(async () => {
    if (!server?.adopted) {
      setHistoryData(null);
      return;
    }
    setHistoryLoading(true);
    setHistoryError('');
    try {
      const data = await apiJson(`/api/servers/${server.id}/history`);
      setHistoryData(data);
    } catch (err) {
      setHistoryError(err.message);
    } finally {
      setHistoryLoading(false);
    }
  }, [server?.id, server?.adopted]);

  useEffect(() => {
    loadLogs();
    return () => abortRef.current?.abort();
  }, [loadLogs]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory, server?.operation?.id, server?.operation?.status]);

  const net = server.networking;
  const formatEndpoint = (ep) =>
    `${ep.role}: ${ep.address}${ep.source === 'host-network' ? ' [host]' : ` → ${ep.containerPort}/${ep.protocol}`}`;

  const gameUdpEp = [...(net?.published ?? []), ...(net?.configured ?? [])].find(
    (ep) => ep.role === 'game' && ep.protocol === 'udp' && ep.hostPort !== null,
  );

  const canRollbackNow = (
    server.state === 'exited'
    && server.ownership?.status === 'verified'
    && !(server.drift?.length)
  );

  const statusPillClass = (status) => {
    if (status === 'succeeded') return 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300';
    if (status === 'running') return 'border-amber-500/30 bg-amber-500/15 text-amber-300';
    return 'border-red-500/30 bg-red-500/15 text-red-300';
  };

  const logsCard = (
    <div className={`card overflow-hidden ${wideMode ? '2xl:sticky 2xl:top-6' : ''}`}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2a3441] px-5 py-3.5">
        <div className="flex items-center gap-2">
          <Terminal className="h-4 w-4 text-amber-400" />
          <h3 className="text-sm font-semibold text-slate-100">Docker Container Logs</h3>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => { setLogsText(''); setLogsUpdatedAt(null); setLogsError(''); }}
            className="btn-ghost btn-sm"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear
          </button>
          <button
            type="button"
            disabled={logsLoading || server.registrationStatus === 'missing'}
            onClick={loadLogs}
            className="btn-secondary btn-sm"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${logsLoading ? 'animate-spin' : ''}`} />
            {logsLoading ? 'Loading...' : 'Refresh Logs'}
          </button>
        </div>
      </div>

      <div className="border-b border-[#2a3441] bg-[#1e2631]/40 px-5 py-2 text-xs text-slate-400">
        Logs may contain credentials or sensitive information. Bounded snapshot (latest 200 lines / up to 256 KiB).
        {logsTruncated && <span className="ml-2 font-medium text-amber-300">Output truncated to recent bytes.</span>}
        {logsUpdatedAt && <span className="ml-2 text-slate-300">Updated {logsUpdatedAt.toLocaleTimeString()}</span>}
      </div>

      {logsError && (
        <div className="m-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
          Unable to load logs: {logsError}
        </div>
      )}

      <pre className={`overflow-auto bg-[#0f1419] p-4 font-mono text-xs leading-relaxed text-slate-200 whitespace-pre-wrap break-words ${wideMode ? 'max-h-[44rem]' : 'max-h-96'}`}>
        {server.registrationStatus === 'missing'
          ? 'Logs unavailable because the registered container is missing.'
          : logsLoading && !logsText
            ? 'Loading recent logs...'
            : logsText || '(no log output returned)'}
      </pre>
    </div>
  );

  const historyCard = server.adopted ? (
    <div className="card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2a3441] px-5 py-3.5">
        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-amber-400" />
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Server Activity &amp; Rollback History</h3>
            <p className="text-xs text-slate-400">
              Recent actions performed on this server. Changes that replaced server files include a rollback point to restore the prior state.
            </p>
          </div>
        </div>
        <button type="button" onClick={loadHistory} disabled={historyLoading} className="btn-secondary btn-sm">
          <RefreshCw className={`h-3.5 w-3.5 ${historyLoading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {historyError && (
        <div className="m-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
          Unable to load history: {historyError}
        </div>
      )}

      {!historyLoading && (!historyData?.entries || historyData.entries.length === 0) ? (
        <div className="p-5 text-xs text-slate-400">No recorded operations or audit events yet for this server.</div>
      ) : (
        <div className="max-h-96 divide-y divide-[#2a3441] overflow-y-auto">
          {(historyData?.entries || []).map((entry) => (
            <div key={entry.id} className="flex flex-wrap items-start justify-between gap-3 px-5 py-3 text-xs hover:bg-[#1e2631]/40">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-slate-100">{entry.label}</span>
                  <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium uppercase ${statusPillClass(entry.status)}`}>
                    {entry.status}
                  </span>
                  {entry.timestamp && (
                    <span className="text-[11px] text-slate-400">{formatLocalTime(entry.timestamp)}</span>
                  )}
                  {entry.directories?.length > 0 && (
                    <span className="rounded bg-[#0f1419] px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                      {entry.directories.join(', ')}
                    </span>
                  )}
                </div>
                {entry.message && (
                  <p className="text-slate-300 line-clamp-2">{entry.message}</p>
                )}
              </div>

              {entry.rollbackAvailable && (
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <button
                    type="button"
                    disabled={busyAction || !canRollbackNow}
                    onClick={() => actions.previewRollback(server, entry.rollbackId, entry)}
                    className="btn-secondary btn-sm"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Roll back before this change
                  </button>
                  {!canRollbackNow && (
                    <span className="text-[10px] text-amber-300/90">
                      {server.state !== 'exited' ? 'Stop server to roll back' : 'Verify ownership & clear drift to roll back'}
                    </span>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  ) : null;

  return (
    <div className={wideMode ? 'grid gap-6 2xl:grid-cols-12' : 'space-y-6'}>
      <div className={wideMode ? 'space-y-6 2xl:col-span-7' : 'space-y-6'}>
        <RconControlsCard server={server} />

        {/* Status & Ownership Grid */}
        <div className="grid gap-4 md:grid-cols-2">
          <div className="card space-y-3 p-5">
            <h3 className="text-sm font-semibold text-slate-100">Container Diagnostics</h3>
            <dl className="grid grid-cols-2 gap-y-2 text-xs">
              <dt className="text-slate-400">Docker State</dt>
              <dd className="font-medium text-slate-100">{server.state}</dd>
              <dt className="text-slate-400">Docker Health</dt>
              <dd className="text-slate-200">{server.health ?? 'not available'}</dd>
              <dt className="text-slate-400">Factorio Readiness</dt>
              <dd className="text-amber-300">not verified</dd>
              <dt className="text-slate-400">Exit Code</dt>
              <dd className="font-mono text-slate-200">{server.exitCode === null ? '—' : server.exitCode}</dd>
              <dt className="text-slate-400">Restart Policy</dt>
              <dd className="text-slate-200">{server.restartPolicy ?? 'unknown'}</dd>
              <dt className="text-slate-400">Image</dt>
              <dd className="truncate font-mono text-slate-200" title={server.image}>{server.image}</dd>
            </dl>
            {server.lifecycle?.restartPolicyWarning && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-200">
                {server.lifecycle.restartPolicyWarning}
              </div>
            )}
          </div>

          <div className="card space-y-3 p-5">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-100">Ownership, Drift &amp; Mounts</h3>
              {server.reviewToken && (
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => actions.reviewDrift(server)}
                  className="btn-primary btn-sm"
                >
                  Review &amp; Accept Drift
                </button>
              )}
            </div>

            <p className="text-xs text-slate-300">
              {server.adopted
                ? server.managementBlockReason
                : 'This container is discovered only. Adopt it to record its snapshot and enable verified checks.'}
            </p>

            {server.ownership && (
              <div className="rounded-lg border border-[#2a3441] bg-[#0f1419]/70 p-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span>
                      <span className="text-slate-400">Ownership: </span>
                      <strong
                        className={
                          server.ownership.status === 'verified'
                            ? 'text-emerald-300'
                            : server.ownership.status === 'conflict'
                              ? 'text-red-300'
                              : 'text-amber-300'
                        }
                      >
                        {server.ownership.status}
                      </strong>
                    </span>
                    {server.ownership.sharedHostMode && (
                      <span
                        className="rounded border border-sky-500/35 bg-sky-500/10 px-1.5 py-0.5 text-[11px] font-medium text-sky-200"
                        title="ALLOW_SHARED_HOST is enabled: disjoint mounts on unrelated containers and exited previous manager Swarm tasks are ignored, while overlaps and symlinks under the dedicated data root remain enforced."
                      >
                        Shared-host mode
                      </span>
                    )}
                  </div>
                  {(server.ownership.conflicts?.length > 0 || server.ownership.issues?.length > 0) && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      {server.ownership.conflicts?.length > 0 && (
                        <span className="rounded bg-red-500/15 px-1.5 py-0.5 font-medium text-red-300">
                          {server.ownership.conflicts.length} conflict{server.ownership.conflicts.length === 1 ? '' : 's'}
                        </span>
                      )}
                      {server.ownership.issues?.length > 0 && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-300">
                          {server.ownership.issues.length} issue{server.ownership.issues.length === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {server.ownership.diagnostics?.length > 0 ? (
                  <ul className="mt-2.5 space-y-2">
                    {server.ownership.diagnostics.map((diag, idx) => {
                      const isConflict = diag.severity === 'conflict';
                      const scopeLabel = diag.scope === 'server'
                        ? 'This Server'
                        : diag.scope === 'manager'
                          ? 'Manager'
                          : 'Other Container';
                      const resolutionBadge = diag.resolution === 'manager-logic'
                        ? { label: 'Needs manager logic', cls: 'border-violet-500/40 bg-violet-500/15 text-violet-200' }
                        : diag.resolution === 'host-or-manager'
                          ? { label: 'Host cleanup or manager logic', cls: 'border-amber-500/40 bg-amber-500/15 text-amber-200' }
                          : { label: 'Fix on host', cls: 'border-sky-500/40 bg-sky-500/15 text-sky-200' };
                      const containerParts = [
                        diag.containerName,
                        diag.containerId,
                        diag.containerState,
                      ].filter(Boolean);
                      const mountDisplay = diag.mountType === 'volume'
                        ? `volume "${diag.volumeName ?? 'unnamed'}" -> ${diag.mountDestination ?? '?'}`
                        : diag.mountType === 'bind'
                          ? `bind "${diag.mountSource ?? '?'}" -> ${diag.mountDestination ?? '?'}`
                          : diag.mountDestination
                            ? `${diag.mountType ?? 'mount'} -> ${diag.mountDestination}`
                            : null;

                      return (
                        <li
                          key={`${diag.code}-${diag.containerId ?? ''}-${diag.mountDestination ?? ''}-${idx}`}
                          className={`rounded-md border p-2.5 ${
                            isConflict
                              ? 'border-red-500/35 bg-red-950/20'
                              : 'border-amber-500/30 bg-amber-950/15'
                          }`}
                        >
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                            <span
                              className={`rounded px-1.5 py-0.5 font-semibold uppercase tracking-wide ${
                                isConflict ? 'bg-red-500/20 text-red-200' : 'bg-amber-500/20 text-amber-200'
                              }`}
                            >
                              {isConflict ? 'Conflict' : 'Issue'}
                            </span>
                            <span className="rounded border border-slate-600/60 bg-slate-800/80 px-1.5 py-0.5 text-slate-200">
                              {scopeLabel}
                            </span>
                            <span className={`rounded border px-1.5 py-0.5 ${resolutionBadge.cls}`}>
                              {resolutionBadge.label}
                            </span>
                            {containerParts.length > 0 && (
                              <span className="font-mono text-slate-300">
                                {containerParts[0]}
                                {containerParts.length > 1 ? ` (${containerParts.slice(1).join(' · ')})` : ''}
                              </span>
                            )}
                          </div>

                          {mountDisplay && (
                            <div className="mt-1.5 break-all rounded bg-[#090d11]/80 px-2 py-1 font-mono text-[11px] text-slate-300">
                              {mountDisplay}
                            </div>
                          )}

                          <p className={`mt-1.5 ${isConflict ? 'text-red-200' : 'text-amber-100'}`}>
                            {diag.message}
                          </p>

                          {diag.hint && (
                            <p className="mt-1.5 border-l-2 border-slate-600 pl-2 text-[11px] leading-relaxed text-slate-300">
                              {diag.hint}
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  [...(server.ownership.conflicts ?? []), ...(server.ownership.issues ?? [])].length > 0 && (
                    <ul className="mt-2 list-disc space-y-1 pl-4 text-red-300">
                      {[...(server.ownership.conflicts ?? []), ...(server.ownership.issues ?? [])].map((entry, idx) => (
                        <li key={idx}>{entry}</li>
                      ))}
                    </ul>
                  )
                )}
              </div>
            )}

            {server.drift?.length > 0 && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-100">
                <div className="font-semibold">Changes since registration:</div>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 font-mono text-[11px]">
                  {server.drift.map((change, idx) => (
                    <li key={idx}>
                      {change.field}: {JSON.stringify(change.previous)} → {JSON.stringify(change.current)}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div>
              <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-400">
                <HardDrive className="h-3.5 w-3.5" />
                <span>Mounts</span>
              </div>
              {server.mounts?.length ? (
                <ul className="space-y-1 text-xs font-mono text-slate-300">
                  {server.mounts.map((mount, idx) => (
                    <li key={idx} className="break-all rounded bg-[#0f1419] px-2.5 py-1.5">
                      {mount.type}: {mount.name ?? mount.source} → {mount.destination}
                      {mount.readWrite ? '' : ' (read-only)'}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-slate-500">No mounts</p>
              )}
            </div>
          </div>
        </div>

        {historyCard}

        {/* Networking & Endpoints Breakdown */}
        <div className="card space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Network className="h-4 w-4 text-amber-400" />
              <h3 className="text-sm font-semibold text-slate-100">Endpoints &amp; Networking</h3>
            </div>
            <span className="rounded-md border border-[#2a3441] bg-[#0f1419] px-2.5 py-0.5 text-xs text-slate-300">
              Mode: <strong>{net?.networkMode ?? server.networkMode ?? 'unknown'}</strong>
              {net?.isHostNetwork ? ' (host network namespace)' : ''}
            </span>
          </div>

          <div className="grid gap-4 md:grid-cols-2 text-xs">
            <div className="rounded-lg border border-[#2a3441] bg-[#0f1419]/70 p-3">
              <div className="mb-1.5 font-semibold text-slate-300">Connect Addresses (Local Network / LAN)</div>
              {net?.localEndpoints?.length ? (
                <ul className="space-y-1.5 text-slate-300">
                  {net.localEndpoints.map((ep, idx) => (
                    <li key={idx} className="flex flex-wrap items-center justify-between gap-2 rounded bg-[#161c24] px-2.5 py-1.5">
                      <div className="flex items-center gap-2">
                        <span className="rounded bg-[#0f1419] px-1.5 py-0.5 text-[10px] font-medium text-slate-400">{ep.label}</span>
                        <span className="font-mono text-emerald-300">{ep.address}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => copyAddress(ep.address)}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-400 hover:bg-[#1e2631] hover:text-slate-100"
                        title="Copy LAN address"
                      >
                        {copiedAddr === ep.address ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                        {copiedAddr === ep.address ? 'Copied' : 'Copy'}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-slate-400">
                  {gameUdpEp ? `Host UDP port ${gameUdpEp.hostPort} (host LAN IP unavailable)` : 'No host UDP port configured'}
                </p>
              )}
            </div>

            <div className="rounded-lg border border-[#2a3441] bg-[#0f1419]/70 p-3">
              <div className="mb-1.5 font-semibold text-slate-300">Public Server Address</div>
              {net?.advertised?.endpoints?.length ? (
                <ul className="space-y-1.5 text-slate-300">
                  {net.advertised.endpoints.map((ep, idx) => (
                    <li key={idx} className="flex flex-wrap items-center justify-between gap-2 rounded bg-[#161c24] px-2.5 py-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-amber-300">{ep.address}</span>
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          ep.hasPort === false
                            ? 'bg-sky-500/15 text-sky-300 border border-sky-500/30'
                            : 'bg-[#0f1419] text-slate-300 border border-[#2a3441]'
                        }`}>
                          {ep.hasPort === false ? 'DNS SRV (no port)' : 'Direct host:port'}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => copyAddress(ep.address)}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-400 hover:bg-[#1e2631] hover:text-slate-100"
                        title="Copy public address"
                      >
                        {copiedAddr === ep.address ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                        {copiedAddr === ep.address ? 'Copied' : 'Copy'}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-slate-400">Not configured (use LAN addresses above)</p>
              )}
            </div>
          </div>

          <div className="grid gap-4 md:grid-cols-2 text-xs">
            <div className="rounded-lg border border-[#2a3441] bg-[#0f1419]/70 p-3">
              <div className="mb-1.5 font-semibold text-slate-300">Configured Endpoints</div>
              <ul className="space-y-1 font-mono text-slate-400">
                {net?.configured?.length
                  ? net.configured.map((ep, idx) => <li key={idx}>{formatEndpoint(ep)}</li>)
                  : <li>None</li>}
              </ul>
            </div>

            <div className="rounded-lg border border-[#2a3441] bg-[#0f1419]/70 p-3">
              <div className="mb-1.5 font-semibold text-slate-300">Published (Live)</div>
              <ul className="space-y-1 font-mono text-slate-400">
                {net?.published?.length
                  ? net.published.map((ep, idx) => <li key={idx}>{formatEndpoint(ep)}</li>)
                  : <li>{server.state === 'running' ? 'None' : `None (container ${server.state})`}</li>}
              </ul>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs">
            {net?.rcon?.exposed ? (
              <div className="flex items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-red-200">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                <div>
                  <div className="font-semibold">RCON Privacy Warning</div>
                  <ul className="mt-1 list-disc pl-4">
                    {(net.rcon.warnings || []).map((w, idx) => <li key={idx}>{w}</li>)}
                  </ul>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-emerald-200">
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                <span>RCON ({net?.rcon?.port ?? 27015}/tcp): private (unpublished or loopback-only)</span>
              </div>
            )}

            {gameUdpEp && (
              <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] px-3 py-2 text-slate-300">
                <span className="text-slate-400">DNS SRV hint: </span>
                <code className="font-mono text-amber-300">
                  _factorio._udp.{net?.advertised?.endpoints?.[0]?.address?.split(':')[0] || '<hostname>'} IN SRV 0 5 {gameUdpEp.hostPort} &lt;target-host&gt;.
                </code>
              </div>
            )}
          </div>

          {net?.conflicts?.length > 0 && (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-200">
              <div className="flex items-center gap-1.5 font-semibold">
                <AlertTriangle className="h-4 w-4 text-red-400" />
                <span>Port Conflicts</span>
              </div>
              <ul className="mt-1 list-disc pl-5">
                {net.conflicts.map((c, idx) => <li key={idx}>{c.message}</li>)}
              </ul>
            </div>
          )}
        </div>
      </div>

      {/* Docker Logs Viewer */}
      <div className={wideMode ? '2xl:col-span-5' : ''}>
        {logsCard}
      </div>
    </div>
  );
}
