# Security Hardening, Threat Model, and Hostname Planning

This document covers the design, threat model, operational limits, and hostname
planning for **Feature 13 (hostnames and security hardening)**.

---

## 1. Threat Model

### Assets to protect
- **Docker host control plane**: the manager mounts `/var/run/docker.sock` (opt-in)
  to inspect containers, read logs, start/stop adopted containers, and run
  isolated world-generation containers.
- **Factorio server data**: saves, configuration (`server-settings.json`,
  `rconpw`, `server-id.json`, player lists), mods, and offline backups under
  `DEDICATED_DATA_DIR`.
- **Operator credentials & sessions**: the password hash (`AUTH_PASSWORD_HASH` /
  `AUTH_PASSWORD_FILE`), session cookies (`fdm_session`), and per-session CSRF
  tokens (`X-CSRF-Token`).
- **Sensitive diagnostics**: Docker container logs may contain unredacted
  Factorio tokens, passwords, or player IP addresses.

### Trust boundaries & critical security invariants
1. **Authentication alone does NOT make Docker socket access or host file operations safe.**
   - Mounting `/var/run/docker.sock` grants effectively **host-root** privilege
     even with a `:ro` bind mount (because Docker API `POST` calls travel over
     the Unix socket regardless of read-only filesystem flags).
   - Operator authentication prevents casual unauthorized access over a network,
     but a compromised manager process, stolen session, or compromised host
     account still has full Docker socket authority.
   - Therefore, all existing path-pinning (`O_PATH | O_NOFOLLOW`), mount-ID
     verification, ownership checks, confirmation tokens, and fail-closed
     invariants remain mandatory regardless of whether authentication is enabled.
2. **Transport security (TLS) is mandatory off-loopback.**
   - The manager's built-in Node HTTP server speaks plain HTTP only.
   - Whenever the manager is reachable over any non-loopback network, place it
     behind a TLS-terminating reverse proxy (e.g. Traefik, Caddy, or Nginx)
     with valid HTTPS certificates and set `COOKIE_SECURE=true` so session
     cookies are never transmitted over cleartext HTTP.
   - Keep the manager's own port bound to loopback (`127.0.0.1:3000`) or a
     private internal Docker network shared only with the reverse proxy.
3. **Unauthenticated mode is loopback-only.**
   - By default (when neither `AUTH_PASSWORD_HASH` nor `AUTH_PASSWORD_FILE` is
     set and `AUTH_REQUIRED` is not `true`), authentication is disabled to keep
     local loopback development and unit tests simple.
   - The dashboard displays a prominent warning banner in unauthenticated mode.
   - For any shared or remote deployment, set `AUTH_REQUIRED=true` along with
     `AUTH_PASSWORD_FILE` (mode `0600`/`0400`) or `AUTH_PASSWORD_HASH`. The
     manager fails closed at startup if `AUTH_REQUIRED=true` without valid
     credentials or if a hash is malformed.

---

## 2. Implemented Security Controls

### Operator authentication & sessions (`src/security.js`, `src/server.js`)
- **Password storage**: `scrypt` (`N=16384, r=8, p=1`, 64-byte derived key,
  16+ byte random salt) encoded as `scrypt$<saltHex>$<keyHex>` and verified with
  `crypto.timingSafeEqual`. Generate a hash offline using:
  ```sh
  node -e "import('./src/security.js').then(m => console.log(m.hashPassword(process.argv[1])))" 'your-strong-password'
  ```
- **Secret file hygiene**: `AUTH_PASSWORD_FILE` must be a regular file (never a
  symlink or directory) with owner-only permissions (`0600` or `0400`). File
  contents are never logged or returned in errors.
- **Session cookies**: opaque 256-bit random tokens (`fdm_session`) stored
  hashed (`SHA-256`) in a bounded in-memory session table (default cap: 100
  sessions, 30 min idle TTL, 12 h absolute TTL). Cookies are set with
  `HttpOnly; SameSite=Strict; Path=/` (plus `; Secure` when `COOKIE_SECURE=true`
  or TLS socket).
- **Rate limiting**: bounded per-IP (default 5 failures / 15 min) and global
  (default 30 failures / 15 min) failed-login throttles returning HTTP `429`
  with `Retry-After`.
- **Route protection**: when auth is enabled, only `GET /healthz`, `GET /`,
  `GET /api/auth/status`, and `POST /api/auth/login` are accessible without a
  session. Every other `/api/*` endpoint returns HTTP `401`.

### CSRF & cross-origin protection
- All mutating `/api/*` requests (`POST`, `PUT`, `DELETE`, `PATCH`) enforce:
  1. Same-origin `Origin` header check (when present, host must match `Host`).
  2. `Sec-Fetch-Site` check (when present, must be `same-origin` or `none`).
  3. Per-session `X-CSRF-Token` header verified with `timingSafeEqual` when
     authentication is enabled (except `POST /api/auth/login`).

