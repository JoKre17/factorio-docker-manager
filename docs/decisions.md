# Decisions

## Project and scope

- Develop the manager separately from the independently maintained upstream
  Factorio image. Do not modify the upstream project.
- Support a private deployment initially, without authentication or
  authorization. Restrict network access; authentication and authorization are
  future work, not a reason to expose the current service. For now anyone who
  can access the service is trusted to use all management functions. Adding
  authentication later does not replace safe path handling, operation checks
  or protection of the Docker control interface.
- Prefer Docker as the deployment environment, minimal external requirements
  and dependencies, and a simple architecture. Keep the Node.js runtime backend
  dependency-free (Node standard library + Docker socket only). While the
  initial dashboard shipped as static single-file HTML, the Phase 1 UI redesign
  (Feature 14) moves the frontend to a React + Vite + Tailwind CSS SPA under
  `web/` compiled into static assets in a multi-stage `Dockerfile` and served
  by the same dependency-free Node.js HTTP server (zero runtime npm
  dependencies added to the server).
- Resemble the upstream layout with a root Compose file, `docker/Dockerfile`,
  development `docker/docker-compose.yml`, `docker/files/` scripts, and a
  `.github/workflows/` build workflow. Keep source and tests separate.

## Server management

- Manage separate, preconfigured Factorio containers and their persistent
  directories instead of creating a new container or mount for each world.
  Container discovery is not adoption: explicitly approve management.
- Start discovery using an opt-in direct Docker socket mount to avoid an extra
  service. This grants effectively host-level privileges even though the
  current API performs only reads. Consider a restricted controller later.
- Do not automatically restart a server that exits. Display the failure; warn
  about external restart policies or supervisors rather than silently changing
  them. Manager-created containers should have Docker restart policy `no`.
- Detect manual changes and container replacement; do not silently revert or
  recreate containers. Reinspect before operations and fail closed on
  uncertain ownership or conflicting mounts. An operator's attestation or
  container labels alone must not override uncertain ownership. Registration
  and snapshot review remain informational and do not authorize management.
- Persist explicit registrations as versioned JSON under `/data`, using a
  Compose-managed volume and atomic replacement. Registration snapshots omit
  environment variables and credentials. Drift is reviewed explicitly and
  known conflicts checked against all Docker containers, not only labeled
  ones. Within the documented trusted-host dedicated-directory model, current
  mapping checks can report verified without claiming absolute exclusivity.
  Adoption remains informational and management is blocked until operations
  implement their own checks.
- Each server needs its own host UDP game port; optional published RCON uses
  a separate TCP port. Keep RCON private. Do not equate the running container,
  health status, and externally reachable endpoint.
- Preserve existing data, create safe pre-change backups, stage changes and
  provide recovery. Start with offline operations; do not assume a valid
  archive is loadable or that changing a container's environment on disk
  changes an existing container.
- Fixed-name save activation uses the inspected existing `SAVE_NAME`, protected
  backup and restore recovery, not a Docker environment change. Manager starts
  recheck the selected file; explicit review is required when its digest
  changes, because legitimate server writes cannot be distinguished from
  external writes. Latest-mode activation is blocked pending a safe way to
  preserve and resolve autosaves; no wrapper has been adopted.
- Configuration templates need per-server overrides and separate secret
  handling. Server identity and player lists remain server-specific.
- Hostname/DNS and optional Traefik integration are deferred. Traefik UDP
  routing cannot select a backend by DNS hostname alone; DNS SRV is a
  possible Factorio hostname-to-port mechanism.

Backup decisions (implemented): backups live under `.manager/backups`, are
immutable once committed, are staged and committed by atomic rename, never
auto-deleted without explicit confirmed retention, and a failed backup blocks
starting until acknowledged. Staged restore and explicit rollback are
implemented; restore keeps the server stopped and never claims multi-directory
atomicity. Configurable time-based backup retention (feature 11) is implemented
for offline snapshots only: per-server policies and manual protection flags live
atomically in `retention-policies.json` beside `STATE_FILE` (preserving
committed backup manifest immutability), deletions require a fresh preview
fingerprint and explicit `confirm: true`, and protected backups, recovery-referenced
backups, the last usable recovery point, and incomplete/invalid entries are
never deleted. Online backup capture, off-host copies and mod archive copying
remain open.

Isolated world creation decisions (implemented): world generation runs in a
disposable, network-isolated, non-root, resource-bounded container pinned to
the target server's exact `imageId`, mounting only a private staging directory
under `.manager/worldgen/<server-id>/<operation-id>/factorio` (never live
server directories or live config secrets). Verified `mods/` files are copied
into staging rather than bind-mounted live. Validated generated archives are
staged into `.manager/uploads/<server-id>/<uuid>/` so activation stays a
separate confirmed feature 8 operation with protected backup and rollback.

Configuration templates and overrides decisions (implemented): templates must be
complete JSON objects for `server-settings.json`, `map-gen-settings.json`, or
`map-settings.json` and declare an exact `factorioVersion` (plus optional
`imageId`); missing/unknown or mismatched server versions fail closed. Because
protected secret storage is not yet designed, secret-field editing is blocked
in plain templates (non-empty values rejected on import) and in per-server
overrides (any secret key rejected, including `""` or `null`). Existing live
secret fields (`game_password`, `username`, `password`, `token`, `rcon*`, and
matching secret/credential keys) are preserved verbatim when writing the merged
file, and are always redacted in previews, responses, and journals. Server
identity (`server-id.json`), player lists (`server-adminlist.json`,
`server-banlist.json`, `server-whitelist.json`), and `rconpw` are never
editable via templates and are copied verbatim during staged `config/`
replacement. Application requires a stopped server, a current preview bound to
live `config/`, a verified protected pre-change backup, and reuses the durable
staged replacement and explicit rollback machinery without starting the server.

