# Architecture

## Present

```text
Browser -- HTTP --> manager container -- optional Docker socket --> Docker engine
                    static dashboard + HTTP API                      |
                                                                    +--> Factorio containers
```

The manager image is built from this project, not from the Factorio image. The
runtime contains Node and application files, runs as a non-root user and has no
installed application packages. There is no compile step or dependency
installation, so a separate builder stage would not currently reduce the
runtime requirements. The image is based on the maintained Node Alpine image;
it still includes the runtime and tools supplied by that base image.
The manager uses Docker GET requests for discovery, reinspection and bounded
log snapshots. Explicit
adoption records a credential-free snapshot in a Compose-managed state volume;
it does not modify, start or stop containers or touch Factorio data. The only
mutating Docker requests for managed server containers are `POST /containers/{id}/start` and `stop?t=N` for one validated, adopted and verified container (see
[lifecycle controls](#lifecycle-controls)); isolated world creation additionally creates, starts, waits on, reads tail logs from, and force-removes one disposable, network-isolated container per generation operation (see [isolated world creation](#isolated-world-creation)); and the opt-in server creation workflow (`POST /api/servers/create` in dedicated-data mode) creates a new stopped Factorio container (`POST /containers/create?name=...`, restart policy `no`, non-root `UID:GID`, loopback-only RCON, optional Traefik UDP labels) after verifying no directory, name, mount, or port conflicts exist. No general Docker API is exposed. The root `docker-compose.yml` is the single common Compose entrypoint for dedicated-data mode and mountable template configuration (`config/traefik-labels.template.json`).

The upstream source inspected locally is `../factorio-docker` (outside this
project); its public source is
[factoriotools/factorio-docker](https://github.com/factoriotools/factorio-docker).
Its image's entrypoint owns Factorio startup, configuration initialization,
save selection, and health checking. Versions and custom entrypoints may
behave differently: inspect the deployed container rather than assuming it
matches this checkout. See the [configuration inventory](factorio-configuration.md).

## Intended integration

```text
Browser --> manager UI/API --> narrowly scoped controller --> Docker engine
                                    |                         |
                                    +--> managed data         +--> existing
                                         and backups               Factorio containers
```

This is a target, not an implemented service boundary. The first discovery
implementation uses direct socket access for simplicity; a more restricted
controller remains future design work; an optional scoped data-root mapping is implemented. A mounted Docker
socket gives effectively host-level control, even if mounted read-only; it is
opt-in. Never expose arbitrary Docker operations or arbitrary host paths through
the UI. Avoid adding a database, proxy, broker or other service without a
demonstrated need.

The browser does not need direct access to Docker or server files. The planned
backend obtains bounded log snapshots and may later manage containers and read or change registered
server data, exposing narrowly defined HTTP endpoints to the frontend. Static
HTML can include ordinary browser JavaScript to request data, submit changes
and update the page; continuous log streaming is not implemented.
No frontend framework or package is required for these interactions. The
dashboard, discovery, explicit registration, drift reporting and explicit
baseline review are implemented. The manager compares configured port bindings
rather than runtime port mappings, so stopping a server is not port drift.
Scoped ownership verification does
not prove absolute exclusivity. Lifecycle controls are implemented; data-management
APIs include a read-only, non-authoritative folder listing, offline backups,
staged restore/rollback and fixed-name upload selection.

Discovery currently polls all containers, including stopped ones, and matches
the configured upstream image reference. Image IDs, renamed or derived images
are not detected. Add Docker events and more robust identification later.
Show candidate discoveries, but require explicit adoption. Verify container
identity, actual mounts, configuration,
image, ports and restart policy; names and mutable tags alone are not proof.
Use stable manager labels and verified mounts for replacement matching, and
flag ambiguous identity or ownership. Reinspect before operations, detect
drift and reject overlapping directories, parent/child paths, symlink aliases
and named-volume conflicts. Manager locks serialize its own operations, not
external Docker or filesystem changes.

The optional dedicated-directory deployment binds one restricted host data
root into the manager, inspects the manager's own Docker mount, and checks all
container mounts and local bind-backed volume options. Only accessible, non-symlink
paths beneath that root can be mapped; outside or unknown mappings fail closed.
`verified` means the observable checks passed under the documented trusted-host
assumptions, not that aliases or outside actors have been ruled out. The manager
never mounts the host root or offers arbitrary path access. See the detailed
[setup and limitations](development.md#dedicated-data-directory-and-ownership-checks).
Registration and snapshot review cannot override an unverified result. Future
operations must re-inspect immediately, reject drift and conflicts and account
for TOCTOU and external changes.

## Read-only saves folder listing

`GET /api/servers/{id}/saves` provides only a **limited folder listing**, not
an authoritative inventory of saves used by Factorio. It is available only for an adopted, undrifted
container with a currently verified ownership result. It resolves the one
`/factorio` mount to the manager's dedicated data view (including only
inspected, local bind-backed volumes); it does not accept a path from the
request. The manager opens the view and server child as directory descriptors,
then traverses `saves` and opens every entry relative to pinned
descriptors with Linux `O_PATH | O_NOFOLLOW` (the numeric Linux `O_PATH` flag
is used because Node does not expose it). It obtains metadata without opening
device contents or following symlinks. It compares mount IDs, accepts only regular
files on the verified mount, includes case-insensitive `.zip` names, rejects
any nested directory, symlink, special file or filename containing U+FFFD
(including undecodable names), caps directory entries at 500, and permits at
most two inventory requests at once. Docker ownership/registration and
filesystem metadata are reinspected before responding. No save bytes are read
or written. Search permission on the directories is required; `O_PATH` does
not require file read permission and therefore does not prove a save is readable.

The manager separately inspects the deployed container before and after the
scan. The configured entrypoint must be exactly `/docker-entrypoint.sh`, with
no arguments. The environment is restricted to the explicit allowlist in
`src/docker.js` and must include the supported upstream `PATH`, `SAVES`,
`CONFIG`, `MODS`, `SCENARIOS` and `SCRIPTOUTPUT` values. Automatic mod
updates, duplicate or unknown environment variables (including `BASH_ENV` and
`LD_PRELOAD`), and malformed or overridden paths are blocked. `SAVE_NAME`
must be absent, empty, or a single non-traversing filename; absolute or
relative paths are blocked. Docker entrypoint, command and relevant selection
environment are checked for changes, without returning or storing their
values. This is not a verification of image contents, container writable-layer
changes or actual process behavior: even the expected entrypoint path or an
image using an upstream name can contain different code. The API sets `scope` to
`limited-folder-listing`, and the dashboard warns accordingly.

The response contains only basenames, byte sizes and filesystem modification
times. Current and next save are `null` with selection status `unknown`: this
manager does not inspect Factorio configuration, logs or archive contents to
guess save selection. Missing or inaccessible paths, symlinks, mount
changes, oversized directories and detected filesystem changes produce visible
errors. The scan is not an atomic snapshot: Factorio and other host actors can
change data or configuration after the final check, or change and restore it
between checks. No operation here provides exclusivity or
stops a running server.

## Lifecycle controls

`src/operations.js` implements start, graceful stop and restart. Each request
carries a per-action control token, a hash of the container's identity, state,
start/finish times, configuration, ownership result and registration, which the
dashboard obtains from `/api/servers`. For stop and restart the body must also
contain `confirm: true`. The flow is:

1. Reject requests for a server that already has an operation running (no
   queueing; other servers are independent), or whose previous operation is
   `uncertain` or `interrupted` and not acknowledged.
2. Write a `running` record to the durable journal (`operations.json` beside
   the registration file; owner-only, atomic). If that fails, nothing is sent
   to Docker.
3. Reinspect the container and all mounts immediately. Require an adopted
   registration, verified ownership, no conflicts, no drift, a matching token
   and a compatible state (start: exited/created; stop and restart: running).
   Otherwise return HTTP 409 and restore the previous record.
4. Return HTTP 202 and perform the Docker request in the background, with
   progress phases (`checking`, `stopping`, `starting`, `verifying`) visible in
   `/api/servers` and `GET /api/servers/{id}/operation`. Stop passes a grace
   period (default 60 s, `STOP_TIMEOUT_SECONDS` 1-600); Docker sends SIGTERM
   and force-kills after that. The HTTP request timeout is the grace period
   plus 30 s.
   **Restart is not Docker's restart endpoint**, which would hide a force-kill
   and start anyway. It is a confirmed stop, verification that the container
   exited with code 0, a fresh reinspection (same ID and image, verified
   ownership, no drift or conflict, state exited), and only then a start. A
   force-kill (137), failed, uncertain or nonzero stop, or any change during the
   stop, aborts with the container left stopped and a message saying it was not
   started.
5. Reinspect and classify the outcome: `succeeded`, `failed` (definitive Docker
   rejection, a state that does not match, a start that exited, a stop that
   ended in exit code 137 after force-kill, or no change because someone else
   already changed the state) or `uncertain` (timeout, connection failure,
   Docker 5xx, or an unverifiable result). The journal receives the final
   result. Success means only that Docker reports the expected state; Factorio
   readiness is not verified.

`uncertain` results, force-killed stops, results whose final journal write
failed (`journalUnresolved`; the durable record still says `running`), and
`running` records found after a manager restart (shown as `interrupted`), block
further controls for that server until the operator checks the container,
logs and saves and explicitly acknowledges the record, which also saves the
result durably (acknowledgement fails and stays blocked while the journal is
unwritable) (`POST /api/servers/{id}/operations/acknowledge`). Docker keeps running
or completes an operation that the manager no longer awaits. A journal that
cannot be read, is invalid or cannot be written disables controls (fail closed).
Requests must be `application/json` and, when an `Origin` header is present,
same-origin; the body is limited to 2 KiB. Lifecycle controls do not set a restart
policy, change environment or select a save, or remove containers; Docker
restart policies other than `no` are displayed as warnings.

Backup storage is `<data>/.manager/backups/<server-id>/<id>/`
(manifest.json, saves, config, mods). Restore staging and original directories
are kept separately from live saves:

```text
.manager/
  backups/<server-id>/<backup-id>/
  restores/<server-id>/<operation-id>/
    stage/
    original/
    replaced/
```

Keep backups outside live saves, so the upstream latest-save behavior cannot
select them accidentally. Restore/rollback are offline operations and replace
only `saves`, `config` and `mods`; they do not alter the container environment
or start the server. The manager inspects the actual upstream profile: latest
mode relies on unique backed-up ZIP mtimes, fixed mode requires its configured
`SAVE_NAME`, and generation-on-start is unsupported. A restore also requires
the exact inspected Factorio image ID recorded in the backup; changing and
reviewing the container image does not make an older backup compatible.
Unexpected live mod-directory files are refused, so unrecorded archives cannot
affect the restored mod selection. Mod archives are not copied; every required
mod hash must match a live file.

For latest-save mode, the manager preserves all backed-up ZIP timestamp
ordering, fsyncs each timestamp-adjusted staged save, and checks the actual
filesystem timestamps before replacement. If filesystem rounding changes the
ordering or makes the newest save ambiguous, staging fails without touching
live data. The pinned real-upstream test observes Factorio 2.1.24 selecting
the newer ZIP with a one-millisecond timestamp difference; this observation is
not generalized to arbitrary Factorio versions or filesystems.

The original live directory identities and staged replacements are journaled
through individual renames with directory synchronization. A protected
pre-change backup is retained separately. This is **not** atomic across the
three directories. An interrupted or uncertain operation keeps the server
stopped and blocks normal controls until explicit rollback; rollback verifies
the original directory identities and preserves the current live directories
under `replaced/<rollback-id>` before restoring those originals. The preview
summarizes the current state and its confirmation token binds the directory
snapshot; changes after confirmation or during rollback stop further
replacement. The preserved current directories are checked after each rename
and at completion, allowing rollback after Factorio has legitimately written
to a restored world without discarding those writes. Recovery history survives
later start/stop operations. Retention and off-host backups remain future work; do not infer atomicity or
Factorio loadability from these checks.

## Staged restore and rollback

`src/backups.js` verifies the selected backup manifest and copied-file hashes,
checks the selected upstream save and required mod hashes, computes staging
space, stages and verifies the replacement directories, then rechecks the live
data before each rename. `src/operations.js` serializes backups/restores and
rollbacks, requires a stopped adopted server with verified ownership, persists
recovery phases, creates the protected pre-change backup and exposes preview
and confirmation tokens. The UI never starts the server after restore or
rollback; start remains an explicit operator action.

`GET /api/servers/{id}/backups/{backup-id}/restore-preview` returns the
selection mode, target save, required mod filenames, staging estimate and a
fingerprint. `POST /api/servers/{id}/operations/restore` requires the current
token, fingerprint, backup ID and `confirm: true`. Rollback uses
`GET /api/servers/{id}/operations/{restore-operation-id}/rollback-preview` and
`POST /api/servers/{id}/operations/rollback`, naming the restore operation and
confirming its current preview. Stale tokens, changed mappings, unsupported
loading semantics and external directory changes fail closed. Same-disk
recovery and per-process locks do not prevent external writers or eliminate
the residual race after a final check.

## Uploaded saves and fixed-name selection

Uploads are stored outside live saves under `.manager/uploads/<server-id>/<uuid>/`,
with a SHA-256 manifest and an archive named by the manager rather than a client
path. Streaming is capped at 256 MiB; at most 100 staged/incomplete entries per
server and one simultaneous upload are allowed. The ZIP parser checks paths,
local and central headers, entry ranges, supported methods and flags, and a
2 GiB expanded-size limit without extracting. Unsupported ZIP64 central
directories and extra fields fail closed. These structural checks do not
decompress data, verify CRCs or prove Factorio can load the save.

Activation is limited to a stopped, verified, undrifted container with
`LOAD_LATEST_SAVE=false`, a configured existing `SAVE_NAME` and generation
disabled, with Docker restart policy `no`. A preview fingerprints and hashes all live saves, configuration and
mods and the upload. Confirmation creates a protected offline backup, rechecks
the preview, and reuses staged restore to replace the exact configured fixed
filename. Other live files are copied unchanged; original directories and
individual journaled renames provide the existing explicit rollback path.
Replacement of the three directories is not atomic.

The durable operation journal retains the selected fixed path, upload digest,
accepted current digest, image and environment fingerprint across subsequent
operations and manager restarts. Every manager-mediated start, including the
start half of restart, freshly checks these values and ownership. Start intent
is journaled before Docker is contacted, then the checks are repeated; after an
interrupted attempt the manager does not assume the world never ran. A changed
fixed-save digest blocks starting until an explicit, fresh review accepts the
current file without overwriting it. The current fixed save must itself pass
the same bounded structural/path checks. The manager cannot tell a legitimate
Factorio save from an external write. A subsequent restore invalidates the
selection until review; rollback restores its pre-operation selection state.
The running world remains unknown. Fixed-name mode does not automatically
resume a newer autosave. External Docker starts, restart policies, supervisors
and filesystem writers bypass these checks.

Latest-mode activation is blocked. Keeping only one ZIP in an isolated managed
live directory could make the first start unambiguous, but autosaves introduce
additional candidates and would require preserving and explicitly resolving
them before each subsequent start. An opt-in wrapper that starts a named file
would require separately provisioned, verifiable image/entrypoint support; the
current adoption profile neither installs nor verifies such a wrapper. Neither
approach is implemented, and changing a Docker environment file cannot change
an existing container's configuration.

## Isolated world creation

`src/worldgen.js` generates a new Factorio world in isolated staging without
modifying any live server data, then hands off the validated archive to feature
8's staged uploads store for separate confirmed activation.

World generation is available only for an explicitly adopted, ownership-verified,
undrifted stopped (`exited`) server in the supported upstream profile, serialized
under the per-server and global data-operation locks. The manager creates a
private staging tree under `.manager/worldgen/<server-id>/<operation-id>/factorio/`
(mode `0700`), copies only verified regular files from the server's live `mods/`
directory (pinned descriptors, mount-ID checks, symlink/subdirectory/special-file
refusal, bounded total size; never live saves or config secrets), writes a
minimal `config.ini` pointing `write-data` at `/factorio`, and optionally writes
validated `map-gen-settings.json` and `map-settings.json` (each <= 256 KiB JSON
object) along with optional validated `preset` and `seed` (`0`–`4294967295`).

The manager creates a disposable Docker container using the target server's
exact inspected `imageId` (never a mutable tag), running as the non-root manager
`UID:GID`, with `NetworkMode: "none"`, `RestartPolicy: "no"`, `Privileged: false`,
`CapDrop: ["ALL"]`, `SecurityOpt: ["no-new-privileges:true"]`, `ReadonlyRootfs: true`,
a 64 MiB `noexec,nosuid` tmpfs at `/tmp`, bounded memory/CPU/PIDs, and a single
bind mount of the staging `factorio/` directory at `/factorio:rw`. The container
runs `/opt/factorio/bin/x64/factorio` (via `/bin/box64` if present) with
`--create /factorio/saves/generated.zip` and `--mod-directory /factorio/mods`,
and is labeled `factorio-docker-manager.role=worldgen` so discovery ignores it.

After the container exits with code 0, the manager removes the disposable
container, rechecks server/ownership/configuration state, and streams
`generated.zip` from a pinned descriptor through `stageUpload()` (full structural
ZIP validation, 256 MiB archive cap, 2 GiB expanded cap, SHA-256 read-back).
Docker exit code 0 alone is never treated as proof of validity or loadability.
On any failure or timeout, the explicitly tracked disposable container is
force-removed and the staging directory is cleaned up; live server directories
are never modified. Activation remains a separate confirmed feature 8 operation
(`selection-preview` + `select`) with protected backup and rollback.

## Configuration templates and overrides

`src/config-templates.js` persists imported complete configuration templates
(`server-settings.json`, `map-gen-settings.json`, `map-settings.json`) and
per-server JSON overrides atomically in `config-templates.json` beside the
registration state file (mode `0600`). Templates must pass structural
completeness checks for their target file, must specify a valid Factorio
version string (and optionally a pinned `imageId`), and must not contain
non-empty secret values. Per-server overrides are validated through
`mergeSettings` (`src/settings.js`) and reject any secret keys (even empty
strings or `null`), prototype-pollution keys, and non-JSON values.

`POST /api/servers/{id}/config/preview` requires an explicitly adopted,
ownership-verified, undrifted stopped (`exited`) server in the supported
upstream profile, an exact match between `template.factorioVersion` and the
server's inspected `factorio.version` label (plus `imageId` when pinned), and
default `SERVER_SETTINGS_FILE` when targeting `server-settings.json`. It scans
live `/factorio/config` via pinned descriptors, merges the secret-stripped
template and overrides, preserves all existing live secret fields verbatim in
memory (never in responses, previews, or journals), and returns a redacted
structural diff with a fingerprint and confirmation token bound to the live
`config/` snapshot.

`POST /api/servers/{id}/operations/apply-config` is serialized with backups,
restores, rollbacks, selections and world generation. After revalidating the
preview fingerprint and server state, it creates a verified protected
pre-change backup, stages a replacement `config/` directory under
`.manager/restores/<server-id>/<operation-id>/` copying every other live config
file verbatim (`server-id.json`, `server-adminlist.json`, `server-banlist.json`,
`server-whitelist.json`, `rconpw`, and any other files) alongside the newly
rendered target file, verifies read-back SHA-256 hashes, swaps `config/` via
journaled renames, and leaves the server stopped. Existing rollback endpoints
(`rollback-preview` and `rollback`) support rolling back `apply-config`
operations (including interrupted renames) by restoring `original/config` while
preserving current live `config/` under `replaced/<rollback-id>/config`.

## Backup retention

`src/retention.js` persists per-server time-based retention policies and manual
backup protection flags atomically in `retention-policies.json` beside
`STATE_FILE` (mode `0600`), without mutating committed immutable backup
manifests under `.manager/backups/<server-id>/`. Retention applies to offline
snapshots only; online capture requires a separately verified consistency
mechanism.

Each policy configures six bounded non-negative integers: `keepAllMinutes`
(keep all complete backups with `0 <= age <= keepAllMinutes * 60_000` ms),
`hourly`, `daily`, `weekly`, and `monthly` (keep the newest complete backup per
age-relative bucket `k = floor(age / unit)` for `0 <= k < count`, using 1 h,
24 h, 7 d, and 30 d units against an injectable evaluation clock), and
`lowDiskBytes` (low-disk-space warning threshold, floored by
`BACKUP_RESERVE_BYTES`). Protection is fail-closed:

- Manifest-protected backups (`protected: true`, including pre-change backups
  from restore/select/apply-config and manual backups created with
  `protected: true`) and manually protected backup IDs are never deleted.
- The newest complete usable backup (`last-usable-recovery-point`) is always
  kept, even when all retention counts are zero or all backups are older than
  the configured windows.
- Backups referenced by active or retained recovery records in
  `operations.json` (`backupId`, `targetBackupId`, `preChangeBackupId`,
  `recovery.*`, and `recoveryHistory`) are never deleted.
- Future-dated backups (clock skew), incomplete staging directories, invalid
  backups, unreadable timestamps, and unrecognized entries are never deleted
  automatically and are surfaced explicitly in previews.

`GET`/`POST /api/servers/{id}/backups/retention-preview` computes the exact
keep/delete plan, keep reasons, reclaimable bytes, `statfs` disk status and
low-disk warnings, and a confirmation `fingerprint` + `token` bound to the
current backup inventory, policy, protection set, recovery references, and
candidate list. `POST /api/servers/{id}/operations/prune-backups` requires
`confirm: true`, runs serialized under the per-server and global data-mutation
locks in `LifecycleController`, revalidates the preview and ownership before
each deletion, rechecks each manifest's `protected` flag before unlinking via
pinned descriptors on the verified mount, and reports partial or failed
deletions explicitly as `failed` (`requiresAcknowledgement: true`) with per-ID
deleted and failed details.

## Networking

`src/networking.js` extracts safe, credential-free networking metadata per server
and detects host UDP/TCP port conflicts across **all** Docker containers (both
Factorio and non-Factorio, running and stopped, excluding disposable
`worldgen` containers).

- **Configured endpoints** come from `HostConfig.NetworkMode`,
  `HostConfig.PortBindings`, and safe non-secret Factorio port/bind settings
  (`PORT`, `BIND`, `RCON_PORT`, and `--port`/`--bind`/`--rcon-port`/`--rcon-bind`
  when present; `BIND` with an explicit port overrides `PORT`). Secrets such as
  `RCON_PASSWORD`, `TOKEN`, `USERNAME`, and `PASSWORD` are never read into
  networking metadata, registrations, or API responses.
- **Published endpoints** come from live `NetworkSettings.Ports` (falling back
  to `/containers/json` `Ports` when needed) for running bridge containers, are
  always empty when a container is stopped, and are explicitly labeled
  `host-network` when running in `host` network mode.
- **Known advertised endpoints** are reported separately as `unknown` unless
  explicitly declared via the non-secret container label
  `factorio-docker-manager.advertised-endpoint` (`host:port` or `[ipv6]:port`).
  In all cases `reachability` is explicitly reported as `unverified`; external
  reachability is never assumed or claimed without testing.
- **UDP/TCP port conflict detection** compares host port claims across bridge
  `HostConfig.PortBindings`, live published ports, and `host` network mode
  effective game UDP and RCON TCP ports. Wildcard bindings (`""`, `0.0.0.0`,
  `::`) collide with specific host IPs on the same port and protocol (UDP and
  TCP on the same port number do not collide); ephemeral host ports (`""` or
  `"0"`) are flagged as warnings and checked only via live published ports when
  running. Port conflicts block adoption, drift review, `start`, and `restart`
  (fail closed), while keeping `stop` and offline data operations available.
- **RCON privacy** flags any RCON TCP port (`27015/tcp` or configured
  `RCON_PORT`) bound to a non-loopback interface (`0.0.0.0`, `::`, `""`, or a
  non-`127.0.0.1`/`::1` IP) or exposed by `host` network mode without a
  loopback `--rcon-bind` as an explicit privacy warning in both `/api/servers`
  and the dashboard.

Multi-server workflows remain isolated per adopted server ID across
registrations, dedicated data subdirectories, save listings, backups, uploads,
world generation, configuration overrides, retention policies, and per-server
operation locks/journals (while data-mutating operations share the global
in-process data lock). Read-only DNS SRV (`_factorio._udp.<hostname>`) and Traefik UDP planning
advisories are provided by `buildHostnameAdvisory()` in `src/networking.js` and
displayed in the dashboard's **Network / ports** column.

## Security hardening and audit logging

`src/security.js` implements opt-in operator authentication (`scrypt` password
hashes via `AUTH_PASSWORD_HASH` or owner-only `AUTH_PASSWORD_FILE`, failing
closed on `AUTH_REQUIRED=true` or invalid configuration), bounded in-memory
sessions (`fdm_session` cookie with `HttpOnly; SameSite=Strict; Path=/` and
optional `Secure`), per-IP/global login rate limiting (`429` + `Retry-After`),
CSRF enforcement (`X-CSRF-Token` + `Origin`/`Sec-Fetch-Site`), HTTP security
headers on all responses, and a credential-free append-only JSONL audit log
(`audit.jsonl` beside `STATE_FILE`, mode `0600`, size-rotated, exposed via
bounded `GET /api/audit`). See
[security-and-hostnames](security-and-hostnames.md) for the full threat model,
TLS reverse-proxy requirements, restricted Docker access guidance, and DNS SRV /
Traefik UDP constraints.

## Guided save flows, downloads & local RCON awareness (Phase 2)

- **Safe save & backup downloads (`src/backups.js`, `src/server.js`)**:
  `GET /api/servers/{id}/saves/{name}/download` and
  `GET /api/servers/{id}/backups/{backupId}/saves/{name}/download` stream
  validated `.zip` archives using pinned directory descriptors, `O_NOFOLLOW`,
  Linux `O_PATH` metadata pinning, mount-ID checks, and regular-file checks
  with `Content-Type: application/zip`, `Content-Disposition: attachment`, and
  `Cache-Control: no-store`.
- **Existing save staging & guided SPA wizards (`src/server.js`, `web/`)**:
  `POST /api/servers/{id}/saves/{name}/stage` reads an existing live `.zip`
  (including `_autosave*.zip`) via pinned descriptor, validates it through
  `stageUpload()`, and returns `{ upload }` for Feature 8 fixed-name preview and
  confirmed activation with protected backup and explicit rollback. The SPA
  provides guided step-by-step modals for **Load this save**, **Upload & Load**,
  and **Create & Load**.
- **Opt-in local RCON (`src/rcon.js`, `src/docker.js`, `src/server.js`)**:
  A dependency-free Source RCON TCP client (`node:net`, 5 s timeout, bounded
  frames, enabled via `RCON_ENABLED=1` or `rconEnabled: true`) connects solely
  to verified loopback (`127.0.0.1`/`::1`) or private RFC1918/ULA Docker bridge
  IPs from container inspection using `/factorio/config/rconpw` read via pinned
  descriptors (never returned over HTTP or logged). Exposes
  `GET /api/servers/{id}/rcon/status` (`/players online`, `/time`),
  `POST /api/servers/{id}/rcon/save` (`/server-save`), and
  `POST /api/servers/{id}/rcon/announce` (single-line `<= 200` chars, control
  chars and leading `/` rejected, prefixed `[Manager] `).

## Shared Mod Library & Per-Server Deployment (Phase 3)

- **Shared mod library (`src/mods.js`, `src/uploads.js`, `src/server.js`)**:
  `ModLibraryStore` stores uploaded `.zip` archives under
  `<view>/.manager/mods-library/` (mode `0700`, verified manager UID and mount ID,
  outside every server's `/factorio/mods/`). Uploads validate central-directory
  and local-header ZIP structure via `inspectZipStructure()` (256 MiB limit,
  bounded entry count, no path traversal, no symlinks/special files) and read
  `<modFolder>/info.json` directly from the archive (`stored` method 0 or
  `deflate` method 8 via `inflateRawSync` capped at 512 KiB output) without
  extracting files to disk. Bundled DLC names (`base`, `elevated-rails`,
  `quality`, `space-age`) are rejected to prevent spoofing; exact-SHA-256
  re-uploads deduplicate idempotently while same-`(name, version)` byte
  mismatches fail with HTTP 409.
- **Per-server inspection & deployment (`src/backups.js`, `src/operations.js`)**:
  `GET /api/servers/{id}/mods` reads `/factorio/mods/` and `mod-list.json` via
  pinned descriptors, inspects installed `.zip` `info.json` safely, and checks
  `factorio_version` compatibility and `dependencies` against the server's
  inspected version. `POST /api/servers/{id}/mods/preview` binds a confirmation
  fingerprint/token to the live `mods/` snapshot, and
  `POST /api/servers/{id}/operations/apply-mods` runs serialized under the
  per-server and global data-mutation locks on a confirmed stopped server: it
  creates a protected pre-change backup, stages replacement `mods/` preserving
  `mod-settings.dat` and verifying SHA-256 hashes, swaps `mods/` via journaled
  renames (`recovery.directories: ['mods']`), and keeps the server stopped with
  explicit `rollback-preview` / `rollback` support.

## Patch Checking & Automated Upgrades with Auto-Rollback (Phase 4)

- **Durable update policy store (`src/updates.js`)**:
  `UpdatePolicyStore` persists per-server settings (`autoCheckEnabled`,
  `checkIntervalMinutes` 30–1440, `channel` `'stable' | 'latest' | 'pinned'`,
  `autoUpgradeEnabled` opt-in, `requireZeroPlayers`, `healthTimeoutSeconds`
  60–300), `lastCheckedAt`, `lastCheck`, and `failedVersions` atomically in
  `update-policies.json` beside `STATE_FILE` (mode `0600`, fsynced, serialized
  write queue). `checkLatestReleases()` queries
  `https://factorio.com/api/latest-releases` with a strict 10 s timeout and
  64 KiB cap (falling back gracefully when offline and inspecting local
  `factoriotools/factorio` images via `inspectImage`).
- **Seamless container recreation & identity migration (`src/docker.js`, `src/registrations.js`, `src/backups.js`, `src/operations.js`)**:
  `recreateManagedContainer()` extracts the inspected container's configuration
  (`Env`, `Entrypoint`, `Cmd`, `User`, `ExposedPorts`, `Labels` excluding stale
  `factorio.version`, `HostConfig` mounts/ports/network/restart policy/limits,
  and custom Docker networks), removes the stopped old container without
  `v=1` (preserving mounts), and creates the replacement container under the
  same name. Because Docker assigns a new 64-hex container ID,
  `migrateServerIdentity()` atomically migrates registrations
  (`replaceRegistration` preserving `registeredAt`), `.manager/{backups,uploads,restores,worldgen}/<id>`
  (updating `manifest.serverId`), `operations.json`, `retention-policies.json`,
  `config-templates.json`, and `update-policies.json` from `oldId` to `newId`.
- **Managed upgrade pipeline & automatic downgrade (`src/operations.js`, `src/server.js`)**:
  `POST /api/servers/{id}/upgrade/preview` checks adoption, ownership, drift,
  upstream profile, disk space, and live custom mod compatibility against the
  target Factorio version. `POST /api/servers/{id}/operations/upgrade` pulls
  and verifies the target image before touching the running container, stops
  gracefully (with RCON 0-player verification for unattended auto-upgrades),
  creates a protected pre-upgrade backup, durably records `previousImageId` and
  `previousContainerSpec`, recreates and starts the new container, and polls
  Docker health and bounded container logs for fatal Factorio/mod errors. On
  non-zero exit, `unhealthy` status, fatal log errors, or timeout, it
  automatically stops the failed container, recreates the container pinned to
  `previousImageId`, restores the protected pre-upgrade backup (since Factorio
  saves are forward-compatible only), restarts the previous version, records the
  bad version/imageId in `failedVersions` to prevent retry loops, and requires
  operator acknowledgement.
- **Unattended scheduler**: an `unref()`'d periodic `setInterval` in
  `createApp` (cleaned up on `server.close()`) checks adopted servers on their
  configured interval and triggers unattended upgrades only when
  `autoUpgradeEnabled === true`, the target is not in `failedVersions`, no
  incompatible mods are detected, no other operation/data mutation is active,
  and `requireZeroPlayers` passes via local RCON (`onlineCount === 0`).
