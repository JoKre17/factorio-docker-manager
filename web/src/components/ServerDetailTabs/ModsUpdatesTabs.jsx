import React, { useEffect, useState } from 'react';
import { ArrowUpCircle, Blocks, CheckCircle2, Info, Package } from 'lucide-react';
import { apiJson } from '../../api.js';
import { BUNDLED_DLC_MODS } from '../../utils/format.js';

export function ModsTab({ server }) {
  const [latestBackup, setLatestBackup] = useState(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let active = true;
    if (!server?.adopted) return undefined;
    setLoading(true);
    apiJson(`/api/servers/${server.id}/backups`)
      .then((data) => {
        if (!active) return;
        const complete = (data.backups || [])
          .filter((b) => b.status === 'complete')
          .sort((a, b) => ((a.completedAt || a.id) < (b.completedAt || b.id) ? 1 : -1));
        setLatestBackup(complete[0] || null);
      })
      .catch(() => {
        if (active) setLatestBackup(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [server?.id, server?.adopted]);

  const modFiles = latestBackup?.mods?.files ?? [];
  const customMods = modFiles.filter((f) => /\.zip$/i.test(f.name));
  const enabledNames = latestBackup?.mods?.enabledMods ?? [];

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-100">
        <div className="flex items-start gap-3">
          <Blocks className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
          <div>
            <div className="font-semibold">Phase 3 Roadmap: Shared Mod Library &amp; Per-Server Deployment</div>
            <p className="mt-1 text-xs text-amber-200/90">
              Centralized mod uploads (<code className="font-mono">.manager/mods-library/</code>), safe <code className="font-mono">info.json</code>{' '}
              inspection without archive extraction, per-server enable/disable with protected backups, and pre-upgrade compatibility checks
              are planned for Phase 3 (Feature 16).
            </p>
          </div>
        </div>
      </div>

      <div className="card space-y-4 p-5">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-100">Current Mod Inventory (from Latest Complete Backup)</h3>
          {latestBackup && (
            <span className="font-mono text-xs text-slate-400">Snapshot: {latestBackup.id}</span>
          )}
        </div>

        {loading ? (
          <p className="text-xs text-slate-400">Reading latest backup manifest...</p>
        ) : !latestBackup ? (
          <div className="flex items-center gap-2 rounded-lg border border-[#2a3441] bg-[#0f1419] p-4 text-xs text-slate-400">
            <Info className="h-4 w-4 text-slate-500" />
            <span>Create an offline backup to inspect recorded mod hashes and enabled mod-list entries for this server.</span>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            <div className="rounded-lg border border-[#2a3441] bg-[#0f1419]/70 p-4">
              <div className="mb-2 text-xs font-semibold text-slate-300">
                Enabled Mods in mod-list.json ({enabledNames.length})
              </div>
              {enabledNames.length === 0 ? (
                <p className="text-xs text-slate-500">None recorded</p>
              ) : (
                <ul className="space-y-1.5 text-xs">
                  {enabledNames.map((modName) => (
                    <li key={modName} className="flex items-center justify-between rounded bg-[#161c24] px-2.5 py-1.5">
                      <span className="font-mono text-slate-200">{modName}</span>
                      {BUNDLED_DLC_MODS.has(modName) ? (
                        <span className="rounded bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-300">Bundled DLC / Base</span>
                      ) : (
                        <span className="rounded bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-300">Custom</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-lg border border-[#2a3441] bg-[#0f1419]/70 p-4">
              <div className="mb-2 text-xs font-semibold text-slate-300">
                Archived Custom Mod Files ({customMods.length})
              </div>
              {customMods.length === 0 ? (
                <p className="text-xs text-slate-500">No custom .zip archives in /factorio/mods</p>
              ) : (
                <ul className="space-y-1.5 text-xs">
                  {customMods.map((file) => (
                    <li key={file.name} className="rounded bg-[#161c24] px-2.5 py-1.5">
                      <div className="flex items-center gap-2 font-mono text-slate-200">
                        <Package className="h-3.5 w-3.5 text-amber-400" />
                        <span>{file.name}</span>
                      </div>
                      {file.sha256 && (
                        <div className="mt-0.5 font-mono text-[10px] text-slate-500">
                          sha256: {file.sha256.slice(0, 24)}…
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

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
