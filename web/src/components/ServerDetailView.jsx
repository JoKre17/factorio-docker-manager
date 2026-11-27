import React from 'react';
import {
  Activity,
  Archive,
  ArrowLeft,
  ArrowUpCircle,
  Blocks,
  Check,
  FolderArchive,
  Play,
  RefreshCw,
  RotateCcw,
  Sliders,
  Square,
  Trash2,
} from 'lucide-react';
import { OperationBanner, OwnershipBadge, StateBadge } from './StatusBadges.jsx';
import { OnlinePlayersPill, useRconStatus } from './RconStatus.jsx';
import { OverviewLogsTab } from './ServerDetailTabs/OverviewLogsTab.jsx';
import { SavesWorldsTab } from './ServerDetailTabs/SavesWorldsTab.jsx';
import { ConfigurationTab } from './ServerDetailTabs/ConfigurationTab.jsx';
import { BackupsRetentionTab } from './ServerDetailTabs/BackupsRetentionTab.jsx';
import { ModsTab, UpdatesTab } from './ServerDetailTabs/ModsUpdatesTabs.jsx';
import { canOfferBackup, isServerStopped } from '../utils/format.js';

const TABS = [
  { id: 'overview', label: 'Overview & Logs', icon: Activity },
  { id: 'saves', label: 'Saves & Worlds', icon: FolderArchive },
  { id: 'configuration', label: 'Configuration', icon: Sliders },
  { id: 'backups', label: 'Backups & Retention', icon: Archive },
  { id: 'mods', label: 'Mods', icon: Blocks },
  { id: 'updates', label: 'Updates', icon: ArrowUpCircle },
];

export function ServerDetailView({
  server,
  loading = false,
  wideMode = false,
  activeTab,
  onTabChange,
  onBack,
  onRefresh,
  onServerIdChanged,
  busyAction,
  actions,
}) {
  if (!server) {
    if (loading) {
      return (
        <div className="card p-8 text-center text-sm text-slate-400">
          Loading server details...
        </div>
      );
    }
    return (
      <div className="card p-8 text-center">
        <p className="text-sm text-slate-300">Server not found in the current inventory.</p>
        <button type="button" onClick={onBack} className="btn-secondary mt-4">
          <ArrowLeft className="h-4 w-4" />
          Back to Servers
        </button>
      </div>
    );
  }

  const lifecycleActions = server.lifecycle?.actions ?? {};
  const { rcon } = useRconStatus(server);

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="card space-y-4 p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-400 hover:text-amber-400"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              All Servers
            </button>
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-2xl font-bold text-slate-100">{server.name}</h2>
              <span className="rounded-md bg-[#0f1419] px-2 py-0.5 font-mono text-xs text-slate-400">
                {server.id.slice(0, 12)}
              </span>
              <StateBadge state={server.state} />
              <OwnershipBadge server={server} />
              {server.updateStatus?.updateAvailable && (
                <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-300">
                  <ArrowUpCircle className="h-3.5 w-3.5" />
                  Update available: {server.version ?? server.updateStatus.currentVersion ?? 'unknown'} → {server.updateStatus.targetVersion}
                </span>
              )}
              <OnlinePlayersPill rcon={rcon} />
            </div>
            <p className="text-xs text-slate-400">
              <span className="font-mono text-slate-300">{server.image}</span>
              {' · '}Factorio {server.version ?? 'unknown'}
              {' · '}Restart policy: {server.restartPolicy ?? 'unknown'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={onRefresh} className="btn-secondary btn-sm">
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </button>
            {!server.adopted ? (
              <button type="button" disabled={busyAction} onClick={() => actions.adopt(server)} className="btn-primary btn-sm">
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
                {(server.registrationStatus === 'missing' || server.state !== 'running') && (
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => actions.unregister(server)}
                    className="btn-ghost btn-sm text-slate-400 hover:text-red-300"
                  >
                    {server.registrationStatus === 'missing' ? 'Forget registration' : 'Unregister'}
                  </button>
                )}
              </>
            )}
            {server.registrationStatus !== 'missing' && isServerStopped(server) && (
              <button
                type="button"
                disabled={busyAction}
                onClick={() => actions.removeContainer(server)}
                className="btn-danger btn-sm"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Remove container
              </button>
            )}
          </div>
        </div>

        <OperationBanner
          server={server}
          busyAction={busyAction}
          onAcknowledge={actions.acknowledge}
          onPreviewRollback={actions.previewRollback}
        />

        {/* Tab Bar */}
        <div className="flex flex-wrap gap-1 border-t border-[#2a3441] pt-3">
          {TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onTabChange(tab.id)}
                className={`inline-flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium transition ${
                  active
                    ? 'bg-amber-500 text-slate-950 shadow-sm'
                    : 'text-slate-300 hover:bg-[#1e2631] hover:text-slate-100'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Tab Content */}
      {activeTab === 'overview' && (
        <OverviewLogsTab server={server} busyAction={busyAction} actions={actions} wideMode={wideMode} />
      )}
      {activeTab === 'saves' && (
        <SavesWorldsTab
          server={server}
          busyAction={busyAction}
          actions={actions}
          onRefreshServers={onRefresh}
        />
      )}
      {activeTab === 'configuration' && (
        <ConfigurationTab server={server} busyAction={busyAction} actions={actions} wideMode={wideMode} />
      )}
      {activeTab === 'backups' && (
        <BackupsRetentionTab server={server} busyAction={busyAction} actions={actions} />
      )}
      {activeTab === 'mods' && (
        <ModsTab server={server} busyAction={busyAction} onRefreshServers={onRefresh} />
      )}
      {activeTab === 'updates' && (
        <UpdatesTab
          server={server}
          busyAction={busyAction}
          onRefreshServers={onRefresh}
          onServerIdChanged={onServerIdChanged}
        />
      )}
    </div>
  );
}
