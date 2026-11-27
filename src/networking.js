import { isIP } from 'node:net';

const DEFAULT_GAME_PORT = 34197;
const DEFAULT_RCON_PORT = 27015;
const ADVERTISED_LABEL = 'factorio-docker-manager.advertised-endpoint';
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function parsePort(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 1 && num <= 65535 ? num : null;
}

function parseBindValue(raw) {
  if (typeof raw !== 'string') return { host: '', port: null };
  const trimmed = raw.trim();
  if (!trimmed) return { host: '', port: null };
  // Bracketed IPv6: [::1]:34198 or [::1]
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
  if (bracketed) {
    return { host: bracketed[1], port: bracketed[2] ? parsePort(bracketed[2]) : null };
  }
  // Single colon: host:port (IPv4 or hostname)
  const firstColon = trimmed.indexOf(':');
  if (firstColon !== -1 && trimmed.indexOf(':', firstColon + 1) === -1) {
    const port = parsePort(trimmed.slice(firstColon + 1));
    if (port !== null) {
      return { host: trimmed.slice(0, firstColon), port };
    }
  }
  return { host: trimmed, port: null };
}

export function normalizeHostIp(ip) {
  if (ip === null || ip === undefined) return '';
  let value = String(ip).trim();
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1);
  }
  if (value === '*') return '';
  return value.toLowerCase();
}

export function displayHostIp(rawIp) {
  const norm = normalizeHostIp(rawIp);
  return norm === '' ? '0.0.0.0' : norm;
}

export function isWildcardIp(ip) {
  const norm = normalizeHostIp(ip);
  return norm === '' || norm === '0.0.0.0' || norm === '::';
}

export function isLoopbackIp(ip) {
  const norm = normalizeHostIp(ip);
  if (norm === '::1' || norm === 'localhost') return true;
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(norm);
}

function isSpecificIpv6(norm) {
  return norm.includes(':') && norm !== '::';
}

export function ipsConflict(ipA, ipB) {
  const a = normalizeHostIp(ipA);
  const b = normalizeHostIp(ipB);
  if (a === '' || b === '' || a === '::' || b === '::') return true;
  if (a === '0.0.0.0') return !isSpecificIpv6(b);
  if (b === '0.0.0.0') return !isSpecificIpv6(a);
  return a === b;
}

function parseContainerPortKey(key) {
  const match = /^(\d+)\/(tcp|udp|sctp)$/i.exec(key);
  if (!match) return null;
  const port = parsePort(match[1]);
  if (port === null) return null;
  return { containerPort: port, protocol: match[2].toLowerCase() };
}

function classifyRole(containerPort, protocol, gamePort, rconPort) {
  if (protocol === 'udp' && containerPort === gamePort) return 'game';
  if (protocol === 'tcp' && (containerPort === rconPort || containerPort === DEFAULT_RCON_PORT)) return 'rcon';
  return 'other';
}

function parseAdvertisedLabel(labels) {
  const raw = labels?.[ADVERTISED_LABEL];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255 || /[\s\0-\x1f\x7f]/.test(trimmed) || trimmed.includes('/')) return null;

  if (!trimmed.includes(':') && HOSTNAME_RE.test(trimmed)) {
    return { address: trimmed, hasPort: false, usesSrv: true };
  }

  const parsed = parseBindValue(trimmed);
  if (!parsed.host || parsed.port === null) return null;
  if (!HOSTNAME_RE.test(parsed.host) && isIP(parsed.host) === 0) return null;
  return { address: trimmed, hasPort: true, usesSrv: false };
}

