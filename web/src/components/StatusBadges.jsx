import React from 'react';
import { AlertTriangle, CheckCircle2, HelpCircle, Loader2, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react';

export function StateBadge({ state }) {
  const styles = {
    running: 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300',
    exited: 'border-slate-500/30 bg-slate-500/15 text-slate-300',
    created: 'border-sky-500/30 bg-sky-500/15 text-sky-300',
    missing: 'border-red-500/30 bg-red-500/15 text-red-300',
  };
  const labels = {
    running: 'Running',
    exited: 'Stopped',
    created: 'Created',
    missing: 'Missing',
  };
  const dotColors = {
    running: 'bg-emerald-400',
    exited: 'bg-slate-400',
    created: 'bg-sky-400',
    missing: 'bg-red-400',
  };

  const cls = styles[state] || 'border-amber-500/30 bg-amber-500/15 text-amber-300';
  const label = labels[state] || state || 'Unknown';
  const dot = dotColors[state] || 'bg-amber-400';

  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${cls}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
      {label}
    </span>
  );
}

export function OwnershipBadge({ server }) {
  if (!server?.adopted) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-slate-600/50 bg-slate-800/70 px-2.5 py-0.5 text-xs font-medium text-slate-300">
        <HelpCircle className="h-3.5 w-3.5 text-slate-400" />
        Discovered
      </span>
    );
  }
  if (server.registrationStatus === 'missing') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-red-500/30 bg-red-500/15 px-2.5 py-0.5 text-xs font-medium text-red-300">
        <XCircle className="h-3.5 w-3.5" />
        Container missing
      </span>
    );
  }
  const hasConflict = Boolean(server.ownership?.conflicts?.length) || Boolean(server.networking?.conflicts?.length);
  if (hasConflict) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-red-500/30 bg-red-500/15 px-2.5 py-0.5 text-xs font-medium text-red-300">
        <ShieldAlert className="h-3.5 w-3.5" />
        Conflict
      </span>
    );
  }
  if (server.drift?.length) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-300">
        <AlertTriangle className="h-3.5 w-3.5" />
        Drift detected
      </span>
    );
  }
  if (server.ownership?.status === 'verified') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
        <ShieldCheck className="h-3.5 w-3.5" />
        Verified
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-300">
      <AlertTriangle className="h-3.5 w-3.5" />
      Unverified
    </span>
  );
}

export function OperationBanner({ server, onAcknowledge, onPreviewRollback, busyAction }) {
  const op = server?.operation;
  if (!op) return null;

  const isRunning = op.status === 'running';
  const isAttention = ['failed', 'uncertain', 'interrupted'].includes(op.status) || op.needsAcknowledgement;
  const rollbackIds =
    op.rollbackRestoreIds?.length &&
    server.state === 'exited' &&
    server.ownership?.status === 'verified' &&
    !(server.drift?.length)
      ? op.rollbackRestoreIds
      : [];
  const rollbackTargetsById = new Map((op.rollbackTargets || []).map((target) => [target.id, target]));
  const rollbackTargets = rollbackIds.map((restoreId) => (
    rollbackTargetsById.get(restoreId) ?? { id: restoreId, label: `Change (${restoreId.slice(0, 8)})` }
  ));

  const tone = isRunning
    ? 'border-amber-500/40 bg-amber-500/10 text-amber-100'
    : isAttention
      ? 'border-red-500/40 bg-red-500/10 text-red-100'
      : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-100';

  return (
    <div className={`rounded-xl border p-3.5 text-xs ${tone}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium">
          {isRunning ? (
            <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
          ) : isAttention ? (
            <AlertTriangle className="h-4 w-4 text-red-400" />
          ) : (
            <CheckCircle2 className="h-4 w-4 text-emerald-400" />
          )}
          <span className="uppercase tracking-wide">
            {op.action} — {op.status}
            {isRunning && op.phase ? ` (${op.phase})` : ''}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {op.needsAcknowledgement && (
            <button
              type="button"
              disabled={busyAction}
              onClick={() => onAcknowledge?.(server, op.id)}
              className="btn-danger btn-sm"
            >
              Acknowledge result
            </button>
          )}
          {rollbackTargets.map((target) => (
            <button
              key={target.id}
              type="button"
              disabled={busyAction}
              onClick={() => onPreviewRollback?.(server, target.id, target)}
              className="btn-secondary btn-sm"
            >
              Roll back before: {target.label}
            </button>
          ))}
        </div>
      </div>
      {op.message && <p className="mt-1.5 text-slate-200">{op.message}</p>}
      {op.warnings?.length > 0 && (
        <p className="mt-1 text-amber-300">Warnings: {op.warnings.join(' ')}</p>
      )}
    </div>
  );
}
