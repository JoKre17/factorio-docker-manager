# Factorio Docker Manager

A private, dependency-free Node.js management service for running and administering one or more [Factorio Docker](https://github.com/factoriotools/factorio-docker) servers safely on a Linux Docker host.

It runs as an independent container alongside your Factorio server containers—never modifying the upstream Factorio image—and enforces strict fail-closed ownership, port-conflict, backup, and security safeguards.

---

## Key Features

- **Server provisioning & DNS SRV helpers**: Provision new stopped Factorio servers directly from the Web UI (or CLI/Compose template) with private `0700` data directories, direct host UDP port publishing, loopback-only RCON, restart policy `no`, optional auto-adoption, persistent saved defaults (`server-templates.json`), default LAN host/IP connection hints, optional Public Server Address labels (`factorio-docker-manager.advertised-endpoint`), and live `docker-compose.yml` snippet previews.
- **Discovery, explicit adoption & drift tracking**: Discovers Factorio containers (running and stopped), stores credential-free snapshots, detects configuration/mount/port drift, and requires explicit operator adoption and review.
- **Verified ownership & lifecycle controls**: Start, graceful stop (with configurable grace period and force-kill detection), and verified restart—blocked automatically on drift, mount conflicts, port conflicts, or unresolved operations.
- **Read-only saves listing & staged uploads**: Bounded metadata listing of `/factorio/saves` (using pinned Linux descriptors) plus structural ZIP validation and deterministic fixed-name next-start activation with protected backups and rollback.
- **Isolated world generation**: Generates new Factorio worlds in disposable, network-isolated (`NetworkMode: none`), non-root, resource-bounded containers without touching live server data.
- **Configuration templates & per-server overrides**: Manage `server-settings.json`, `map-gen-settings.json`, and `map-settings.json` with version matching, redacted diff previews, secret preservation, and rollback.
- **Offline backups, staged restore, rollback & retention**: Verified SHA-256 offline backups outside `/factorio/saves`, staged restore with pre-change protected backups, explicit rollback, and configurable time-based retention pruning with low-disk warnings.
- **Multi-server networking & conflict detection**: Cross-container UDP/TCP host port conflict checks (including non-Factorio and stopped containers), separate configured/published/advertised endpoint reporting, RCON privacy warnings, and DNS SRV planning advisories.
- **Security hardening & audit log**: Opt-in `scrypt` operator authentication (`AUTH_REQUIRED=true`), HttpOnly `SameSite=Strict` sessions, login rate limiting, per-session CSRF protection, strict HTTP security headers, and an append-only credential-free `audit.jsonl`.

---

## Getting Started

### Prerequisites

- A **Linux host** with Docker and the Docker Compose plugin (`docker compose`)
- A local `ext4`, `xfs`, `btrfs`, or `zfs` filesystem for the dedicated Factorio data directory
- Rootful Linux Docker daemon without user-namespace remapping (required for verified ownership checks)

### Quick Start (Prebuilt GHCR Image — No `.env` or Repo Clone Needed)

Multi-architecture images (`linux/amd64` and `linux/arm64`, e.g. x86_64 servers and Raspberry Pi) are published to GitHub Container Registry at `ghcr.io/jokre17/factorio-docker-manager`.

1. **Create the dedicated Factorio data directory** (non-symlink, owned by UID/GID `1000:1000`, mode `0700`) and check your host's Docker socket group ID:

```sh
sudo mkdir -p /srv/factorio-data
sudo chown 1000:1000 /srv/factorio-data
sudo chmod 700 /srv/factorio-data
stat -c '%g' /var/run/docker.sock   # note this numeric GID (e.g. 999 or 988)
```

2. **Create a standalone `docker-compose.yml`** anywhere on your host (all settings are built directly into the Compose file—no `.env` file required):

```yaml
services:
  manager:
    image: ghcr.io/jokre17/factorio-docker-manager:latest
    container_name: factorio-docker-manager
    restart: unless-stopped
    user: "1000:1000"
    group_add:
      - "999" # Replace with the output of: stat -c '%g' /var/run/docker.sock
    environment:
      HOST: "0.0.0.0"
      PORT: "3000"
      DEDICATED_DATA_ENABLED: "1"
      RCON_ENABLED: "1"
      STATE_FILE: /managed-data/.manager/registrations.json
      # Optional: set to "1" on shared hosts / NAS (e.g. TrueNAS) running unrelated containers
      # ALLOW_SHARED_HOST: "1"
      # Optional: explicit host LAN IP to display for same-network player connections
      # MANAGER_HOST_IP: "192.168.1.50"
      # Optional: operator authentication (recommended if exposed beyond localhost)
      # AUTH_REQUIRED: "true"
      # AUTH_PASSWORD_HASH: ""
      # COOKIE_SECURE: "true"
    ports:
      - "127.0.0.1:3000:3000" # Change 127.0.0.1 to 0.0.0.0 only with AUTH_REQUIRED=true or HTTPS reverse proxy
    volumes:
      - /srv/factorio-data:/managed-data
      - /var/run/docker.sock:/var/run/docker.sock
```

> **Security note:** Mounting `/var/run/docker.sock` grants effectively host-level Docker privileges. Keep the port bound to loopback (`127.0.0.1:3000:3000`), or place the manager behind a TLS reverse proxy with operator authentication enabled (see [Enabling Operator Authentication](#enabling-operator-authentication)).

3. **Start the manager:**

```sh
docker compose up -d
```

Or if you cloned the repository, run the included [docker-compose.prod.yml](docker-compose.prod.yml) directly (tracks `ghcr.io/jokre17/factorio-docker-manager:main`):

```sh
docker compose -f docker-compose.prod.yml up -d
```

Open <http://127.0.0.1:3000>. All manager state (`registrations.json`, `operations.json`, `config-templates.json`, `retention-policies.json`, `server-templates.json`, `audit.jsonl`) and backups are persisted automatically under `/srv/factorio-data/.manager/`.

To update or stop the manager:

```sh
docker compose pull && docker compose up -d   # update to newest image
docker compose down                           # stop manager
```

### Image Tags & Versioning

The project follows Semantic Versioning starting at **`1.0.0`**, published automatically by GitHub Actions after all container tests pass:

| Tag | Meaning |
| --- | --- |
| `ghcr.io/jokre17/factorio-docker-manager:latest` | Updated on every push to `main` and every stable release tag (`vX.Y.Z`) |
| `ghcr.io/jokre17/factorio-docker-manager:1.0.0` | Exact pinned release (`v1.0.0`) |
| `ghcr.io/jokre17/factorio-docker-manager:1.0` | Latest patch in the `1.0.x` series |
| `ghcr.io/jokre17/factorio-docker-manager:1` | Latest minor/patch in the `1.x` series |
| `ghcr.io/jokre17/factorio-docker-manager:main` / `:sha-<short>` | Branch and commit tags |

To publish a new version release after committing changes to `main`:

```sh
git tag -a v1.1.0 -m "Release v1.1.0"
git push origin v1.1.0
```

### 3. Create one or more Factorio servers

#### Option A: From the Web UI (recommended)

1. Click **Create Server** in the dashboard.
2. Enter a server name (e.g. `world-a`), Factorio image (e.g. `factoriotools/factorio:stable`), and a unique UDP game port (`34197` for the first server, `34198` for the second, etc.).
3. Choose **Fixed save name** (recommended for deterministic save selection and staged uploads) or **Load latest save**.
4. Optionally enable **loopback RCON** (`127.0.0.1` only) and/or configure a **Public Server Address** (either a DNS SRV-backed FQDN without a port, or a direct `host:port`). Players on the same LAN can always use the shown Docker host name/IP and UDP port by default.
5. Check **Save server settings as defaults when creating** (or click **Save as defaults**) so your preferred image, save mode, and network mode pre-fill automatically for future servers.
6. Click **Preview Compose YAML** to check for port/name/directory conflicts and inspect the resolved `docker-compose.yml` snippet.
7. Click **Create Server** to create `${DEDICATED_DATA_DIR}/<name>` (`0700`), create the stopped Factorio container (`restart: "no"`), and auto-adopt it.

#### Option B: Via CLI script or Compose template

Use the included helper script to scaffold a server directory and Compose file:

```sh
DEDICATED_DATA_DIR=/srv/factorio-data ./scripts/create-factorio-server.sh \
  --name world-a \
  --port 34197 \
  --save-mode fixed \
  --save-name world
docker compose -f docker-compose.world-a.yml create
```

Or copy [templates/factorio-server.compose.yml](templates/factorio-server.compose.yml) and adopt the container from the dashboard.

### 4. Optional: Direct UDP Port Forwarding & DNS SRV Setup

Factorio multiplayer traffic uses raw **UDP** (`34197/udp` inside each container), so exposing each server directly on a unique host UDP port (`34197`, `34198`, ...) gives the lowest latency without proxy overhead:

1. Forward each server's **UDP** port (`34197/udp`, `34198/udp`, ...) on your router to your Docker host's LAN IP.
2. Optionally publish a DNS `SRV` record so players can connect by hostname without typing a port number (remember the trailing dot on the target host in DNS providers such as dynv6):
   ```dns
   _factorio._udp.world-a.example.com. 300 IN SRV 0 5 34197 gamehost.example.com.
   _factorio._udp.world-b.example.com. 300 IN SRV 0 5 34198 gamehost.example.com.
   ```
3. In **Create Server** (or container labels), optionally set the public address label (`factorio-docker-manager.advertised-endpoint`) to either `world-a.example.com` (SRV, no port) or `gamehost.example.com:34198` (direct `host:port`) so the dashboard displays copy-ready connect addresses alongside the host LAN IP/hostname.

For exposing the **manager Web UI/API** itself over HTTPS, you can place a TLS reverse proxy (such as Traefik, Caddy, or Nginx) in front of port `3000/tcp`—always enable operator authentication (`AUTH_REQUIRED=true`) and `COOKIE_SECURE=true` before exposing it off-loopback.

---

## Day-to-Day Management

- **Worlds & saves**: Open **View saves folder** on a verified server to list `.zip` saves, stage an uploaded save, or run **Isolated world creation** (disposable network-isolated container). Activate staged saves in fixed-name mode with a protected pre-change backup.
- **Configuration templates**: Click **Configuration templates** to import complete version-matched JSON templates (`server-settings.json`, `map-gen-settings.json`, `map-settings.json`), then click **Configure** on any server to set per-server overrides, preview redacted diffs, and apply safely while stopped. Existing live secrets, `server-id.json`, `rconpw`, and player lists are preserved untouched.
- **Backups, restore & retention**: Click **Create offline backup** on a stopped server, or **View backups** to preview/execute staged restores, explicit rollbacks, manual backup protection, and time-based retention pruning.
- **Multi-server networking**: Each server's **Network / ports** cell shows configured bindings, live published ports, advertised endpoints, RCON privacy checks, DNS SRV examples, and cross-container port conflicts.

### Enabling Operator Authentication

Generate a `scrypt` password hash offline (using the container image or local Node.js):

```sh
docker run --rm ghcr.io/jokre17/factorio-docker-manager:latest \
  node -e "import('./src/security.js').then(m => console.log(m.hashPassword(process.argv[1])))" 'your-strong-password'
```

Set `AUTH_REQUIRED: "true"`, `AUTH_PASSWORD_HASH: "<hash>"` (or mount a mode-`0600` `AUTH_PASSWORD_FILE`), and `COOKIE_SECURE: "true"` (when behind HTTPS) directly in your Compose `environment:` block (or in `.env` when building from source). See [docs/security-and-hostnames.md](docs/security-and-hostnames.md) for the complete threat model and hardening checklist.

---

## Local Development & Building from Source

Run directly with Node.js 18+ (no `npm install` needed for the backend):

```sh
npm start
npm test
```

Or clone the repository, copy `.env.example` to `.env`, set `DEDICATED_DATA_DIR` and `DOCKER_GID`, and build locally:

```sh
cp .env.example .env
docker compose up --build -d
```

For hot-reload development in Docker:

```sh
docker compose -f docker-compose.yml -f docker/docker-compose.yml up --build
```

---

## Documentation

- [Development and operations](docs/development.md)
- [Security hardening, threat model, and hostname planning](docs/security-and-hostnames.md)
- [Architecture and upstream integration](docs/architecture.md)
- [Decisions](docs/decisions.md)
- [Project progress and handoff](docs/progress.md)
- [Feature roadmap](docs/roadmap.md)
- [Planned features and safeguards](docs/features.md)
- [Factorio configuration inventory](docs/factorio-configuration.md)
