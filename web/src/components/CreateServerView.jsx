import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Eye, PlusCircle, Save, X } from 'lucide-react';
import { apiJson, apiPostJson } from '../api.js';
import { ConfirmModal } from './ConfirmModal.jsx';
import { useToast } from './Toast.jsx';

export function CreateServerView({ onCreated }) {
  const { pushToast } = useToast();

  const [name, setName] = useState('');
  const [image, setImage] = useState('factoriotools/factorio:stable');
  const [gamePort, setGamePort] = useState('34197');
  const [saveMode, setSaveMode] = useState('fixed');
  const [saveName, setSaveName] = useState('world');
  const [networkMode, setNetworkMode] = useState('bridge');
  const [rconEnabled, setRconEnabled] = useState(false);
  const [rconPort, setRconPort] = useState('27015');
  const [generateNewSave, setGenerateNewSave] = useState(false);
  const [autoAdopt, setAutoAdopt] = useState(true);
  const [saveAsDefault, setSaveAsDefault] = useState(false);
  const [dockerHost, setDockerHost] = useState(null);
  const [publicMode, setPublicMode] = useState('none');
  const [publicAddressInput, setPublicAddressInput] = useState('');

  const [traefikOpen, setTraefikOpen] = useState(false);
  const [traefikEnabled, setTraefikEnabled] = useState(false);
  const [traefikDomain, setTraefikDomain] = useState('');
  const [traefikHostname, setTraefikHostname] = useState('');
  const [traefikEntrypoint, setTraefikEntrypoint] = useState('');
  const [traefikNetwork, setTraefikNetwork] = useState('traefik-public');
  const [traefikRouter, setTraefikRouter] = useState('');
  const [traefikService, setTraefikService] = useState('');
  const [traefikExtra, setTraefikExtra] = useState('{}');

  const [savedDefaults, setSavedDefaults] = useState(null);
  const [defaultsInfo, setDefaultsInfo] = useState('Loading saved defaults...');
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [previewData, setPreviewData] = useState(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [creating, setCreating] = useState(false);

  function handleTraefikFieldChange(setter, value, { isExtraJson = false } = {}) {
    setter(value);
    const trimmed = String(value).trim();
    const hasValue = isExtraJson ? (trimmed.length > 0 && trimmed !== '{}') : trimmed.length > 0;
    if (hasValue) {
      setTraefikEnabled(true);
    }
  }

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const data = await apiJson('/api/server-templates');
        if (!active) return;
        const d = data.defaults || {};
        setSavedDefaults(d);
        setDockerHost(data.dockerHost || null);
        setImage(d.image || 'factoriotools/factorio:stable');
        setSaveMode(d.saveMode || 'fixed');
        setSaveName(d.saveName || 'world');
        setGenerateNewSave(Boolean(d.generateNewSave));
        setRconEnabled(Boolean(d.rconEnabled));
        setNetworkMode(d.networkMode || 'bridge');
        setAutoAdopt(d.autoAdopt !== false);
        setTraefikEnabled(Boolean(d.traefikEnabled));
        if (d.traefikEnabled) setTraefikOpen(true);
        setTraefikDomain(d.traefik?.domain || '');
        setTraefikNetwork(d.traefik?.network || 'traefik-public');
        setTraefikExtra(JSON.stringify(d.traefik?.extraLabels || {}, null, 2));
        setDefaultsInfo(
          d.updatedAt
            ? `Loaded saved defaults (updated ${new Date(d.updatedAt).toLocaleString()}; template: ${data.templateSource})`
            : `Using built-in defaults (template: ${data.templateSource})`,
        );
      } catch (err) {
        if (active) setDefaultsInfo(`Unable to load saved defaults: ${err.message}`);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const resolvedPublicEndpoint = (() => {
    const raw = publicAddressInput.trim().toLowerCase();
    if (publicMode === 'none' || !raw) return '';
    if (publicMode === 'srv') return raw;
    if (raw.includes(':')) return raw;
    const effectivePort = String(gamePort || '34197').trim() || '34197';
    return `${raw}:${effectivePort}`;
  })();

  function buildPayload() {
    let extraLabels = {};
    const trimmed = traefikExtra.trim();
    if (trimmed) {
      extraLabels = JSON.parse(trimmed);
    }
    return {
      name: name.trim(),
      image: image.trim(),
      gamePort: Number(gamePort),
      rconEnabled,
      ...(rconEnabled ? { rconPort: Number(rconPort) } : {}),
      saveMode,
      saveName: saveName.trim(),
      generateNewSave,
      networkMode: networkMode.trim() || 'bridge',
      traefikEnabled,
      autoAdopt,
      saveAsDefault,
      ...(resolvedPublicEndpoint ? { publicEndpoint: resolvedPublicEndpoint } : {}),
      traefik: {
        domain: traefikDomain.trim(),
        hostname: traefikHostname.trim(),
        udpEntrypoint: traefikEntrypoint.trim(),
        network: traefikNetwork.trim(),
        routerName: traefikRouter.trim(),
        serviceName: traefikService.trim(),
        extraLabels,
      },
    };
  }

  async function handleSaveDefaults() {
    let extraLabels = {};
    try {
      const trimmed = traefikExtra.trim();
      if (trimmed) extraLabels = JSON.parse(trimmed);
    } catch (err) {
      pushToast(`Invalid extra labels JSON: ${err.message}`, { tone: 'error' });
      return;
    }
    setSavingDefaults(true);
    try {
      const data = await apiPostJson(
        '/api/server-templates',
        {
          image: image.trim(),
          saveMode,
          saveName: saveName.trim(),
          generateNewSave,
          rconEnabled,
          networkMode: networkMode.trim() || 'bridge',
          traefikEnabled,
          autoAdopt,
          traefik: {
            domain: traefikDomain.trim(),
            network: traefikNetwork.trim(),
            udpEntrypointPrefix: savedDefaults?.traefik?.udpEntrypointPrefix || 'factorio-',
            routerNameTemplate: savedDefaults?.traefik?.routerNameTemplate || 'factorio-{{SERVER_NAME}}',
            serviceNameTemplate: savedDefaults?.traefik?.serviceNameTemplate || 'factorio-{{SERVER_NAME}}',
            extraLabels,
          },
        },
        { method: 'PUT' },
      );
      setSavedDefaults(data.defaults);
      setDefaultsInfo(`Saved defaults (updated ${new Date(data.defaults.updatedAt).toLocaleString()})`);
      pushToast('Server & Traefik defaults saved to disk.', { tone: 'success' });
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Save defaults failed' });
    } finally {
      setSavingDefaults(false);
    }
  }

  async function handlePreview() {
    let payload;
    try {
      payload = buildPayload();
    } catch (err) {
      pushToast(`Invalid input: ${err.message}`, { tone: 'error' });
      return;
    }
    setPreviewing(true);
    try {
      const data = await apiPostJson('/api/servers/create-preview', payload);
      setPreviewData(data);
      setDrawerOpen(true);
      if (data.conflicts?.length) {
        pushToast(`Preview detected ${data.conflicts.length} conflict(s).`, { tone: 'warning' });
      } else {
        pushToast('Preview ready (no conflicts detected).', { tone: 'success' });
      }
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Preview failed' });
    } finally {
      setPreviewing(false);
    }
  }

  function requestCreate() {
    try {
      const payload = buildPayload();
      if (!payload.name) {
        pushToast('Enter a server name (a-z0-9_-).', { tone: 'warning' });
        return;
      }
      setConfirmOpen(true);
    } catch (err) {
      pushToast(`Invalid input: ${err.message}`, { tone: 'error' });
    }
  }

  async function confirmCreate() {
    let payload;
    try {
      payload = buildPayload();
    } catch (err) {
      pushToast(err.message, { tone: 'error' });
      setConfirmOpen(false);
      return;
    }
    setCreating(true);
    try {
      const data = await apiPostJson('/api/servers/create', payload);
      setConfirmOpen(false);
      setPreviewData({
        valid: true,
        conflicts: [],
        warnings: data.warnings || [],
        plan: data.plan,
        composeYaml: data.composeYaml,
      });
      setDrawerOpen(true);
      pushToast(
        `Created ${data.containerName} (${data.containerId.slice(0, 12)}, stopped${data.imagePulled ? ', pulled image' : ''})${data.adopted ? ' and adopted it.' : '.'}`,
        { tone: 'success', title: 'Server Created', duration: 7000 },
      );
      await onCreated?.(data);
    } catch (err) {
      pushToast(err.message, { tone: 'error', title: 'Create server failed' });
    } finally {
      setCreating(false);
    }
  }

  function copyCompose() {
    if (!previewData?.composeYaml) return;
    navigator.clipboard?.writeText(previewData.composeYaml).then(
      () => pushToast('Compose YAML copied to clipboard.', { tone: 'success' }),
      () => pushToast('Unable to copy to clipboard.', { tone: 'warning' }),
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-slate-100">Create Factorio Server</h2>
          <p className="mt-1 text-sm text-slate-400">
            Provision a new stopped Factorio container and its private <code className="text-amber-300">/factorio</code> directory
            (mode <code className="text-slate-300">0700</code>, restart policy <code className="text-slate-300">no</code>, loopback-only RCON).
          </p>
        </div>
        <span className="text-xs text-slate-400">{defaultsInfo}</span>
      </div>

      <div className="card space-y-5 p-6">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <label htmlFor="cs-name" className="mb-1 block text-xs font-medium text-slate-400">
              Server Name (<code className="text-slate-300">a-z0-9_-</code>)
            </label>
            <input
              id="cs-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="world-a"
              className="input-field"
            />
          </div>
          <div>
            <label htmlFor="cs-image" className="mb-1 block text-xs font-medium text-slate-400">Factorio Image</label>
            <input
              id="cs-image"
              type="text"
              value={image}
              onChange={(e) => setImage(e.target.value)}
              className="input-field font-mono text-xs"
            />
          </div>
          <div>
            <label htmlFor="cs-game-port" className="mb-1 block text-xs font-medium text-slate-400">UDP Game Port</label>
            <input
              id="cs-game-port"
              type="number"
              min="1"
              max="65535"
              value={gamePort}
              onChange={(e) => setGamePort(e.target.value)}
              className="input-field"
            />
          </div>
          <div>
            <label htmlFor="cs-save-mode" className="mb-1 block text-xs font-medium text-slate-400">Save Mode</label>
            <select
              id="cs-save-mode"
              value={saveMode}
              onChange={(e) => setSaveMode(e.target.value)}
              className="input-field"
            >
              <option value="fixed">Fixed save name (recommended)</option>
              <option value="latest">Load latest save</option>
            </select>
          </div>
          {saveMode === 'fixed' && (
            <div>
              <label htmlFor="cs-save-name" className="mb-1 block text-xs font-medium text-slate-400">
                Fixed Save Name (without .zip)
              </label>
              <input
                id="cs-save-name"
                type="text"
                value={saveName}
                onChange={(e) => setSaveName(e.target.value)}
                className="input-field"
              />
            </div>
          )}
          <div>
            <label htmlFor="cs-network-mode" className="mb-1 block text-xs font-medium text-slate-400">
              Network Mode / Docker Network
            </label>
            <input
              id="cs-network-mode"
              type="text"
              value={networkMode}
              onChange={(e) => setNetworkMode(e.target.value)}
              placeholder="bridge, host, or network name"
              className="input-field"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-6 border-t border-[#2a3441] pt-4 text-sm text-slate-300">
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={rconEnabled}
              onChange={(e) => setRconEnabled(e.target.checked)}
              className="h-4 w-4 rounded border-[#2a3441] bg-[#0f1419] text-amber-500 focus:ring-amber-500"
            />
            <span>Enable loopback RCON (<code className="text-xs text-slate-400">127.0.0.1</code> only)</span>
          </label>

          {rconEnabled && (
            <div className="flex items-center gap-2">
              <label htmlFor="cs-rcon-port" className="text-xs text-slate-400">RCON TCP Port:</label>
              <input
                id="cs-rcon-port"
                type="number"
                min="1"
                max="65535"
                value={rconPort}
                onChange={(e) => setRconPort(e.target.value)}
                className="input-field w-28"
              />
            </div>
          )}

          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={generateNewSave}
              onChange={(e) => setGenerateNewSave(e.target.checked)}
              className="h-4 w-4 rounded border-[#2a3441] bg-[#0f1419] text-amber-500 focus:ring-amber-500"
            />
            <span>Generate new save on first start</span>
          </label>

          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={autoAdopt}
              onChange={(e) => setAutoAdopt(e.target.checked)}
              className="h-4 w-4 rounded border-[#2a3441] bg-[#0f1419] text-amber-500 focus:ring-amber-500"
            />
            <span>Auto-adopt after creation</span>
          </label>
        </div>

        {/* LAN Default & Optional Public Address */}
        <div className="space-y-4 rounded-xl border border-[#2a3441] bg-[#0f1419]/60 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-200">Connection &amp; Public Address (optional)</h3>
              <p className="mt-0.5 text-xs text-slate-400">
                Players on your local network can always connect using the Docker host&apos;s hostname or IP and exposed UDP port.
                Public domains / DNS SRV records are purely optional.
              </p>
            </div>
            {!traefikEnabled && (
              <div className="rounded-lg border border-[#2a3441] bg-[#161c24] px-3 py-2 text-xs text-slate-300">
                <div className="font-medium text-slate-400">Same-network (LAN) default</div>
                <div className="mt-0.5 flex flex-wrap gap-2 font-mono text-emerald-300">
                  {dockerHost?.hostname && <span>{dockerHost.hostname}:{gamePort || '34197'}</span>}
                  {dockerHost?.ip && <span>{dockerHost.ip}:{gamePort || '34197'}</span>}
                  {!dockerHost?.hostname && !dockerHost?.ip && <span>0.0.0.0:{gamePort || '34197'}/udp</span>}
                </div>
              </div>
            )}
          </div>

          <div className="grid gap-2 sm:grid-cols-3 text-xs">
            {[
              { id: 'none', title: 'Local network only (default)', desc: 'Show Docker host hostname & LAN IP.' },
              { id: 'srv', title: 'Public FQDN (DNS SRV)', desc: 'No port needed, e.g. factorio-1.example.com' },
              { id: 'direct', title: 'Public Host:Port (no SRV)', desc: 'Includes port, e.g. example.com:34197' },
            ].map((opt) => (
              <label
                key={opt.id}
                className={`cursor-pointer rounded-lg border p-2.5 transition ${
                  publicMode === opt.id
                    ? 'border-amber-500/60 bg-amber-500/10 text-slate-100'
                    : 'border-[#2a3441] bg-[#161c24]/60 text-slate-300 hover:border-[#3b495b]'
                }`}
              >
                <div className="flex items-center gap-2 font-medium">
                  <input
                    type="radio"
                    name="cs-public-mode"
                    value={opt.id}
                    checked={publicMode === opt.id}
                    onChange={() => setPublicMode(opt.id)}
                    className="h-3.5 w-3.5 text-amber-500 focus:ring-amber-500"
                  />
                  <span>{opt.title}</span>
                </div>
                <div className="mt-1 pl-5 text-[11px] text-slate-400">{opt.desc}</div>
              </label>
            ))}
          </div>

          {publicMode !== 'none' && (
            <div className="space-y-2.5">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="cs-public-endpoint" className="mb-1 block text-xs text-slate-400">
                    {publicMode === 'srv'
                      ? 'Public Server FQDN (DNS SRV, no port)'
                      : 'Public Host or Host:Port (without SRV)'}
                  </label>
                  <input
                    id="cs-public-endpoint"
                    type="text"
                    value={publicAddressInput}
                    onChange={(e) => setPublicAddressInput(e.target.value)}
                    placeholder={publicMode === 'srv' ? 'factorio-1.kriegelfam.dynv6.net' : `kriegelfam.dynv6.net:${gamePort || '34197'}`}
                    className="input-field font-mono text-xs"
                  />
                </div>
                <div className="rounded-lg border border-[#2a3441] bg-[#161c24] px-3 py-2 text-xs">
                  <div className="text-slate-400">Saved public address label</div>
                  <div className="mt-1 font-mono text-amber-300">
                    {resolvedPublicEndpoint || '(enter a hostname above)'}
                  </div>
                </div>
              </div>

              {publicMode === 'srv' && resolvedPublicEndpoint && (
                <div className="rounded-lg border border-[#2a3441] bg-[#161c24] px-3 py-2 text-xs text-slate-300">
                  <span className="text-slate-400">DNS SRV record: </span>
                  <code className="font-mono text-amber-300">
                    _factorio._udp.{resolvedPublicEndpoint.split(':')[0]} 300 IN SRV 0 5 {gamePort || '34197'} &lt;target-host&gt;.
                  </code>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Collapsible Traefik UDP Labels */}
        <div className="rounded-xl border border-[#2a3441] bg-[#0f1419]/60">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <button
              type="button"
              onClick={() => setTraefikOpen((open) => !open)}
              className="flex items-center gap-2 text-sm font-semibold text-slate-200 hover:text-amber-300"
            >
              {traefikOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
              <span>Traefik UDP Labels (optional / advanced)</span>
            </button>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-300">
              <input
                type="checkbox"
                checked={traefikEnabled}
                onChange={(e) => {
                  setTraefikEnabled(e.target.checked);
                  if (e.target.checked) setTraefikOpen(true);
                }}
                className="h-4 w-4 rounded border-[#2a3441] bg-[#0f1419] text-amber-500 focus:ring-amber-500"
              />
              <span>Enable Traefik UDP labels</span>
            </label>
          </div>

          {traefikOpen && (
            <div className="space-y-4 border-t border-[#2a3441] p-4">
              {!traefikEnabled && (
                <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-3 text-xs text-sky-200">
                  <strong>Traefik labels are currently disabled</strong> (recommended when exposing UDP directly on this Docker host).
                  Entering Traefik-specific values below (entrypoint, network, router, service, or extra labels) will automatically
                  enable Traefik UDP labels.
                </div>
              )}

              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                <strong>Traefik UDP note:</strong> Factorio game traffic is raw UDP (not HTTP/TLS), so Traefik cannot route by DNS
                hostname alone. Only enable this if Traefik proxies UDP into this container over a shared Docker network — otherwise
                leave it unchecked for direct host UDP port publishing.
              </div>

              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <label htmlFor="cs-traefik-domain" className="mb-1 block text-xs text-slate-400">Domain (optional)</label>
                  <input
                    id="cs-traefik-domain"
                    type="text"
                    value={traefikDomain}
                    onChange={(e) => setTraefikDomain(e.target.value)}
                    placeholder="example.com"
                    className="input-field"
                  />
                </div>
                <div>
                  <label htmlFor="cs-traefik-hostname" className="mb-1 block text-xs text-slate-400">Hostname / Subdomain (optional)</label>
                  <input
                    id="cs-traefik-hostname"
                    type="text"
                    value={traefikHostname}
                    onChange={(e) => setTraefikHostname(e.target.value)}
                    placeholder="world-a or world-a.example.com"
                    className="input-field"
                  />
                </div>
                <div>
                  <label htmlFor="cs-traefik-entrypoint" className="mb-1 block text-xs text-slate-400">Traefik UDP Entrypoint</label>
                  <input
                    id="cs-traefik-entrypoint"
                    type="text"
                    value={traefikEntrypoint}
                    onChange={(e) => handleTraefikFieldChange(setTraefikEntrypoint, e.target.value)}
                    placeholder="factorio-34197"
                    className="input-field"
                  />
                </div>
                <div>
                  <label htmlFor="cs-traefik-network" className="mb-1 block text-xs text-slate-400">Traefik Docker Network</label>
                  <input
                    id="cs-traefik-network"
                    type="text"
                    value={traefikNetwork}
                    onChange={(e) => handleTraefikFieldChange(setTraefikNetwork, e.target.value)}
                    className="input-field"
                  />
                </div>
                <div>
                  <label htmlFor="cs-traefik-router" className="mb-1 block text-xs text-slate-400">Router Name (optional)</label>
                  <input
                    id="cs-traefik-router"
                    type="text"
                    value={traefikRouter}
                    onChange={(e) => handleTraefikFieldChange(setTraefikRouter, e.target.value)}
                    placeholder="factorio-world-a"
                    className="input-field"
                  />
                </div>
                <div>
                  <label htmlFor="cs-traefik-service" className="mb-1 block text-xs text-slate-400">Service Name (optional)</label>
                  <input
                    id="cs-traefik-service"
                    type="text"
                    value={traefikService}
                    onChange={(e) => handleTraefikFieldChange(setTraefikService, e.target.value)}
                    placeholder="factorio-world-a"
                    className="input-field"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="cs-traefik-extra" className="mb-1 block text-xs text-slate-400">
                  Extra Docker Labels (optional JSON object, non-secret only)
                </label>
                <textarea
                  id="cs-traefik-extra"
                  rows={3}
                  value={traefikExtra}
                  onChange={(e) => handleTraefikFieldChange(setTraefikExtra, e.target.value, { isExtraJson: true })}
                  className="input-field font-mono text-xs"
                />
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#2a3441] pt-4">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={saveAsDefault}
              onChange={(e) => setSaveAsDefault(e.target.checked)}
              className="h-4 w-4 rounded border-[#2a3441] bg-[#0f1419] text-amber-500 focus:ring-amber-500"
            />
            <span>Save Traefik &amp; server settings as defaults when creating</span>
          </label>

          <div className="flex flex-wrap items-center gap-2.5">
            <button type="button" onClick={handleSaveDefaults} disabled={savingDefaults} className="btn-secondary">
              <Save className="h-4 w-4" />
              {savingDefaults ? 'Saving...' : 'Save as defaults'}
            </button>
            <button type="button" onClick={handlePreview} disabled={previewing} className="btn-secondary">
              <Eye className="h-4 w-4" />
              {previewing ? 'Previewing...' : 'Preview Labels & Compose YAML'}
            </button>
            <button type="button" onClick={requestCreate} disabled={creating} className="btn-primary">
              <PlusCircle className="h-4 w-4" />
              {creating ? 'Creating & pulling image...' : 'Create Server'}
            </button>
          </div>
        </div>
      </div>

      {/* Preview Drawer */}
      {drawerOpen && previewData && (
        <div className="fixed inset-0 z-40 flex justify-end bg-black/60 backdrop-blur-sm">
          <div className="flex h-full w-full max-w-2xl flex-col border-l border-[#2a3441] bg-[#161c24] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#2a3441] px-5 py-4">
              <div>
                <h3 className="text-base font-semibold text-slate-100">
                  Preview: {previewData.plan?.name}
                </h3>
                <p className="text-xs text-slate-400">
                  Container: {previewData.plan?.containerName} · Image: {previewData.plan?.image}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-[#1e2631] hover:text-slate-100"
                aria-label="Close preview drawer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
              {previewData.conflicts?.length > 0 && (
                <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-3.5 text-red-200">
                  <div className="font-semibold">Conflicts (creation blocked)</div>
                  <ul className="mt-1.5 list-disc space-y-1 pl-4">
                    {previewData.conflicts.map((c, idx) => <li key={idx}>{c}</li>)}
                  </ul>
                </div>
              )}

              {previewData.warnings?.length > 0 && (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-amber-200">
                  <div className="font-semibold">Warnings</div>
                  <ul className="mt-1.5 list-disc space-y-1 pl-4">
                    {previewData.warnings.map((w, idx) => <li key={idx}>{w}</li>)}
                  </ul>
                </div>
              )}

              <div className="card-elevated space-y-2 p-4">
                <div className="font-semibold text-slate-200">Container Plan</div>
                <div className="grid gap-1.5 text-slate-300">
                  <div><span className="text-slate-400">Network:</span> {previewData.plan?.networkMode}</div>
                  {previewData.plan?.publicEndpoint && (
                    <div><span className="text-slate-400">Public Address:</span> <code className="text-amber-300">{previewData.plan.publicEndpoint}</code></div>
                  )}
                  <div>
                    <span className="text-slate-400">Ports:</span>{' '}
                    {previewData.plan?.traefikEnabled
                      ? `Routed via Traefik UDP (internal 34197/udp${(previewData.plan?.portsSummary || []).length > 0 ? `; host binds: ${previewData.plan.portsSummary.join(', ')}` : '; no host UDP port bound'})`
                      : ((previewData.plan?.portsSummary || []).join(', ') || 'none')}
                  </div>
                  <div><span className="text-slate-400">Environment:</span> <span className="font-mono">{(previewData.plan?.env || []).join(', ')}</span></div>
                  <div><span className="text-slate-400">DNS SRV example:</span> <code className="text-amber-300">{previewData.plan?.dnsSrvExample}</code></div>
                </div>
              </div>

              <div className="card-elevated space-y-2 p-4">
                <div className="font-semibold text-slate-200">
                  Resolved Docker Labels ({Object.keys(previewData.plan?.labels || {}).length})
                </div>
                {Object.keys(previewData.plan?.labels || {}).length === 0 ? (
                  <p className="text-slate-400">(none)</p>
                ) : (
                  <pre className="overflow-x-auto rounded-lg bg-[#0f1419] p-3 font-mono text-[11px] text-slate-300">
                    {Object.entries(previewData.plan.labels).map(([k, v]) => `${k}=${v}`).join('\n')}
                  </pre>
                )}
              </div>

              <div className="card-elevated space-y-2 p-4">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-200">docker-compose.yml snippet</span>
                  <button type="button" onClick={copyCompose} className="btn-secondary btn-sm">
                    <Copy className="h-3.5 w-3.5" />
                    Copy YAML
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-lg bg-[#0f1419] p-3 font-mono text-[11px] text-emerald-200">
                  {previewData.composeYaml}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        open={confirmOpen}
        title="Create Factorio server"
        message={
          traefikEnabled
            ? `Create new stopped Factorio server "${name.trim()}" attached to Traefik network "${traefikNetwork.trim() || 'traefik-public'}" (entrypoint: ${traefikEntrypoint.trim() || `factorio-${gamePort}`}, internal 34197/udp) using image ${image.trim()}?\n\nIf the image is not present locally, Docker will pull it automatically before creating the container.`
            : `Create new stopped Factorio server "${name.trim()}" on UDP port ${gamePort} using image ${image.trim()}?\n\nIf the image is not present locally, Docker will pull it automatically before creating the container.`
        }
        confirmLabel={creating ? 'Pulling & creating...' : 'Create server'}
        busy={creating}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={confirmCreate}
      />
    </div>
  );
}
