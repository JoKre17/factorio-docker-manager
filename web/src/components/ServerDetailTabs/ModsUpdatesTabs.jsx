import React from 'react';
import { ArrowUpCircle, CheckCircle2 } from 'lucide-react';
export { ModsTab } from './ModsTab.jsx';

export function UpdatesTab({ server }) {
  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-4 text-sm text-sky-100">
        <div className="flex items-start gap-3">
          <ArrowUpCircle className="mt-0.5 h-5 w-5 shrink-0 text-sky-400" />
          <div>
            <div className="font-semibold">Phase 4 Roadmap: Patch Checking &amp; Auto-Rollback Upgrades</div>
            <p className="mt-1 text-xs text-sky-200/90">
              Periodic upstream Factorio release checks, 1-click and player/window-gated unattended upgrades, safe container recreation
              with protected pre-upgrade backups, and automatic downgrade + backup restore on startup health failure are planned for Phase 4 (Feature 17).
            </p>
          </div>
        </div>
      </div>

      <div className="card space-y-4 p-5">
        <h3 className="text-sm font-semibold text-slate-100">Current Image &amp; Version Pinning</h3>
        <dl className="grid gap-3 sm:grid-cols-2 text-xs">
          <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] p-3">
            <dt className="text-slate-400">Configured Image Reference</dt>
            <dd className="mt-1 font-mono font-medium text-slate-100">{server.image}</dd>
          </div>
          <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] p-3">
            <dt className="text-slate-400">Detected Factorio Version</dt>
            <dd className="mt-1 flex items-center gap-1.5 font-medium text-emerald-300">
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>{server.version ?? 'unknown'}</span>
            </dd>
          </div>
          <div className="rounded-lg border border-[#2a3441] bg-[#0f1419] p-3 sm:col-span-2">
            <dt className="text-slate-400">Pinned Image Digest (imageId)</dt>
            <dd className="mt-1 break-all font-mono text-slate-300">{server.imageId ?? 'unknown'}</dd>
          </div>
        </dl>
      </div>
    </div>
  );
}