### HTTP security headers
Every HTTP response includes:
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: no-referrer`
- `Permissions-Policy: accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=(), interest-cohort=()`
- `Content-Security-Policy`:
  - HTML (`/`): `default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`
  - API (`/api/*`) & other responses: `default-src 'none'; frame-ancestors 'none'; base-uri 'none'`
- `Cache-Control: no-store` on all `/api/*` responses.

### Credential-free durable audit log
- Append-only JSONL file (`audit.jsonl` beside `STATE_FILE`, mode `0600`) with
  automatic single-generation size rotation (`audit.jsonl` -> `audit.jsonl.1`
  at 2 MiB, capping total audit storage at ~4 MiB).
- Records authentication events (`auth.login.succeeded`, `auth.login.failed`,
  `auth.login.rate_limited`, `auth.logout`, `auth.csrf_rejected`) and all
  mutating management requests (`server.adopt`, `server.review`,
  `server.operation.*`, `server.upload`, `server.selection_review`,
  `server.config_*`, `server.retention_*`, `server.backup_protection`,
  `config.template_*`).
- Actors are recorded as a truncated SHA-256 session fingerprint
  (`session:<12-hex>`) or `unauthenticated-local`/`anonymous`. Raw passwords,
  password hashes, session cookies, and CSRF tokens are **never** written to
  the audit log.
- Bounded read-only view via `GET /api/audit?limit=N` (max 200 entries, reads
  at most the last 256 KiB).

---

## 3. Operational Hardening Checklist (Outside the Manager)

These protections cannot be enforced solely inside Node.js and must be applied
at the host/deployment layer before exposing the manager beyond loopback:

1. **TLS reverse proxy**: terminate HTTPS in front of the manager, restrict
   source IPs/VPN (WireGuard/Tailscale/LAN allowlist), and set
   `COOKIE_SECURE=true`.
2. **Restricted Docker socket proxy (future controller boundary)**:
   - Direct `/var/run/docker.sock` access is equivalent to host root.
   - If you use a Docker socket proxy, allow only the narrow endpoints the
     manager actually uses: `GET /containers/json`, `GET /containers/{id}/json`,
     `GET /containers/{id}/logs`, `GET /volumes/{name}`, `GET /info`,
     `POST /containers/{id}/start`, `POST /containers/{id}/stop` (and, only if
     using isolated world creation, `POST /containers/create`,
     `POST /containers/{id}/wait`, `DELETE /containers/{id}`).
   - Note that even a filtered socket proxy that permits `POST /containers/create`
     is high-privilege unless mount sources are strictly constrained; treat the
     manager host and credentials as privileged infrastructure.
3. **Dependency & image scanning / signed images**:
   - The manager itself has zero runtime npm dependencies.
   - Pin the Node Alpine base image and Factorio server images by immutable
     digest (`@sha256:...`), scan built images in CI (e.g. Trivy/Grype), and
     verify upstream signatures/provenance (e.g. Cosign) where available.
4. **Off-host backups & restore drills**:
   - Manager backups under `.manager/backups/` live on the **same disk** as live
     saves and do not protect against host loss, disk failure, or host
     compromise.
   - Replicate `.manager/backups/` off-host (e.g. `restic`/`borg`/`rsync` to
     immutable or append-only remote storage) and periodically test restoring
     into a fresh isolated Factorio container.

---

## 4. Hostname Discovery (DNS SRV) and Traefik Constraints

### Why Traefik cannot route ordinary Factorio UDP by hostname alone
- Factorio game traffic runs over **UDP** (default `34197/udp`).
- Unlike HTTP (`Host` header) or TLS (`SNI`), ordinary Factorio UDP packets do
  **not** carry a DNS hostname that a Layer-4 reverse proxy can inspect to
  multiplex multiple servers onto a single UDP port (`34197/udp`).
- Therefore:
  - **Traefik HTTP/HTTPS routers** are appropriate for terminating TLS in front
    of this **manager web UI/API** (e.g. `https://factorio-admin.example.com`),
    pointing to the manager's internal HTTP port (`3000`).
  - **Traefik cannot multiplex multiple Factorio game servers on `34197/udp` by
    hostname.** Each Factorio server still requires its own unique host UDP port
    (e.g. `34197/udp`, `34198/udp`, `34199/udp`), either published directly by
    Docker (recommended for lowest latency and clearest conflict checks) or
    forwarded via a **dedicated per-server Traefik UDP entrypoint** (one
    entrypoint per host UDP port).

### DNS SRV planning for friendly per-server hostnames
Factorio clients support DNS `SRV` records to resolve a hostname to a host +
non-default UDP port without players typing `:34198`:

```dns
; Point each logical server hostname to the Docker host A/AAAA record and its unique UDP port
_factorio._udp.world-a.example.com.  300 IN SRV 0 5 34197 gamehost.example.com.
_factorio._udp.world-b.example.com.  300 IN SRV 0 5 34198 gamehost.example.com.
```

- `buildHostnameAdvisory()` in `src/networking.js` and the dashboard's
  **Network / ports** column provide a read-only example DNS SRV record derived
  from the server's configured/published UDP port and optional
  `factorio-docker-manager.advertised-endpoint` label.
- **Operational limits**: the manager does not manage DNS zones, probe external
  DNS resolution, or verify NAT/firewall/UDP reachability (`reachability` is
  always reported as `unverified`).

---

## 5. Known Limitations of Feature 13

- **Single-operator password model**: authentication currently supports a single
  shared operator password hash (no multi-user RBAC or per-user accounts).
- **In-memory sessions**: restarting the manager clears active sessions
  (operators simply sign in again).
- **In-process rate limiter**: rate-limit counters reset on manager restart and
  rely on `request.socket.remoteAddress` (if behind a reverse proxy, configure
  per-IP rate limiting at the reverse proxy as well, because the manager sees
  the proxy's IP).
- **CSP `'unsafe-inline'`**: `public/index.html` is a single self-contained HTML
  document with inline `<style>` and `<script>`, so the HTML CSP currently
  allows `script-src 'unsafe-inline'` and `style-src 'unsafe-inline'`; all
  untrusted data (server names, logs, diffs, audit entries) is rendered via
  `textContent`, never `innerHTML`.
- **Same-disk audit log**: `audit.jsonl` is stored beside `STATE_FILE` on the
  manager's volume; an attacker with host-root or volume write access can alter
  or delete it. Forward logs off-host for tamper-evident retention.
