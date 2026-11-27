import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Blocks,
  Cog,
  FileCode2,
  LogOut,
  Maximize2,
  Menu,
  Minimize2,
  PlusCircle,
  ScrollText,
  Server,
  ShieldCheck,
  X,
} from 'lucide-react';
import { apiJson, apiPostJson, fetchRconStatus, rconAnnounce, setCsrfToken, setUnauthorizedHandler } from './api.js';
import { AuditLogView } from './components/AuditLogView.jsx';
import { ConfigTemplatesView } from './components/ConfigTemplatesView.jsx';
import { ConfirmModal } from './components/ConfirmModal.jsx';
import { CreateServerView } from './components/CreateServerView.jsx';
import { LoginView } from './components/LoginView.jsx';
import { ModLibraryView } from './components/ModLibraryView.jsx';
import { ServerDetailView } from './components/ServerDetailView.jsx';
import { ServersOverview } from './components/ServersOverview.jsx';
import { ToastProvider, useToast } from './components/Toast.jsx';
import { ACTION_LABELS } from './utils/format.js';
import { buildRoutePath, parseRoute } from './utils/router.js';

function ManagerApp() {
  const { pushToast } = useToast();

  const [authState, setAuthState] = useState({
    checked: false,
    enabled: false,
    authenticated: false,
    warning: '',
    notice: '',
  });

  const [route, setRoute] = useState(() => parseRoute(typeof window !== 'undefined' ? window.location.pathname : '/'));
  const routeRef = useRef(route);
  routeRef.current = route;
  const { nav, selectedServerId, detailTab } = route;
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [wideMode, setWideMode] = useState(() => {
    try {
      return typeof window !== 'undefined' && window.localStorage?.getItem('fdm.layoutMode') === 'wide';
    } catch {
      return false;
    }
  });

  const toggleWideMode = useCallback(() => {
    setWideMode((prev) => {
      const next = !prev;
      try {
        window.localStorage?.setItem('fdm.layoutMode', next ? 'wide' : 'compact');
      } catch {
        // Ignore storage errors in restricted contexts.
      }
      return next;
    });
  }, []);

  const navigate = useCallback((next, { replace = false } = {}) => {
    const resolved = typeof next === 'function' ? next(routeRef.current) : next;
    const normalized = parseRoute(buildRoutePath(resolved));
    routeRef.current = normalized;
    setRoute(normalized);
    if (typeof window !== 'undefined' && window.history) {
      const targetPath = buildRoutePath(normalized);
      if (window.location.pathname !== targetPath) {
        const method = replace ? 'replaceState' : 'pushState';
        window.history[method](normalized, '', targetPath);
      }
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const initial = parseRoute(window.location.pathname);
    const canonical = buildRoutePath(initial);
    if (window.history && window.location.pathname !== canonical) {
      window.history.replaceState(initial, '', canonical);
    }
    const handlePopState = () => {
      const next = parseRoute(window.location.pathname);
      routeRef.current = next;
      setRoute(next);
      setMobileMenuOpen(false);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const [servers, setServers] = useState([]);
  const [serversLoading, setServersLoading] = useState(false);
  const [serversError, setServersError] = useState('');
  const [lastUpdated, setLastUpdated] = useState(null);

  const [busyAction, setBusyAction] = useState(false);
  const [modalConfig, setModalConfig] = useState(null);

  const loadingRef = useRef(false);
  const lastLoadRef = useRef(0);

  const loadServers = useCallback(async ({ silent = false } = {}) => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    if (!silent) setServersLoading(true);
    try {
      const data = await apiJson('/api/servers');
      const nextServers = data.servers || [];
      setServers(nextServers);
      const currentRoute = routeRef.current;
      if (currentRoute.nav === 'detail' && currentRoute.selectedServerId
        && !nextServers.some((s) => s.id === currentRoute.selectedServerId)) {
        const migrated = nextServers.find((s) => s.operation?.previousServerIds?.includes(currentRoute.selectedServerId));
        if (migrated) {
          navigate({ ...currentRoute, selectedServerId: migrated.id }, { replace: true });
        }
      }
      setServersError('');
      lastLoadRef.current = Date.now();
      setLastUpdated(lastLoadRef.current);
    } catch (err) {
      if (err.status !== 401) {
        setServersError(err.message);
      }
    } finally {
      loadingRef.current = false;
      setServersLoading(false);
    }
  }, [navigate]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthState((prev) => ({
        ...prev,
        authenticated: false,
        notice: 'Session expired or unauthorized; please sign in again.',
      }));
      setServers([]);
    });
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const data = await apiJson('/api/auth/status');
        if (!active) return;
        setCsrfToken(data.csrfToken || null);
        setAuthState({
          checked: true,
          enabled: Boolean(data.enabled),
          authenticated: Boolean(data.authenticated),
          warning: data.warning || '',
          notice: '',
        });
        if (!data.enabled || data.authenticated) {
          await loadServers();
        }
      } catch (err) {
        if (active) {
          setAuthState({ checked: true, enabled: false, authenticated: false, warning: '', notice: '' });
          setServersError(`Unable to check authentication status: ${err.message}`);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [loadServers]);

  const operationRunning = useMemo(
    () => servers.some((s) => s.operation?.status === 'running'),
    [servers],
  );

  useEffect(() => {
    if (!authState.checked) return undefined;
    if (authState.enabled && !authState.authenticated) return undefined;
    const timer = setInterval(() => {
      if (operationRunning || Date.now() - lastLoadRef.current >= 10000) {
        loadServers({ silent: true });
      }
    }, 1500);
    return () => clearInterval(timer);
  }, [authState.checked, authState.enabled, authState.authenticated, operationRunning, loadServers]);

  async function handleLogout() {
    try {
      await apiPostJson('/api/auth/logout', {});
    } catch {
      // Clear local state regardless.
    }
    setCsrfToken(null);
    setServers([]);
    navigate({ nav: 'servers', selectedServerId: null, detailTab: 'overview' }, { replace: true });
    setAuthState((prev) => ({
      ...prev,
      authenticated: false,
      notice: 'Signed out.',
    }));
  }

  const runOperation = useCallback(async (server, action, body) => {
    setBusyAction(true);
    try {
      await apiPostJson(`/api/servers/${server.id}/operations/${action}`, body);
      pushToast(
        action === 'acknowledge'
          ? 'Operation result acknowledged.'
          : `${ACTION_LABELS[action] || action} requested for ${server.name}.`,
        { tone: 'success' },
      );
      await loadServers({ silent: true });
    } catch (err) {
      pushToast(err.message, {
        tone: 'error',
        title: `${ACTION_LABELS[action] || action} failed`,
      });
    } finally {
      setBusyAction(false);
    }
  }, [loadServers, pushToast]);

  const actions = useMemo(() => ({
    runOperation,

    async adopt(server) {
      setBusyAction(true);
      try {
        const data = await apiPostJson(`/api/servers/${server.id}/adopt`, undefined, {
          headers: {},
          body: undefined,
        });
        pushToast(`Registered ${data.registration.name}.`, { tone: 'success' });
        await loadServers({ silent: true });
      } catch (err) {
        pushToast(err.message, { tone: 'error', title: 'Adoption failed' });
      } finally {
        setBusyAction(false);
      }
    },

    lifecycleOp(server, action, entry) {
      const execute = () =>
        runOperation(server, action, {
          token: entry.token,
          confirm: entry.requiresConfirmation ? true : undefined,
        });

      if (!entry.requiresConfirmation) {
        execute();
        return;
      }

      const opId = `${server.id}:${action}:${Date.now()}`;
      const baseMessage =
        `${ACTION_LABELS[action]} ${server.name}? Connected players will be disconnected. The manager will reinspect first and will not change the save selection.` +
        (action === 'stop' ? ' Docker force-kills the server if it has not stopped after the grace period.' : '');

      setModalConfig({
        id: opId,
        title: `${ACTION_LABELS[action]} ${server.name}`,
        message: baseMessage,
        banner: null,
        confirmLabel: ACTION_LABELS[action],
        tone: action === 'stop' ? 'danger' : 'amber',
        onConfirm: async () => {
          setModalConfig(null);
          await execute();
        },
      });

      if ((action === 'stop' || action === 'restart') && server.state === 'running' && server.adopted) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1200);
        fetchRconStatus(server.id, { signal: controller.signal })
          .then((rcon) => {
            if (!rcon?.available || !(rcon.onlineCount > 0)) return;
            const playerList = rcon.players?.length ? `: ${rcon.players.join(', ')}` : '';
            setModalConfig((prev) => {
              if (!prev || prev.id !== opId) return prev;
              return {
                ...prev,
                banner: (
                  <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-200 space-y-2">
                    <div className="font-semibold text-red-300">
                      Warning: {rcon.onlineCount} player{rcon.onlineCount === 1 ? '' : 's'} currently online{playerList}
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await rconAnnounce(
                            server.id,
                            `Server ${action === 'restart' ? 'restarting' : 'stopping'} shortly. Please prepare to disconnect.`,
                          );
                          pushToast('Sent in-game warning announcement via RCON.', { tone: 'success' });
                        } catch (err) {
                          pushToast(err.message, { tone: 'error', title: 'RCON announce failed' });
                        }
                      }}
                      className="btn-secondary btn-sm"
                    >
                      Warn players in-game first
                    </button>
                  </div>
                ),
              };
            });
          })
          .catch(() => {})
          .finally(() => clearTimeout(timer));
      }
    },

    backup(server) {
      const entry = server.lifecycle?.backup;
      if (!entry?.available) return;
      setModalConfig({
        title: `Create offline backup — ${server.name}`,
        message: `Back up ${server.name}? The stopped server's saves, configuration, and mod metadata are copied and verified; the server is never started by this operation.`,
        confirmLabel: 'Create backup',
        tone: 'amber',
        onConfirm: async () => {
          setModalConfig(null);
          await runOperation(server, 'backup', { token: entry.token });
        },
      });
    },

    acknowledge(server, operationId) {
      return runOperation(server, 'acknowledge', { operationId });
    },

    async previewRollback(server, restoreOperationId, targetInfo = null) {
      setBusyAction(true);
      try {
        const preview = await apiJson(
          `/api/servers/${server.id}/operations/${restoreOperationId}/rollback-preview`,
        );
        const currentState = (preview.currentState ?? [])
          .map((entry) => `${entry.name}: ${entry.state} (${entry.fileCount} files, ${entry.totalBytes.toLocaleString()} bytes)`)
          .join('\n');
        const label = targetInfo?.label || 'previous change';
        const stamp = targetInfo?.timestamp || targetInfo?.finishedAt;
        const whenText = stamp ? ` (applied ${new Date(stamp).toLocaleString()})` : '';
        setModalConfig({
          title: `Roll back "${label}" — ${server.name}`,
          message: `Restore ${server.name} to its exact state before "${label}"${whenText}?\n\nCurrent directories will be preserved under the restore recovery path, then original directories from backup ${preview.backupId} will be restored. Any change after this preview makes rollback fail closed.`,
          details: `Current directories:\n${currentState || 'State unavailable'}\nOperation ID: ${restoreOperationId}`,
          confirmLabel: 'Execute Rollback',
          tone: 'danger',
          onConfirm: async () => {
            setModalConfig(null);
            await runOperation(server, 'rollback', {
              token: preview.token,
              previewToken: preview.fingerprint,
              restoreOperationId,
              confirm: true,
            });
          },
        });
      } catch (err) {
        pushToast(`Rollback preview failed: ${err.message}`, { tone: 'error' });
      } finally {
        setBusyAction(false);
      }
    },

    async reviewSelection(server) {
      setBusyAction(true);
      try {
        const preview = await apiJson(`/api/servers/${server.id}/selection-review`);
        setModalConfig({
          title: `Review fixed-name save — ${server.name}`,
          message: `Accept the current ${preview.target} for future starts?\n\n${preview.warning}`,
          details: `Previous SHA-256: ${preview.previouslyAcceptedSha256}\nCurrent SHA-256: ${preview.currentSha256}`,
          confirmLabel: 'Accept current save',
          tone: 'amber',
          onConfirm: async () => {
            setModalConfig(null);
            setBusyAction(true);
            try {
              await apiPostJson(`/api/servers/${server.id}/selection-review`, {
                token: preview.token,
                previewToken: preview.fingerprint,
                confirm: true,
              });
              pushToast('Current fixed-name save accepted; it was not changed.', { tone: 'success' });
              await loadServers({ silent: true });
            } catch (err) {
              pushToast(`Selection review failed: ${err.message}`, { tone: 'error' });
            } finally {
              setBusyAction(false);
            }
          },
        });
      } catch (err) {
        pushToast(`Selection review failed: ${err.message}`, { tone: 'error' });
      } finally {
        setBusyAction(false);
      }
    },

    reviewDrift(server) {
      const diffSummary = (server.drift || [])
        .map((c) => `${c.field}: ${JSON.stringify(c.previous)} → ${JSON.stringify(c.current)}`)
        .join('\n');
      setModalConfig({
        title: `Review container changes — ${server.name}`,
        message: `Accept the displayed changes for ${server.name}? This updates the registration snapshot only and does not verify ownership.`,
        details: diffSummary || null,
        confirmLabel: 'Accept changes',
        tone: 'amber',
        onConfirm: async () => {
          setModalConfig(null);
          setBusyAction(true);
          try {
            await apiPostJson(`/api/servers/${server.id}/review/${server.reviewToken}`, undefined, {
              headers: {},
              body: undefined,
            });
            pushToast(`Updated registration snapshot for ${server.name}.`, { tone: 'success' });
            await loadServers({ silent: true });
          } catch (err) {
            pushToast(err.message, { tone: 'error', title: 'Review failed' });
          } finally {
            setBusyAction(false);
          }
        },
      });
    },

    unregister(server) {
      const missing = server.registrationStatus === 'missing';
      setModalConfig({
        title: missing ? `Forget registration — ${server.name}` : `Unregister — ${server.name}`,
        message: `Remove registration for "${server.name}" from the manager? This only deletes the manager registration record and does not touch any Docker container or host files.`,
        confirmLabel: missing ? 'Forget registration' : 'Unregister',
        tone: 'danger',
        onConfirm: async () => {
          setModalConfig(null);
          setBusyAction(true);
          try {
            const data = await apiJson(`/api/servers/${server.id}/registration`, { method: 'DELETE' });
            pushToast(`Unregistered ${data.removed.name}.`, { tone: 'success' });
            if (selectedServerId === server.id && missing) {
              navigate({ nav: 'servers', selectedServerId: null, detailTab: 'overview' }, { replace: true });
            }
            await loadServers({ silent: true });
          } catch (err) {
            pushToast(err.message, { tone: 'error', title: 'Unregister failed' });
          } finally {
            setBusyAction(false);
          }
        },
      });
    },

    removeContainer(server) {
      setModalConfig({
        title: `Remove stopped container — ${server.name}`,
        message: `Remove stopped Docker container "${server.name}" (${server.id.slice(0, 12)})? This removes the container (and its manager registration if adopted), but does NOT delete any files in your host data directory.`,
        confirmLabel: 'Remove container',
        tone: 'danger',
        onConfirm: async () => {
          setModalConfig(null);
          setBusyAction(true);
          try {
            const data = await apiJson(`/api/servers/${server.id}/container`, { method: 'DELETE' });
            pushToast(
              `Removed stopped container ${data.name}${data.unregistered ? ' and cleared its registration' : ''}.`,
              { tone: 'success' },
            );
            if (selectedServerId === server.id) {
              navigate({ nav: 'servers', selectedServerId: null, detailTab: 'overview' }, { replace: true });
            }
            await loadServers({ silent: true });
          } catch (err) {
            pushToast(err.message, { tone: 'error', title: 'Remove failed' });
          } finally {
            setBusyAction(false);
          }
        },
      });
    },
  }), [loadServers, navigate, pushToast, runOperation, selectedServerId]);

  if (!authState.checked) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0f1419] text-sm text-slate-400">
        Checking operator session...
      </div>
    );
  }

  if (authState.enabled && !authState.authenticated) {
    return (
      <LoginView
        notice={authState.notice}
        onSuccess={async () => {
          setAuthState((prev) => ({ ...prev, authenticated: true, notice: '' }));
          await loadServers();
        }}
      />
    );
  }

  const selectedServer = servers.find((s) => s.id === selectedServerId) || null;

  const navItems = [
    { id: 'servers', label: 'Servers', icon: Server, badge: servers.length },
    { id: 'create', label: 'Create Server', icon: PlusCircle },
    { id: 'templates', label: 'Config Templates', icon: FileCode2 },
    { id: 'mods', label: 'Mod Library', icon: Blocks },
    { id: 'audit', label: 'Audit Log', icon: ScrollText },
  ];

  function selectNav(id) {
    navigate({
      nav: id,
      selectedServerId: id === 'detail' ? selectedServerId : null,
      detailTab: id === 'detail' ? detailTab : 'overview',
    });
    setMobileMenuOpen(false);
  }

  function openServerDetail(id) {
    navigate({ nav: 'detail', selectedServerId: id, detailTab: 'overview' });
    setMobileMenuOpen(false);
  }

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between p-4">
      <div className="space-y-6">
        <div className="flex items-center gap-3 px-2 py-1">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-amber-500/30 bg-amber-500/15 text-amber-400">
            <Cog className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm font-bold tracking-tight text-slate-100">Factorio Manager</div>
            <div className="text-[11px] text-slate-500">Docker Control Plane</div>
          </div>
        </div>

        <nav className="space-y-1" aria-label="Primary navigation">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = nav === item.id || (nav === 'detail' && item.id === 'servers');
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => selectNav(item.id)}
                className={`flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-sm font-medium transition ${
                  active
                    ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                    : 'text-slate-300 hover:bg-[#1e2631] hover:text-slate-100 border border-transparent'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4" />
                  <span>{item.label}</span>
                </span>
                {item.badge !== undefined && (
                  <span className="rounded-md bg-[#0f1419] px-2 py-0.5 text-xs text-slate-400">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      <div className="space-y-3 border-t border-[#2a3441] pt-4">
        <button
          type="button"
          onClick={toggleWideMode}
          className="btn-secondary w-full btn-sm justify-between"
          title="Toggle full-width dashboard layout"
        >
          <span className="flex items-center gap-2">
            {wideMode ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            <span>{wideMode ? 'Compact width' : 'Wide dashboard'}</span>
          </span>
          <span className="rounded bg-[#0f1419] px-1.5 py-0.5 text-[10px] text-slate-400">
            {wideMode ? 'Full' : 'Max 6xl'}
          </span>
        </button>
        {authState.enabled ? (
          <>
            <div className="flex items-center gap-2 px-2 text-xs text-emerald-300">
              <ShieldCheck className="h-4 w-4 shrink-0" />
              <span>Authenticated session</span>
            </div>
            <button type="button" onClick={handleLogout} className="btn-secondary w-full btn-sm">
              <LogOut className="h-3.5 w-3.5" />
              Sign out
            </button>
          </>
        ) : (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
            Local unauthenticated mode
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#0f1419] text-slate-100 lg:flex">
      {/* Desktop Sidebar */}
      <aside className="hidden w-64 shrink-0 border-r border-[#2a3441] bg-[#161c24] lg:block">
        <div className="sticky top-0 h-screen">{sidebarContent}</div>
      </aside>

      {/* Mobile Header */}
      <div className="sticky top-0 z-30 flex items-center justify-between border-b border-[#2a3441] bg-[#161c24] px-4 py-3 lg:hidden">
        <div className="flex items-center gap-2.5">
          <Cog className="h-5 w-5 text-amber-400" />
          <span className="text-sm font-bold text-slate-100">Factorio Manager</span>
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen((o) => !o)}
          className="rounded-lg p-1.5 text-slate-300 hover:bg-[#1e2631]"
          aria-label="Toggle navigation menu"
        >
          {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
        </button>
      </div>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div className="w-64 border-r border-[#2a3441] bg-[#161c24] shadow-2xl">{sidebarContent}</div>
          <div className="flex-1 bg-black/60" onClick={() => setMobileMenuOpen(false)} />
        </div>
      )}

      {/* Main Content */}
      <main className="min-w-0 flex-1 px-4 py-6 sm:px-8">
        <div className={wideMode ? 'w-full space-y-6' : 'mx-auto max-w-6xl space-y-6'}>
          {!authState.enabled && (
            <div className="flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <div>
                <strong>Unauthenticated local mode:</strong> operator authentication is disabled. Restrict access to loopback or a trusted private network.
              </div>
            </div>
          )}

          {nav === 'servers' && (
            <ServersOverview
              servers={servers}
              loading={serversLoading}
              error={serversError}
              lastUpdated={lastUpdated}
              busyAction={busyAction}
              wideMode={wideMode}
              onRefresh={() => loadServers()}
              onSelectServer={openServerDetail}
              onCreateServer={() => selectNav('create')}
              actions={actions}
            />
          )}

          {nav === 'detail' && (
            <ServerDetailView
              server={selectedServer}
              loading={serversLoading || lastUpdated === null}
              wideMode={wideMode}
              activeTab={detailTab}
              onTabChange={(tab) => navigate((prev) => ({ ...prev, detailTab: tab }))}
              onBack={() => selectNav('servers')}
              onRefresh={() => loadServers()}
              onServerIdChanged={(newId) => navigate((prev) => ({ ...prev, selectedServerId: newId }), { replace: true })}
              busyAction={busyAction}
              actions={actions}
            />
          )}

          {nav === 'create' && (
            <CreateServerView
              onCreated={async () => {
                await loadServers();
              }}
            />
          )}

          {nav === 'templates' && <ConfigTemplatesView />}
          {nav === 'mods' && <ModLibraryView />}
          {nav === 'audit' && <AuditLogView />}
        </div>
      </main>

      <ConfirmModal
        open={Boolean(modalConfig)}
        title={modalConfig?.title || ''}
        message={modalConfig?.message || ''}
        banner={modalConfig?.banner || null}
        details={modalConfig?.details || null}
        confirmLabel={modalConfig?.confirmLabel || 'Confirm'}
        tone={modalConfig?.tone || 'amber'}
        busy={busyAction}
        onCancel={() => setModalConfig(null)}
        onConfirm={() => modalConfig?.onConfirm?.()}
      />
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <ManagerApp />
    </ToastProvider>
  );
}
