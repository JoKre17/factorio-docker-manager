import React from 'react';
import {
  Archive,
  ArrowRight,
  ArrowUpCircle,
  Check,
  Network,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Square,
  Trash2,
} from 'lucide-react';
import { OperationBanner, OwnershipBadge, StateBadge } from './StatusBadges.jsx';
import { OnlinePlayersPill, useRconStatus } from './RconStatus.jsx';
import { canOfferBackup, isServerStopped } from '../utils/format.js';

function ServerRconPill({ server }) {
  const { rcon } = useRconStatus(server);
  return <OnlinePlayersPill rcon={rcon} />;
}

export function ServersOverview({
  servers,
  loading,
  error,
  lastUpdated,
  busyAction,
  wideMode = false,
  onRefresh,
  onSelectServer,
  onCreateServer,
  actions,
}) {
  const runningCount = servers.filter((s) => s.state === 'running').length;
  const adoptedCount = servers.filter((s) => s.adopted).length;
  const discoveredCount = servers.length - adoptedCount;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-slate-100">Servers</h2>
          <p className="mt-1 text-sm text-slate-400">
            Explicit adoption, verified ownership checks, lifecycle controls, and isolated data operations.
            {lastUpdated && (
              <span className="ml-2 text-xs text-slate-500">
                Updated {new Date(lastUpdated).toLocaleTimeString()}
              </span>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={onRefresh} disabled={loading} className="btn-secondary">
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button type="button" onClick={onCreateServer} className="btn-primary">
            <Plus className="h-4 w-4" />
            Create Server
          </button>
        </div>
      </div>

      {/* Summary metrics */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="card p-4">
          <div className="text-xs font-medium text-slate-400">Total Discovered</div>
          <div className="mt-1 text-2xl font-bold text-slate-100">{servers.length}</div>
        </div>
        <div className="card p-4">
          <div className="text-xs font-medium text-slate-400">Running</div>
          <div className="mt-1 text-2xl font-bold text-emerald-400">{runningCount}</div>
        </div>
        <div className="card p-4">
          <div className="text-xs font-medium text-slate-400">Adopted</div>
          <div className="mt-1 text-2xl font-bold text-amber-400">{adoptedCount}</div>
        </div>
        <div className="card p-4">
          <div className="text-xs font-medium text-slate-400">Unadopted Candidates</div>
          <div className="mt-1 text-2xl font-bold text-slate-300">{discoveredCount}</div>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200" role="alert">
          Unable to load servers: {error}
        </div>
      )}

      {!loading && servers.length === 0 && !error ? (
        <div className="card flex flex-col items-center justify-center gap-3 p-12 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-[#1e2631] text-slate-400">
            <Server className="h-6 w-6" />
          </div>
          <div>
            <h3 className="text-base font-semibold text-slate-200">No Factorio containers discovered</h3>
            <p className="mt-1 max-w-md text-sm text-slate-400">
              Only containers with an official <code className="text-amber-300">factoriotools/factorio</code> image reference are shown.
              Create a new server or start a matching container on this Docker host.
            </p>
          </div>
          <button type="button" onClick={onCreateServer} className="btn-primary mt-2">
            <Plus className="h-4 w-4" />
            Create Factorio Server
          </button>
        </div>
      ) : (
        <div className={`grid gap-4 ${wideMode ? 'lg:grid-cols-2 2xl:grid-cols-3' : 'lg:grid-cols-2'}`}>
          {servers.map((server) => {
            const net = server.networking;
            const gameEp = [...(net?.published ?? []), ...(net?.configured ?? [])].find(
              (ep) => ep.role === 'game' && ep.protocol === 'udp',
            );
            const hasPortConflict = Boolean(net?.conflicts?.length);
            const lifecycleActions = server.lifecycle?.actions ?? {};

            return (
              <div key={server.id} className="card flex flex-col justify-between gap-4 p-5 transition hover:border-[#3b495b]">
                <div className="space-y-3.5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onSelectServer(server.id)}
                          className="truncate text-left text-lg font-bold text-slate-100 hover:text-amber-400"
                        >
                          {server.name}
                        </button>
                        <span className="rounded bg-[#0f1419] px-2 py-0.5 font-mono text-xs text-slate-400">
                          {server.id.slice(0, 12)}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400">
                        <span className="font-mono text-slate-300">{server.image}</span>
                        <span>Factorio {server.version ?? 'unknown'}</span>
                        <span>Restart: {server.restartPolicy ?? 'unknown'}</span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <StateBadge state={server.state} />
                      <OwnershipBadge server={server} />
                      {server.updateStatus?.updateAvailable && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-300">
                          <ArrowUpCircle className="h-3.5 w-3.5" />
                          Update available: {server.version ?? server.updateStatus.currentVersion ?? 'unknown'} → {server.updateStatus.targetVersion}
                        </span>
                      )}
                      <ServerRconPill server={server} />
                    </div>
                  </div>

                  {/* Network & Port Summary */}
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[#2a3441] bg-[#0f1419]/70 px-3 py-2 text-xs text-slate-300">
                    <Network className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <span>
                      Mode: <strong className="text-slate-100">{net?.networkMode ?? server.networkMode ?? 'unknown'}</strong>
                    </span>
                    <span className="text-slate-600">·</span>
                    <span>
                      LAN:{' '}
                      <strong className="font-mono text-emerald-300">
                        {net?.localEndpoints?.length
                          ? net.localEndpoints.map((ep) => ep.address).join(' / ')
                          : (gameEp?.address || 'not published')}
                      </strong>
                    </span>
                    {net?.advertised?.endpoints?.[0] && (
                      <>
                        <span className="text-slate-600">·</span>
                        <span>
                          Public:{' '}
                          <strong className="font-mono text-amber-300">
                            {net.advertised.endpoints[0].address}
                          </strong>
                          {net.advertised.endpoints[0].hasPort === false && (
                            <span className="ml-1 text-[10px] text-sky-300">(SRV)</span>
                          )}
                        </span>
                      </>
                    )}
                    <span className="text-slate-600">·</span>
                    <span className={net?.rcon?.exposed ? 'font-medium text-red-400' : 'text-emerald-400'}>
                      {net?.rcon?.exposed ? 'RCON exposed!' : 'RCON private'}
                    </span>
                    {hasPortConflict && (
                      <span className="ml-auto font-medium text-red-400">
                        {net.conflicts.length} port conflict(s)
                      </span>
                    )}
                  </div>

                  {server.adopted && server.managementBlocked && (
                    <p className="text-xs text-amber-300/90">{server.managementBlockReason}</p>
                  )}

                  {server.lifecycle?.restartPolicyWarning && (
                    <p className="text-xs text-amber-300">{server.lifecycle.restartPolicyWarning}</p>
                  )}

                  {server.operation?.selection && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs text-sky-200">
                      <span>
                        Selected fixed save: <strong className="font-mono">{server.operation.selection.target}</strong>
                      </span>
                      {server.state === 'exited' && (
                        <button
                          type="button"
                          disabled={busyAction}
                          onClick={() => actions.reviewSelection(server)}
                          className="btn-secondary btn-sm"
                        >
                          Review selected save
                        </button>
                      )}
                    </div>
                  )}

                  <OperationBanner
                    server={server}
                    busyAction={busyAction}
                    onAcknowledge={actions.acknowledge}
                    onPreviewRollback={actions.previewRollback}
                  />
                </div>

                {/* Action Footer */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#2a3441] pt-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {!server.adopted ? (
                      <button
                        type="button"
                        disabled={busyAction}
                        onClick={() => actions.adopt(server)}
                        className="btn-primary btn-sm"
                      >
                        <Check className="h-3.5 w-3.5" />
                        Adopt
                      </button>
                    ) : (
                      <>
                        {lifecycleActions.start?.available && (
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => actions.lifecycleOp(server, 'start', lifecycleActions.start)}
                            className="btn-primary btn-sm"
                          >
                            <Play className="h-3.5 w-3.5" />
                            Start
                          </button>
                        )}
                        {lifecycleActions.stop?.available && (
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => actions.lifecycleOp(server, 'stop', lifecycleActions.stop)}
                            className="btn-danger btn-sm"
                          >
                            <Square className="h-3.5 w-3.5" />
                            Stop
                          </button>
                        )}
                        {lifecycleActions.restart?.available && (
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => actions.lifecycleOp(server, 'restart', lifecycleActions.restart)}
                            className="btn-secondary btn-sm"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            Restart
                          </button>
                        )}
                        {canOfferBackup(server) && (
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => actions.backup(server)}
                            className="btn-secondary btn-sm"
                          >
                            <Archive className="h-3.5 w-3.5" />
                            Backup
                          </button>
                        )}
                        {server.reviewToken && (
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => actions.reviewDrift(server)}
                            className="btn-primary btn-sm"
                          >
                            Review Drift
                          </button>
                        )}
                        {(server.registrationStatus === 'missing' || server.state !== 'running') && (
                          <button
                            type="button"
                            disabled={busyAction}
                            onClick={() => actions.unregister(server)}
                            className="btn-ghost btn-sm text-slate-400 hover:text-red-300"
                          >
                            {server.registrationStatus === 'missing' ? 'Forget' : 'Unregister'}
                          </button>
                        )}
                      </>
                    )}

                    {server.registrationStatus !== 'missing' && isServerStopped(server) && (
                      <button
                        type="button"
                        disabled={busyAction}
                        onClick={() => actions.removeContainer(server)}
                        className="btn-ghost btn-sm text-slate-400 hover:text-red-300"
                        title="Remove stopped container"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => onSelectServer(server.id)}
                    className="btn-secondary btn-sm ml-auto"
                  >
                    Manage
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