Multiple servers and networking decisions (implemented): each adopted server
is isolated by container ID across registrations, dedicated data child
directories, saves, backups, uploads, world generation, configuration overrides,
retention policies, and per-server lifecycle locks/journals (while data
mutations share the global in-process lock). Host UDP/TCP port conflicts are
checked across all Docker containers (bridge configured `PortBindings`, live
published ports, and `host`-network game UDP / RCON TCP ports) and fail closed
on adoption, drift review, `start`, and `restart`, while keeping `stop` and
offline data operations available. Configured, live published, and known
advertised endpoints are exposed separately without inventing external
reachability (`reachability: "unverified"` unless externally tested; optional
non-secret `factorio-docker-manager.advertised-endpoint` label only declares an
unverified endpoint). Non-loopback or host-network RCON exposure is surfaced as
a prominent privacy warning without ever reading or displaying RCON secrets.

Hostnames and security hardening decisions (implemented): opt-in operator
authentication uses `scrypt` (`AUTH_PASSWORD_HASH` or owner-only `0600`/`0400`
`AUTH_PASSWORD_FILE`), fails closed on `AUTH_REQUIRED=true` or malformed
config, uses bounded in-memory sessions with `HttpOnly; SameSite=Strict`
(and `Secure` when `COOKIE_SECURE=true` or TLS), enforces bounded per-IP and
global login rate limits (`429` + `Retry-After`), requires per-session
`X-CSRF-Token` plus same-origin `Origin`/`Sec-Fetch-Site` on mutating `/api/*`
requests, sets strict HTTP security headers and `Cache-Control: no-store` on
API responses, and writes a credential-free append-only `audit.jsonl` (mode
`0600`, size-rotated) exposed via bounded `GET /api/audit`. Unauthenticated
mode remains default for local loopback dev/tests with a clear UI warning.
Authentication does not make Docker socket access or host file operations safe;
TLS reverse proxies, restricted Docker controllers, image scanning/signing, and
off-host backups remain documented operational requirements. Read-only DNS SRV
(`_factorio._udp.<hostname>`) and Traefik UDP constraints are surfaced as
planning advisories without claiming external reachability. See
[security-and-hostnames](security-and-hostnames.md).

Server creation and Traefik UDP templating decisions (implemented): the manager
provides an opt-in server creation workflow (`POST /api/servers/create`,
`POST /api/servers/create-preview`, `GET/PUT /api/server-templates`) in
dedicated-data mode (`DEDICATED_DATA_ENABLED=1`) alongside a standalone Compose
template (`templates/factorio-server.compose.yml`) and CLI helper
(`scripts/create-factorio-server.sh`). Created containers are always left
stopped (`created`) with `RestartPolicy: no`, non-root manager `UID:GID`, a new
mode-`0700` server directory (never overwriting existing directories), and
loopback-only RCON (`127.0.0.1`). Mountable Traefik UDP label templates
(`config/traefik-labels.template.json`) and persistent user defaults
(`server-templates.json`, mode `0600`) generate Traefik **UDP** routers/services
(explicitly noting that Traefik cannot route raw Factorio UDP by hostname alone
so each server needs a dedicated UDP entrypoint and optional DNS SRV record).
The root `docker-compose.yml` is the single common Compose entrypoint.

Upcoming lifecycle phase decisions (planned, features 14–17):
- **Bundled Factorio 2.0+ DLC mods on restore (implemented):** Factorio 2.0+
  image-bundled DLC mods (`base`, `elevated-rails`, `quality`, `space-age`)
  ship inside `/opt/factorio/data/` rather than `/factorio/mods/` and are
  exempt from requiring `.zip` archive hashes during restore because restore
  already enforces exact `imageId` equality. Enabled custom mods continue to
  require archived `.zip` hash verification.
- **SPA frontend build boundary (Phase 1 / Feature 14):** Frontend build
  tooling (React, Vite, Tailwind CSS) lives exclusively in `web/` and executes
  in a build stage of the multi-stage `Dockerfile`. The production Node.js
  runtime image serves only the compiled static bundle and remains strictly
  zero-dependency at runtime.
- **Private local RCON awareness (Phase 2 / Feature 15):** RCON remains
  private and unpublished externally. An opt-in server-side RCON client may
  connect over loopback or an internal Docker network using
  `/factorio/config/rconpw` (read privately on disk, never sent to browsers,
  API responses, or logs) to query online players, run `/server-save`, and
  broadcast in-game restart warnings.
- **Shared mod library (Phase 3 / Feature 16):** Uploaded mod `.zip` archives
  are stored in `.manager/mods-library/` and inspected by reading `info.json`
  safely without unsafe extraction to disk. Per-server deployment and version
  changes require a stopped server, a protected pre-change backup, and explicit
  rollback support.
- **Managed upgrades & automatic rollback (Phase 4 / Feature 17):** While the
  manager never silently reverts manual drift or auto-restarts crashed servers,
  explicitly triggered or opt-in auto-upgrade flows may recreate a managed
  container to switch Factorio image versions while preserving mounts, ports,
  env, networks, Traefik labels, and manager registration. Every upgrade records
  the previous `imageId` and takes a verified protected pre-upgrade backup;
  because Factorio saves are forward-compatible only, failed post-upgrade
  health/log verification automatically downgrades to the previous `imageId`
  and restores the pre-upgrade backup.

These are intended design decisions, not claims that the features exist.
Detailed design choices such as a future controller boundary, backup retention
defaults and secret storage remain open.