// Extracts only safe, non-secret networking fields from a Docker container inspect payload.
// Never reads or retains credentials (RCON_PASSWORD, TOKEN, USERNAME, PASSWORD, etc.).
export function extractContainerNetworking(details, summary = null, { isFactorio = true } = {}) {
  const networkMode = details?.HostConfig?.NetworkMode ?? summary?.HostConfig?.NetworkMode ?? null;
  const state = details?.State?.Status ?? summary?.State ?? 'unknown';
  const running = details?.State?.Running ?? (state === 'running');
  const isHostNetwork = networkMode === 'host';
  const isNoneNetwork = networkMode === 'none';

  let gamePort = DEFAULT_GAME_PORT;
  let rconPort = DEFAULT_RCON_PORT;
  let gameBindHost = '';
  let rconBindHost = '';

  if (isFactorio) {
    const env = Array.isArray(details?.Config?.Env) ? details.Config.Env : [];
    let envPort = null;
    let envBind = null;
    let envRconPort = null;
    for (const item of env) {
      if (typeof item !== 'string') continue;
      const eq = item.indexOf('=');
      if (eq <= 0) continue;
      const key = item.slice(0, eq);
      const val = item.slice(eq + 1);
      if (key === 'PORT') envPort = parsePort(val);
      else if (key === 'BIND') envBind = val;
      else if (key === 'RCON_PORT') envRconPort = parsePort(val);
    }
    if (envPort !== null) gamePort = envPort;
    if (envBind !== null) {
      const parsed = parseBindValue(envBind);
      if (parsed.host) gameBindHost = parsed.host;
      if (parsed.port !== null) gamePort = parsed.port;
    }
    if (envRconPort !== null) rconPort = envRconPort;

    const cmd = Array.isArray(details?.Config?.Cmd) ? details.Config.Cmd : [];
    for (let i = 0; i < cmd.length; i++) {
      const arg = cmd[i];
      if (typeof arg !== 'string') continue;
      const next = (flag) => {
        if (arg === flag && i + 1 < cmd.length && typeof cmd[i + 1] === 'string') return cmd[++i];
        if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
        return null;
      };
      const portArg = next('--port');
      if (portArg !== null) {
        const p = parsePort(portArg);
        if (p !== null) gamePort = p;
        continue;
      }
      const bindArg = next('--bind');
      if (bindArg !== null) {
        const parsed = parseBindValue(bindArg);
        if (parsed.host) gameBindHost = parsed.host;
        if (parsed.port !== null) gamePort = parsed.port;
        continue;
      }
      const rconPortArg = next('--rcon-port');
      if (rconPortArg !== null) {
        const p = parsePort(rconPortArg);
        if (p !== null) rconPort = p;
        continue;
      }
      const rconBindArg = next('--rcon-bind');
      if (rconBindArg !== null) {
        const parsed = parseBindValue(rconBindArg);
        if (parsed.host) rconBindHost = parsed.host;
        if (parsed.port !== null) rconPort = parsed.port;
      }
    }
  }

  const configured = [];
  const published = [];

  if (isHostNetwork) {
    if (isFactorio) {
      const gameEndpoint = {
        role: 'game',
        hostIp: displayHostIp(gameBindHost),
        rawHostIp: normalizeHostIp(gameBindHost),
        hostPort: gamePort,
        ephemeral: false,
        containerPort: gamePort,
        protocol: 'udp',
        address: `host:${displayHostIp(gameBindHost)}:${gamePort}/udp`,
        source: 'host-network',
      };
      const rconEndpoint = {
        role: 'rcon',
        hostIp: displayHostIp(rconBindHost),
        rawHostIp: normalizeHostIp(rconBindHost),
        hostPort: rconPort,
        ephemeral: false,
        containerPort: rconPort,
        protocol: 'tcp',
        address: `host:${displayHostIp(rconBindHost)}:${rconPort}/tcp`,
        source: 'host-network',
      };
      configured.push(gameEndpoint, rconEndpoint);
      if (running) {
        published.push({ ...gameEndpoint }, { ...rconEndpoint });
      }
    }
  } else if (!isNoneNetwork) {
    const portBindings = details?.HostConfig?.PortBindings ?? summary?.HostConfig?.PortBindings ?? null;
    if (portBindings && typeof portBindings === 'object' && !Array.isArray(portBindings)) {
      for (const [key, bindings] of Object.entries(portBindings)) {
        const parsedKey = parseContainerPortKey(key);
        if (!parsedKey || !Array.isArray(bindings)) continue;
        const role = isFactorio ? classifyRole(parsedKey.containerPort, parsedKey.protocol, gamePort, rconPort) : 'other';
        for (const binding of bindings) {
          if (!binding || typeof binding !== 'object') continue;
          const rawIp = normalizeHostIp(binding.HostIp ?? '');
          const hostIp = displayHostIp(rawIp);
          const rawPort = typeof binding.HostPort === 'string' ? binding.HostPort.trim() : '';
          const ephemeral = rawPort === '' || rawPort === '0';
          const hostPort = ephemeral ? null : parsePort(rawPort);
          if (!ephemeral && hostPort === null) continue;
          configured.push({
            role,
            hostIp,
            rawHostIp: rawIp,
            hostPort,
            ephemeral,
            containerPort: parsedKey.containerPort,
            protocol: parsedKey.protocol,
            address: ephemeral
              ? `${hostIp}:ephemeral → ${parsedKey.containerPort}/${parsedKey.protocol}`
              : `${hostIp}:${hostPort}/${parsedKey.protocol}`,
            source: 'port-bindings',
          });
        }
      }
    }

    if (running) {
      const livePorts = details?.NetworkSettings?.Ports;
      let usedNetworkSettings = false;
      if (livePorts && typeof livePorts === 'object' && !Array.isArray(livePorts)) {
        for (const [key, bindings] of Object.entries(livePorts)) {
          const parsedKey = parseContainerPortKey(key);
          if (!parsedKey || !Array.isArray(bindings)) continue;
          const role = isFactorio ? classifyRole(parsedKey.containerPort, parsedKey.protocol, gamePort, rconPort) : 'other';
          for (const binding of bindings) {
            if (!binding || typeof binding !== 'object') continue;
            const hostPort = parsePort(binding.HostPort);
            if (hostPort === null) continue;
            usedNetworkSettings = true;
            const rawIp = normalizeHostIp(binding.HostIp ?? '');
            const hostIp = displayHostIp(rawIp);
            published.push({
              role,
              hostIp,
              rawHostIp: rawIp,
              hostPort,
              ephemeral: false,
              containerPort: parsedKey.containerPort,
              protocol: parsedKey.protocol,
              address: `${hostIp}:${hostPort}/${parsedKey.protocol}`,
              source: 'network-settings',
            });
          }
        }
      }
      if (!usedNetworkSettings && Array.isArray(summary?.Ports)) {
        for (const port of summary.Ports) {
          if (!port || typeof port !== 'object') continue;
          const hostPort = parsePort(port.PublicPort);
          const containerPort = parsePort(port.PrivatePort);
          const protocol = typeof port.Type === 'string' ? port.Type.toLowerCase() : null;
          if (hostPort === null || !protocol || !['tcp', 'udp', 'sctp'].includes(protocol)) continue;
          const role = isFactorio && containerPort !== null
            ? classifyRole(containerPort, protocol, gamePort, rconPort)
            : 'other';
          const rawIp = normalizeHostIp(port.IP ?? '');
          const hostIp = displayHostIp(rawIp);
          published.push({
            role,
            hostIp,
            rawHostIp: rawIp,
            hostPort,
            ephemeral: false,
            containerPort: containerPort ?? hostPort,
            protocol,
            address: `${hostIp}:${hostPort}/${protocol}`,
            source: 'container-ports',
          });
        }
      }
    }
  }

  const sortEndpoints = (list) => list.sort((a, b) => (
    (a.protocol || '').localeCompare(b.protocol || '')
    || (a.hostPort ?? 0) - (b.hostPort ?? 0)
    || a.containerPort - b.containerPort
    || a.hostIp.localeCompare(b.hostIp)
  ));
  sortEndpoints(configured);
  sortEndpoints(published);

  const parsedAdvertised = isFactorio ? parseAdvertisedLabel(details?.Config?.Labels ?? summary?.Labels) : null;
  const advertised = parsedAdvertised
    ? {
      status: 'declared',
      endpoints: [{
        address: parsedAdvertised.address,
        hasPort: parsedAdvertised.hasPort,
        usesSrv: parsedAdvertised.usesSrv,
        protocol: 'udp',
        role: 'game',
        source: `label:${ADVERTISED_LABEL}`,
      }],
      reachability: 'unverified',
      note: 'Declared via container label; external reachability is not tested or verified.',
    }
    : {
      status: 'unknown',
      endpoints: [],
      reachability: 'unverified',
      note: 'No advertised endpoint is configured. External reachability is not tested or verified.',
    };

  return {
    id: details?.Id ?? summary?.Id ?? null,
    name: typeof details?.Name === 'string'
      ? details.Name.replace(/^\//, '')
      : (Array.isArray(summary?.Names) && typeof summary.Names[0] === 'string'
        ? summary.Names[0].replace(/^\//, '')
        : (details?.Id ?? summary?.Id ?? 'unknown').slice(0, 12)),
    state,
    running,
    networkMode,
    isHostNetwork,
    gamePort,
    rconPort,
    configured,
    published,
    advertised,
  };
}

function hostClaimsFromSummary(container) {
  const networkMode = container?.HostConfig?.NetworkMode ?? 'unknown';
  const state = container?.State ?? 'unknown';
  const name = Array.isArray(container?.Names) && typeof container.Names[0] === 'string'
    ? container.Names[0].replace(/^\//, '')
    : (typeof container?.Id === 'string' ? container.Id.slice(0, 12) : 'unknown');
  const claims = [];
  if (networkMode === 'none') return { name, state, networkMode, claims };

  const portBindings = container?.HostConfig?.PortBindings;
  if (portBindings && typeof portBindings === 'object' && !Array.isArray(portBindings)) {
    for (const [key, bindings] of Object.entries(portBindings)) {
      const parsedKey = parseContainerPortKey(key);
      if (!parsedKey || !Array.isArray(bindings)) continue;
      for (const binding of bindings) {
        if (!binding || typeof binding !== 'object') continue;
        const hostPort = parsePort(binding.HostPort);
        if (hostPort === null) continue;
        const rawHostIp = normalizeHostIp(binding.HostIp ?? '');
        claims.push({
          hostIp: displayHostIp(rawHostIp),
          rawHostIp,
          hostPort,
          protocol: parsedKey.protocol,
          source: 'configured',
        });
      }
    }
  }

  const livePorts = container?.NetworkSettings?.Ports;
  if (livePorts && typeof livePorts === 'object' && !Array.isArray(livePorts)) {
    for (const [key, bindings] of Object.entries(livePorts)) {
      const parsedKey = parseContainerPortKey(key);
      if (!parsedKey || !Array.isArray(bindings)) continue;
      for (const binding of bindings) {
        if (!binding || typeof binding !== 'object') continue;
        const hostPort = parsePort(binding.HostPort);
        if (hostPort === null) continue;
        const rawHostIp = normalizeHostIp(binding.HostIp ?? '');
        claims.push({
          hostIp: displayHostIp(rawHostIp),
          rawHostIp,
          hostPort,
          protocol: parsedKey.protocol,
          source: 'published',
        });
      }
    }
  }

  if (Array.isArray(container?.Ports)) {
    for (const port of container.Ports) {
      if (!port || typeof port !== 'object') continue;
      const protocol = typeof port.Type === 'string' ? port.Type.toLowerCase() : null;
      if (!protocol || !['tcp', 'udp', 'sctp'].includes(protocol)) continue;
      const hostPort = parsePort(port.PublicPort);
      if (hostPort !== null) {
        const rawHostIp = normalizeHostIp(port.IP ?? '');
        claims.push({
          hostIp: displayHostIp(rawHostIp),
          rawHostIp,
          hostPort,
          protocol,
          source: networkMode === 'host' ? 'host-network' : 'published',
        });
      } else if (networkMode === 'host') {
        const priv = parsePort(port.PrivatePort);
        if (priv !== null) {
          const rawHostIp = normalizeHostIp(port.IP ?? '');
          claims.push({
            hostIp: displayHostIp(rawHostIp),
            rawHostIp,
            hostPort: priv,
            protocol,
            source: 'host-network',
          });
        }
      }
    }
  }

  return { name, state, networkMode, claims };
}

function hostClaimsFromProfile(profile) {
  const claims = [];
  for (const ep of profile.configured) {
    if (ep.hostPort !== null) {
      claims.push({
        hostIp: ep.hostIp,
        rawHostIp: ep.rawHostIp,
        hostPort: ep.hostPort,
        protocol: ep.protocol,
        source: ep.source === 'host-network' ? 'host-network' : 'configured',
      });
    }
  }
  for (const ep of profile.published) {
    if (ep.hostPort !== null) {
      claims.push({
        hostIp: ep.hostIp,
        rawHostIp: ep.rawHostIp,
        hostPort: ep.hostPort,
        protocol: ep.protocol,
        source: ep.source === 'host-network' ? 'host-network' : 'published',
      });
    }
  }
  return claims;
}

export function detectPortConflicts(targetProfile, containers = [], networkProfiles = new Map()) {
  const targetClaims = hostClaimsFromProfile(targetProfile);
  if (targetClaims.length === 0 || !Array.isArray(containers)) return [];

  const seen = new Set();
  const conflicts = [];

  for (const container of containers) {
    if (!container || typeof container.Id !== 'string' || container.Id === targetProfile.id) continue;
    if (container.Labels?.['factorio-docker-manager.role'] === 'worldgen') continue;

    const inspected = networkProfiles instanceof Map ? networkProfiles.get(container.Id) : null;
    const other = inspected
      ? {
        name: inspected.name,
        state: inspected.state,
        networkMode: inspected.networkMode ?? 'unknown',
        claims: hostClaimsFromProfile(inspected),
      }
      : hostClaimsFromSummary(container);

    for (const mine of targetClaims) {
      for (const theirs of other.claims) {
        if (mine.protocol !== theirs.protocol || mine.hostPort !== theirs.hostPort) continue;
        if (!ipsConflict(mine.rawHostIp, theirs.rawHostIp)) continue;
        const key = `${container.Id}:${mine.hostPort}/${mine.protocol}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const scope = (mine.source === 'host-network' || theirs.source === 'host-network')
          ? 'host-network'
          : (mine.source === 'published' && theirs.source === 'published')
            ? 'published'
            : 'configured';
        conflicts.push({
          protocol: mine.protocol,
          hostPort: mine.hostPort,
          hostIp: mine.hostIp,
          otherHostIp: theirs.hostIp,
          otherContainerId: container.Id,
          otherContainerName: other.name,
          otherState: other.state,
          otherNetworkMode: other.networkMode,
          scope,
          message: `Port ${mine.hostPort}/${mine.protocol} (${mine.hostIp}) conflicts with container ${other.name} (${container.Id.slice(0, 12)}, ${other.networkMode} mode, ${other.state}) on ${theirs.hostIp}:${theirs.hostPort}/${theirs.protocol}.`,
        });
      }
    }
  }

  return conflicts.sort((a, b) => (
    a.hostPort - b.hostPort
    || a.protocol.localeCompare(b.protocol)
    || a.otherContainerId.localeCompare(b.otherContainerId)
  ));
}

function evaluateRconPrivacy(profile) {
  const rconEndpoints = [
    ...profile.configured.filter((ep) => ep.role === 'rcon'),
    ...profile.published.filter((ep) => ep.role === 'rcon'),
  ];
  const warnings = [];
  const seenWarnings = new Set();
  const addWarning = (msg) => {
    if (!seenWarnings.has(msg)) {
      seenWarnings.add(msg);
      warnings.push(msg);
    }
  };

  let exposed = false;
  for (const ep of rconEndpoints) {
    if (!isLoopbackIp(ep.rawHostIp)) {
      exposed = true;
      if (profile.isHostNetwork) {
        addWarning(`Host network mode exposes RCON port ${ep.hostPort}/tcp on host interface ${ep.hostIp}; keep RCON private using bridge networking with loopback-only binding (127.0.0.1) or host firewall rules.`);
      } else {
        const portLabel = ep.hostPort === null ? `ephemeral->${ep.containerPort}/tcp` : `${ep.hostPort}/tcp`;
        addWarning(`RCON port ${portLabel} is bound to non-loopback interface ${ep.hostIp}; keep RCON private by binding to 127.0.0.1 or leaving RCON unpublished.`);
      }
    }
  }

  return {
    port: profile.rconPort,
    exposed,
    privateOnly: !exposed,
    warnings,
  };
}

export function buildHostnameAdvisory(profile) {
  const gameEndpoints = [
    ...(profile.published ?? []).filter((ep) => ep.role === 'game' && ep.protocol === 'udp' && ep.hostPort !== null),
    ...(profile.configured ?? []).filter((ep) => ep.role === 'game' && ep.protocol === 'udp' && ep.hostPort !== null),
  ];
  const gameUdpPort = gameEndpoints[0]?.hostPort ?? null;
  const declared = profile.advertised?.endpoints?.[0]?.address ?? null;
  const parsedDeclared = declared ? parseBindValue(declared) : { host: '', port: null };
  const sampleHost = parsedDeclared.host || '<server-hostname>';
  const effectivePort = parsedDeclared.port ?? gameUdpPort;

  return {
    gameUdpPort: effectivePort,
    dnsSrvExample: effectivePort !== null
      ? `_factorio._udp.${sampleHost} IN SRV 0 5 ${effectivePort} <target-host>.`
      : null,
    traefikNote: 'Traefik cannot route ordinary UDP traffic by DNS hostname alone (Factorio UDP has no Host/SNI header). Use Traefik only for HTTPS termination to the manager UI/API, and assign each Factorio server a dedicated host UDP port or dedicated Traefik UDP entrypoint.',
    reachability: 'unverified',
  };
}

function buildLocalEndpoints(profile, dockerHost) {
  const primaryGame = (profile.published ?? []).find((ep) => ep.role === 'game' && ep.protocol === 'udp' && ep.hostPort !== null)
    ?? (profile.configured ?? []).find((ep) => ep.role === 'game' && ep.protocol === 'udp' && ep.hostPort !== null)
    ?? null;
  if (!primaryGame) return [];

  const endpoints = [];
  const seen = new Set();
  const pushUnique = (entry) => {
    if (!seen.has(entry.address)) {
      seen.add(entry.address);
      endpoints.push(entry);
    }
  };

  if (primaryGame.rawHostIp && !isWildcardIp(primaryGame.rawHostIp) && !isLoopbackIp(primaryGame.rawHostIp)) {
    pushUnique({
      address: `${primaryGame.hostIp}:${primaryGame.hostPort}`,
      kind: 'bound-ip',
      label: 'Bound LAN IP',
      hostPort: primaryGame.hostPort,
    });
  } else if (isWildcardIp(primaryGame.rawHostIp) || profile.isHostNetwork) {
    if (dockerHost?.ip) {
      pushUnique({
        address: `${dockerHost.ip}:${primaryGame.hostPort}`,
        kind: 'host-ip',
        label: 'Host IP',
        hostPort: primaryGame.hostPort,
      });
    }
    if (dockerHost?.hostname) {
      pushUnique({
        address: `${dockerHost.hostname}:${primaryGame.hostPort}`,
        kind: 'host-name',
        label: 'Host Name',
        hostPort: primaryGame.hostPort,
      });
    }
  }
  return endpoints;
}

export function buildServerNetworking(server, containers = [], networkProfiles = new Map(), { dockerHost = null } = {}) {
  const existing = networkProfiles instanceof Map ? networkProfiles.get(server.id) : null;
  const profile = existing ?? extractContainerNetworking({
    Id: server.id,
    Name: `/${server.name}`,
    State: { Status: server.state, Running: server.state === 'running' },
    Config: { Env: [], Cmd: null, Labels: {} },
    HostConfig: { NetworkMode: server.networkMode ?? null, PortBindings: server.portBindings ?? null },
  }, {
    Id: server.id,
    State: server.state,
    Ports: (server.ports ?? []).map((p) => ({
      IP: p.ip,
      PublicPort: p.hostPort,
      PrivatePort: p.containerPort,
      Type: p.protocol,
    })),
  }, { isFactorio: true });

  const conflicts = detectPortConflicts(profile, containers, networkProfiles);
  const rcon = evaluateRconPrivacy(profile);
  const warnings = [...rcon.warnings];

  if (profile.configured.some((ep) => ep.ephemeral)) {
    warnings.push('One or more configured port bindings use an ephemeral host port; the published host port may change after container restart.');
  }

  const sanitizeEndpoint = ({ rawHostIp, ...visible }) => visible;
  const normalizedHost = (dockerHost && (dockerHost.hostname || dockerHost.ip))
    ? { hostname: dockerHost.hostname ?? null, ip: dockerHost.ip ?? null }
    : null;

  return {
    networkMode: profile.networkMode,
    isHostNetwork: profile.isHostNetwork,
    gamePort: profile.gamePort,
    rconPort: profile.rconPort,
    dockerHost: normalizedHost,
    localEndpoints: buildLocalEndpoints(profile, normalizedHost),
    configured: profile.configured.map(sanitizeEndpoint),
    published: profile.published.map(sanitizeEndpoint),
    advertised: profile.advertised,
    rcon,
    conflicts,
    warnings,
  };
}

export function missingServerNetworking(registration) {
  const profile = extractContainerNetworking({
    Id: registration.id,
    Name: `/${registration.name}`,
    State: { Status: 'missing', Running: false },
    Config: { Env: [], Cmd: null, Labels: {} },
    HostConfig: { NetworkMode: registration.networkMode ?? null, PortBindings: registration.portBindings ?? null },
  }, null, { isFactorio: true });
  const rcon = evaluateRconPrivacy(profile);
  const sanitizeEndpoint = ({ rawHostIp, ...visible }) => visible;
  return {
    networkMode: profile.networkMode,
    isHostNetwork: profile.isHostNetwork,
    gamePort: profile.gamePort,
    rconPort: profile.rconPort,
    dockerHost: null,
    localEndpoints: [],
    configured: profile.configured.map(sanitizeEndpoint),
    published: [],
    advertised: profile.advertised,
    rcon,
    conflicts: [],
    warnings: [...rcon.warnings],
  };
}
