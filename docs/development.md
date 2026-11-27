# Development and operations

## Requirements and commands

Docker with Compose is sufficient to build and run the manager. A Docker socket
is needed for discovery, adoption and logs, but not for running the HTTP service. No
Factorio container, database, npm install or build tool is needed.
Alternatively, run locally with Node.js 18 or newer:

```sh
npm run build:web   # builds the React + Vite + Tailwind SPA into web/dist/
npm start
npm test
```

The Node.js backend (`package.json`) remains 100% dependency-free at runtime. Frontend build tooling (`React`, `Vite`, `Tailwind CSS`, `lucide-react`) lives exclusively under `web/`, builds into `web/dist/` (or `/app/public` inside the multi-stage `docker/Dockerfile` image), and is served by `src/server.js` with strict path-traversal checks and a `script-src 'self'` CSP (no `'unsafe-inline'` scripts). If `web/dist/` has not been built locally, `src/server.js` falls back to `public/index.html`.

The local process defaults to `127.0.0.1:3000`. Test fixtures are in memory;
HTTP tests use a temporary loopback port and a simulated Docker socket in a new
temporary directory. Docker image integration tests use isolated manager containers and simulated
Docker/filesystem fixtures. The opt-in restore integration test starts only new
Factorio containers with dedicated data directories and removes only resources
it created. No test uses existing Factorio servers or data. Follow the
isolated integration-test rules in [progress](progress.md).
Filesystem fixtures use `os.tmpdir()`; set `TMPDIR` to a writable isolated
directory when necessary. The image integration script sets `TMPDIR=/data`
because the non-root image's application directory is not writable.

## Registration state

The manager stores explicit container registrations in the versioned JSON file
`/data/registrations.json` by default. Set `STATE_FILE` to change the path when
running Node directly. Both Compose configurations mount a dedicated named
volume at `/data`, so registrations survive manager-container recreation.
`docker compose down` preserves the volume; removing it explicitly also removes
the registrations.

The file records the full immutable Docker container ID, configured image and
image ID, Factorio version label, network/restart settings, ports, mounts, and
registration time. It does not record container environment variables,
credentials, or arbitrary Docker inspection data. Writes use a versioned
schema, a private temporary file, file/directory synchronization, and atomic
replacement. A new state directory is created with mode `0700` and the state
file is written with mode `0600`.

Adoption is `POST /api/servers/{container-id}/adopt`; it re-discovers the
container before recording it and rejects known mount conflicts. The dashboard
keeps missing registrations visible and never associates a replacement by
name; same-name adoption is rejected until the old registration is resolved.
Adoption and review do not change containers or Factorio data. Every adopted
registration remains informational only and blocked from management.

The dashboard compares image identity, name, version label, mounts, configured
port bindings, network mode and restart policy with the registered snapshot.
Environment variables and other configuration are not compared; credentials
are not stored.
Review displays previous and current values and requires confirmation. The
server reinspects before accepting a review and rejects stale reviews and known
mount conflicts. Review changes only the snapshot; it does not certify mount
ownership, accept replacements, or prevent subsequent external changes.

## Dedicated data directory and ownership checks

The default deployment is informational and reports ownership as unverified. To
obtain `verified`, use the standalone opt-in Compose file below on a **trusted,
rootful Linux Docker host without user namespace remapping**. This is a narrow
supported model, not an assertion of absolute exclusive access. No button,
label or operator attestation overrides a failed check.

1. Choose a **new**, dedicated, absolute host directory outside Docker's data
   directory. Its entire host path must have no symlinks, and its ancestors must
   be controlled by trusted administrators. Create it as the host user whose
   numeric UID will run the manager and Factorio; set mode `0700`. Do not reuse
   or chown existing data automatically. ACLs, parent directory permissions,
   SELinux/AppArmor and filesystem policy must permit the intended access.
2. Create one immediate child directory per server (for example `world-a`),
   named with ASCII letters, digits, dot, underscore or hyphen and starting
   with a letter or digit, also owned, writable and searchable by that UID.
   The manager checks the child's owner and effective write/search access;
   its real and effective UID/GID must match. Configure the Factorio
   container with **exactly one** writable persistent mount at `/factorio`,
   pointing to that child. No additional server mounts are supported. Confirm
   the actual image entrypoint's runtime UID/GID and permissions, not just the
   configured Docker user: images may change users during startup. The manager
   never changes ownership or modes. Provision or migrate data deliberately
   outside the manager, with backups; never point this example at an existing
   directory without verifying it first.
3. Set `DEDICATED_DATA_DIR` to that host path, `MANAGER_UID` and `MANAGER_GID`
   to the numeric manager identity (defaults 1000:1000), and `DOCKER_GID` to
   the socket group. The manager UID must be non-root and must own the data
   root as seen inside the container. A mode-0700 root means the Factorio
   process generally needs the same effective UID. The GID matters for socket
   access and for the Factorio data's own permissions; group membership alone
   does not bypass the root's 0700 mode.

```sh
cp .env.example .env
# Set DEDICATED_DATA_DIR=/absolute/path/to/new-dedicated-directory and DOCKER_GID="$(stat -c '%g' /var/run/docker.sock)"
docker compose up --build -d
```

The root `docker-compose.yml` is the single common entrypoint: it binds the
dedicated data root at `/managed-data`, mounts `${MANAGER_CONFIG_DIR:-./config}`
read-only at `/config` (providing `traefik-labels.template.json`), binds
`/var/run/docker.sock`, and persists all manager state (`registrations.json`,
`operations.json`, `config-templates.json`, `retention-policies.json`,
`server-templates.json`, `audit.jsonl`) under `/managed-data/.manager/`.
For local hot-reload development, layer `docker/docker-compose.yml`:
`docker compose -f docker-compose.yml -f docker/docker-compose.yml up --build`.
The default Docker hostname must remain the container ID prefix; do not
override `hostname`, `HOSTNAME`, or the self-inspection environment. Docker
socket access remains effectively host-root authority. Restrict dashboard access.

Docker bind mounts and local-driver named volumes backed by host directories
are supported. For a volume, Docker's inspected driver must be `local`, scope
`local`, mountpoint must match the container mount, and options must be exactly
`type=none`, `o=bind`, and `device=<absolute child directory>`; other options,
plugins, default Docker-managed volumes, unavailable inspection and remote or
network volumes are unverified. A volume name is never proof of its backing
path. A credential-free hash of a verified volume mapping is stored for drift
comparison; older registrations or previously unverified mappings require an
explicit review when the mapping becomes verifiable. Review remains informational.

For example, a separate Factorio Compose project may define the following
volume and mount it at `/factorio`, after preparing the new `world-a` directory:

```yaml
volumes:
  world-a:
    driver: local
    driver_opts:
      type: none
      o: bind
      device: "${DEDICATED_DATA_DIR}/world-a"
```

Changing the definition of an existing Docker volume does not necessarily
change its backing options; inspect the actual volume rather than assuming
Compose has recreated it. Never remove an existing volume as a setup shortcut.

The manager inspects itself, daemon security options, all running and stopped
containers, and relevant volume configurations. It checks private root
permissions, the server child's owner and write/search access, a unique
data-view mount and private bind propagation, matching list/inspect mount metadata,
accessible in-root paths without symlinks, nested filesystem mounts in its view,
and same, parent/child, volume-name and resolvable alias conflicts. A mount
outside the dedicated root on **any other container** is unverified even if it
looks lexically distinct: its alias relationship cannot be established from
this view. The manager's own root bind and its actual Docker socket mount are
special-cased. In practice unrelated containers with host binds or ordinary
volumes can make verification unavailable; isolate the daemon if necessary.
Missing, changed, unsupported or inaccessible metadata fails closed. Docker
inventory is not an atomic snapshot. Known conflicts block adoption and review;
unverified adoption/review remains informational, not permission to manage.

The data-view filesystem type reported by Linux mountinfo must be `ext4`,
`xfs` or `btrfs`. Unknown or unavailable types and all others, including NFS,
CIFS, FUSE, overlay and tmpfs, are unverified. Move the dedicated directory to
a supported local filesystem rather than overriding the check. A filesystem
type alone cannot prove its underlying storage is local: remote block devices,
loop devices, virtualized storage or layered configurations may still back an
allowed type. These are unsupported unless the trusted host administrator can
establish that the storage and its backing layers satisfy the local-host model.
The manager cannot inspect or verify those backing layers.

Verification assumes the Docker socket is the same local daemon whose host
filesystem is bound into the manager, Docker inspection is truthful, and host
administrators control the host namespace and the full directory path. It
cannot see all host mount namespaces, bind aliases outside the view, hard links,
non-Docker processes, other daemons or administrators. In particular the
operator must ensure no other access or aliases to these data directories.
Docker reports a configured source path, not the inode currently attached to
the Factorio container. The checks cannot establish whether a directory was
renamed, replaced or mounted over after the container's bind was created, or
whether a later host mount has propagated into the manager view. Such changes
are unsupported: the trusted host must keep the entire mapping stable while
containers exist. `verified` describes the observed declared mapping under
these assumptions, not proof that both containers currently see the same inode.
Permissions do not constrain root or the same UID. Nested/alternate host mounts,
network filesystems, rootless Docker, Docker Desktop, remote/forwarded daemons,
userns-remap and untrusted host actors are unsupported. Docker's security
options check cannot prove the rest. Symlinks within a mounted data tree are
not recursively audited; the owner/access check only covers the data directory
itself, not its contents, Factorio's effective identity or future operations.
Access checks can be invalidated by changes or fail to predict all filesystem
and security-policy decisions. Future file operations must safely traverse and
revalidate their own paths. Checks are point-in-time: external actors can race
inspection, review or later operations. No locks can stop them. Feature 4 and
later operations must independently reinspect, check both verified status and
absence of drift, serialize their own work and handle these residual races;
none is implemented here.

If state is malformed or its version is unsupported, the API reports an error
instead of resetting it. Stop the manager and back up the state volume/file
before recovery. Restore a known-good copy or deliberately repair the JSON
while preserving unique container IDs. Version 1 files are read without
rewriting; their existing records show port configuration and restart retry
count as requiring review. A successful write upgrades the
file to version 3, preserving other unreviewed records. Version 2 is also read;
verified named-volume mappings require review. Back up state before upgrading;
older manager versions cannot read version 3.

Normal container build and run:

```sh
docker compose up --build
docker compose down
```

Development source mounts and Node watch mode:

```sh
docker compose -f docker/docker-compose.yml up --build
docker compose -f docker/docker-compose.yml down
```

Source and public files are mounted read-only. Node watch restarts on changes
to imported JavaScript files. The HTML is read at startup, so restart the
development container after editing it. Rebuild after changing the Dockerfile
or package metadata. Both Compose configurations are manager-only.

## Enable Docker discovery

The default Compose configurations do not mount Docker's socket. For a Linux
host with the standard `/var/run/docker.sock`, explicitly enable it:

```sh
export DOCKER_GID="$(stat -c '%g' /var/run/docker.sock)"
docker compose -f docker-compose.yml -f docker/docker-compose.socket.yml up --build
```

For development, substitute `docker/docker-compose.yml` for the first Compose
file. Use the same `-f` options for `docker compose down`. The supplementary
numeric group gives the non-root manager user access to the socket; ensure the
socket's permissions actually allow that group access. Alternative socket
locations, rootless Docker, Docker Desktop and remote daemons need a separately
configured mount and permissions; they are not covered by this example.

Socket access grants effectively host-level Docker control, **including with
the read-only bind mount**. The dashboard is unauthenticated, so use only a
trusted host and loopback or trusted network. The manager sends Docker GET
requests, plus start and stop POSTs for verified adopted containers (restart is
a verified stop followed by a rechecked start, never Docker's `/restart`; see [lifecycle controls](#lifecycle-controls)); the socket itself, including a
read-only mount, does not enforce any such restriction.
The dashboard displays selected container metadata, including mount sources
that may reveal host paths. It does not expose environment variables or
unfiltered Docker inspection data, but logs can contain credentials and other
sensitive information. Anyone with dashboard access can read logs, including
for discovered, unadopted containers. Protect the network and browser session;
the manager does not redact logs.

The inventory refreshes every 10 seconds and can be refreshed manually. It
matches only containers whose configured image reference names
`factoriotools/factorio` (including Docker Hub's qualified names); image IDs,
renamed images and derived images are not automatically recognized. A match is
a candidate, not proof of compatibility or adoption. State, health, exit
status, image version label if present, port mappings, mounts, network mode and
restart policy come from Docker. Docker errors are shown rather than treated
as an empty inventory. Container removal during inspection can cause a
temporary error until the next refresh.

Select **View logs** for a running or stopped discovered candidate, then
refresh to obtain a new snapshot or retry after a disconnect. Closing clears
the displayed output. The manager requests the latest 200 Docker log lines
with timestamps and does not follow the stream. It keeps at most the last
256 KiB of log bytes, marking truncated output (which may start mid-line or
mid-character); a Docker response exceeding 4 MiB fails rather than consuming
unbounded memory. At most four log requests run concurrently, with a five-second
log response timeout. Logging drivers may not support reading logs, and a
removed container, Docker failure or interrupted response is shown as an error.
Empty logs do not establish readiness. Docker state and Docker health are
separate; Factorio readiness and external reachability are not verified.
Logs are returned with `Cache-Control: no-store`, are not persisted by the
manager, and are rendered as text; browser or infrastructure behavior outside
the manager is not controlled.

## Start parameters

| Parameter | Default | Meaning |
| --- | --- | --- |
| `HOST` | local Node: `127.0.0.1`; image/Compose: `0.0.0.0` | HTTP bind address inside the process. Binding to container loopback prevents normal Docker port forwarding. |
| `PORT` | `3000` | HTTP listener port, an integer from 1 through 65535. Compose also uses it as the container-side mapped port. |
| `MANAGER_PORT` | `3000` | Compose host-side port, bound to `127.0.0.1`; not an application setting. |
| `DEDICATED_DATA_ENABLED` | unset | Set to `1` only with the supported `/managed-data` bind and Docker self-inspection; see dedicated-directory setup. |
| `AUTH_PASSWORD_HASH` | unset | Opt-in operator password hash in `scrypt$<saltHex>$<keyHex>` format (mutually exclusive with `AUTH_PASSWORD_FILE`). |
| `AUTH_PASSWORD_FILE` | unset | Path to an owner-only (`0600`/`0400`) regular file containing the `scrypt` password hash. |
| `AUTH_REQUIRED` | `false` | Set to `true` to fail closed at startup if authentication is not configured. |
| `COOKIE_SECURE` | `false` | Set to `true` behind a TLS reverse proxy so session cookies include the `Secure` attribute. |

For direct Docker use with a different internal port, set `PORT` and adjust
the container side of `-p`, for example:

```sh
docker run --rm -e PORT=3001 -p 127.0.0.1:8080:3001 factorio-docker-manager
```

`EXPOSE 3000` is image metadata, not a restriction.
The entrypoint uses `exec` so the requested process receives container signals.
The manager handles Docker's SIGTERM by closing its HTTP server.
The default command is `node src/index.js`; supplying another command to
`docker run` or Compose replaces it.

`GET /healthz` reports the HTTP process is responding, not Docker connectivity
or Factorio health. `GET /api/servers` returns discovered candidates and
registrations, or HTTP 503 with a Docker/state error.
`GET /api/servers/{full-container-id}/logs` reinspects an official-image
candidate and returns `{text, truncated}`, or HTTP 503 if unavailable.
`GET /api/servers/{full-container-id}/saves` is available only for an adopted,
undrifted server with verified ownership. It returns names, sizes and
modification times for case-insensitive `.zip` files directly in the mapped `/factorio/saves`
folder; it never reads save contents. This is **only a limited folder listing**,
not proof that Factorio uses that directory or an exhaustive inventory of its
saves. Docker inspection requires the exact `/docker-entrypoint.sh` entrypoint
with no arguments, a strict environment allowlist with default upstream data
paths and `PATH`, no automatic mod updates, and no absolute or path-containing
`SAVE_NAME`. Missing, overridden, duplicate, malformed or unknown variables are
blocked; see `src/docker.js` for the supported environment. Configuration is
reinspected but image contents, writable-layer changes, runtime behavior and
actual save selection are not verified; no relevant values or secrets are
returned or stored. Linux `O_PATH | O_NOFOLLOW` descriptors obtain file metadata
without opening device contents; file read permission is not required and is
not verified. Missing or inaccessible directories, changed ownership/mounts,
nested directories, symlinks, special files, undecodable names and detected concurrent filesystem changes produce visible errors
(HTTP 404 for unadopted/missing servers, 409 for stale or unverified state,
503 for unavailable data). Inventory is limited to 500 directory entries and
two concurrent requests. Current and next save are reported as unknown, not
guessed from timestamps. The scan is a metadata snapshot, not an atomic
snapshot; a Factorio process or external actor can still change data after its
final verification.
`POST /api/servers/{id}/operations/{start|stop|restart}` takes
`{"token", "confirm"}` and returns HTTP 202 with an operation record, or 400
(missing confirmation/token, bad content type), 403 (cross-origin), 404, 409
(stale, blocked, duplicate or conflicting) or 503 (journal/Docker failure).
`POST .../operations/acknowledge` takes `{"operationId"}`.
`POST /api/servers/{container-id}/adopt` explicitly registers a currently
discovered candidate; duplicate IDs return HTTP 409, missing candidates return
HTTP 404, and persistence failures are reported rather than acknowledged.
Invalid `PORT` values cause startup to fail.

## Lifecycle controls

Controls appear on adopted containers whose ownership is verified (see the
dedicated-directory setup above) and have no drift. **Start** needs no
confirmation and does not change Factorio configuration or save selection;
note that upstream's own latest-save behavior still applies. **Stop** and
**restart** ask for confirmation and use a stop grace period of 60 s by default
(`STOP_TIMEOUT_SECONDS`, 1-600). Restart is a verified graceful stop followed by
a freshly checked start; it never starts after a force-kill, failure,
uncertainty or change. A force-kill (exit code 137) is a failure because the
latest save may be incomplete, and must be acknowledged before any start. Operation state is stored in `operations.json` beside
`STATE_FILE` (owner-only); recovery means checking the container with Docker
and its logs, then acknowledging the dashboard entry, or deleting a corrupt
journal only after verifying nothing is running. The manager never restarts a
container after an exit and never changes its Docker restart policy; if the
policy is not `no`, the dashboard warns that Docker or the host may restart it.
Known limitations: external actors can still change containers between
reinspection and the Docker call; Docker state is not Factorio readiness;
a restarted manager
cannot learn the outcome of an interrupted operation beyond current Docker
state; pause, kill, remove and create are not offered.

## Offline backups

`POST /api/servers/:id/operations/backup` (with the token from
`lifecycle.backup`) and `GET /api/servers/:id/backups`. Requires the dedicated
data deployment, ownership verification and a stopped, undrifted server in the
supported upstream profile. `BACKUP_MAX_BYTES` and `BACKUP_RESERVE_BYTES` tune
the size cap and free-space reserve. After a failed or interrupted backup,
acknowledge the operation; remove `incomplete-*` directories under
`.manager/backups/<server>/` manually. Limitations are listed in
[progress](progress.md#feature-6-offline-backups).

## Staged restore and rollback

The dashboard offers restore from a verified backup and an explicit rollback
from a completed or interrupted restore. Restore is available only for an
adopted, verified, undrifted container that is confirmed `exited`, with a
supported upstream entrypoint/configuration. The preview validates the backup,
requires an exact match between the backup source image ID and the currently
inspected server image ID, checks every required hash-only mod file against the
live mod directory, and rejects any live mod-directory file absent from the
backup manifest, calculates staging space and reports the save the inspected
upstream mode is configured to load. Confirmation uses a fresh preview
fingerprint and control token; stale previews fail with HTTP 409.
Restore and rollback previews share a one-request concurrency cap because
validating their file sets can be I/O intensive; excess concurrent requests
receive HTTP 503 and can be retried.

The manager inspects `LOAD_LATEST_SAVE` and `SAVE_NAME` rather than changing
them. The supported upstream entrypoint passes `--start-server-load-latest`
when `LOAD_LATEST_SAVE=true`; the manager compares the saved ZIP modification
times at full available nanosecond precision and requires a unique newest
timestamp. It fsyncs each timestamp-adjusted staged file and verifies that the
filesystem preserved the complete ZIP timestamp ordering; rounding or ties
that could change the winner fail before live data is replaced. The pinned
2.1.24 integration test confirms the actual startup log selects the newer ZIP
when the two ZIP mtimes are one millisecond apart. This does not establish
semantics for every Factorio version or filesystem.
For `LOAD_LATEST_SAVE=false`, the configured `SAVE_NAME` must exist in the
backup. `GENERATE_NEW_SAVE=true`, unsupported profiles and missing or tied
selection data are refused. Restore does not start the server; start it
explicitly and inspect its logs/readiness.

Every enabled non-`base` mod must have a matching archived `.zip` hash in the
backup and the identical live file. This deliberately fails closed for enabled
mods with no archived hash, including image-bundled DLC that is not present as
a file in `/factorio/mods`; that bundled-mod case is not yet supported.

Before changing live directories, restore creates and verifies a protected
pre-change backup. It copies and hashes saves/config/mod settings into
`.manager/restores/<server-id>/<operation-id>/stage`, validates copied files
and rechecks the preview, server and mappings. It then moves the existing
`saves`, `config` and `mods` directory identities into `original` and installs
the staged directories one at a time. Each phase is written to the durable
operation journal and each directory rename is synchronized. **This is not an
atomic multi-directory transaction**: a crash can leave a mixed state.

The server remains stopped throughout. After interruption or any uncertain
change, lifecycle controls fail closed; use the explicit rollback preview and
confirmation. The preview summarizes current directory state and the
confirmation token binds that snapshot. Rollback preserves each current live
directory by moving it under
`.manager/restores/<server-id>/<restore-operation-id>/replaced/<rollback-id>`,
then verifies its identity/content signature before restoring the original
directory. This supports legitimate server writes after restore without
discarding them. A change after preview or during rollback is detected and
stops further replacement; already-moved directories remain in recovery.
Restore history is kept across later start/stop actions and manager restarts.
Recovery directories are never auto-deleted. Same-disk recovery is not a
substitute for off-host backup.

The opt-in actual-upstream check is:

```sh
sh e2e/factorio-restore.sh
```

It requires the `docker:dind` image already present on the host and network
access to pull `factoriotools/factorio:2.1.24` and the manager's Node base
image. It creates a new `.factorio-restore-validation` directory, a disposable
privileged Docker-in-Docker container, and only new offline Factorio containers
with new saves/config. It refuses to reuse an existing directory or named
container and cleans only resources it created. It does not use or alter the
shared daemon's containers, volumes or server data. The test verifies actual
upstream latest-save selection from close restored timestamps, performs an
actual start/stop, then explicitly rolls back while preserving and verifying
the post-start live directories before confirming the original save loads
again. A separate fixed-name container verifies that the configured path wins
over a newer archive and remains the loaded path on another startup after its
contents are replaced. This is an upstream behavior test, not a manager save
selection feature. It disables Space Age for this fixture because
bundled DLC mods are not archived as files under `/factorio/mods`. Do not run
it on a host where privileged containers are not trusted.

Limitations: structural ZIP validation does not establish that Factorio can
load an archive; the opt-in integration checks one pinned upstream image and
specific latest-save and fixed-name scenarios, not arbitrary versions/configurations.
Mod archives remain hash-only and must already exist with matching hashes;
unexpected live mod files and bundled DLC mods are refused. Directory
replacement is not atomic, external writers can race final checks, data is
stored on the same filesystem, and recovery files require deliberate manual
cleanup only after verifying they are no longer needed.

Run exactly one manager per state/data root: operation locks and the journal
are in-process, not cross-process, so a second manager is an unsupported
external actor.

## Save upload and fixed-name selection

For an adopted, verified, undrifted stopped server, open the saves panel,
stage a ZIP, preview its activation and confirm. Upload alone never changes
live data. The API accepts `POST /api/servers/{id}/uploads` with
`Content-Type: application/octet-stream`, a simple ASCII `X-Save-Name` ending
in `.zip`, and a raw ZIP body. `GET .../uploads` lists staged uploads without
revalidating their contents. An upload is capped at 256 MiB, expanded sizes at
2 GiB and archive entries at 10,000; staging requires 256 MiB reserve in
addition to the maximum upload. At most 100 staged/incomplete entries per
server and one simultaneous upload are allowed. Failed or interrupted staging
is retained under `.manager/uploads` and is not usable. Carefully inspect and
remove unneeded staging manually; automatic retention is not implemented.

ZIP paths, local and central records, entry overlap, supported types, flags,
methods and extra fields are checked; archives are never extracted by the
manager. ZIP64 central directories, encryption, symlinks, special files and
unknown extra fields are refused. Structural validation does **not** decompress
entries or check CRCs and cannot establish Factorio loadability or mod
compatibility. Files are stored under random manager-chosen IDs, never a path
supplied by the client.

`GET .../uploads/{upload-id}/selection-preview` checks fixed-name mode and
returns a fingerprint and token. `POST .../operations/select` takes
`{"uploadId","token","previewToken","confirm":true}`. It verifies a protected
pre-change backup, rechecks the confirmed live and upload snapshots, then uses
the restore workflow to replace the configured fixed ZIP while preserving
other files. The original directories and backup remain available through
the same rollback-preview and rollback API as a restore. The server remains
stopped; the directory replacements are not atomic as a group.

The selected path, original upload hash and accepted live-file hash are stored
in the operation journal and rechecked for each manager start and restart.
If the live file changed after activation or play, start fails closed: use
`GET .../selection-review`, inspect the old and current hashes, and confirm
with `POST .../selection-review` containing
`{"token","previewToken","confirm":true}`. Review does not modify the save.
The live fixed save must also pass the upload ZIP restrictions, including the
256 MiB size limit, at preview, review and every manager start.
The manager cannot distinguish legitimate server writes from outside writes;
it never silently reinstalls the uploaded bytes. A restore invalidates the
selection until review; rollback returns the selection to its pre-operation
state. The dashboard warns that fixed-name mode does not automatically resume
a newer autosave, and the running world remains unknown.

Selection requires the supported upstream fixed-name profile, an existing
configured fixed save, generation disabled, Docker restart policy `no`, a verified backup-compatible data
layout and matching required mod hashes. Latest-mode activation is rejected.
Ordinary starts without an explicit manager selection retain their previous
behavior. External starts, restart policies, supervisors and filesystem
writers bypass manager checks; there is still a race after the final check.
Exactly one manager is supported. Image names and entrypoint inspection do
not prove writable-layer or runtime integrity. See
[architecture](architecture.md#uploaded-saves-and-fixed-name-selection).

## Isolated world creation

`POST /api/servers/{id}/operations/generate` accepts a JSON body (up to 544 KiB)
with a fresh `lifecycle.generate.token`, a simple ASCII `name` ending in `.zip`,
and optional `preset` (<= 64 bytes), `seed` (`0`–`4294967295`),
`mapGenSettings` (JSON object <= 256 KiB), and `mapSettings` (complete Factorio
`map-settings.json` JSON object <= 256 KiB; Factorio rejects partial
`map-settings.json` objects). It requires an adopted, ownership-verified,
undrifted stopped (`exited`) server in the supported upstream profile and is
serialized with backups, restores, rollbacks and selections.

Generation runs a disposable container from the target server's exact inspected
`imageId` with `NetworkMode: "none"`, non-root manager `UID:GID`, dropped
capabilities, `no-new-privileges`, read-only rootfs, and resource bounds
configured via:

| Parameter | Default | Meaning |
| --- | --- | --- |
| `WORLDGEN_TIMEOUT_SECONDS` | `120` | Generation timeout in seconds (10–600). |
| `WORLDGEN_MEMORY_BYTES` | `2147483648` (2 GiB) | Disposable container memory limit (>= 256 MiB). |
| `WORLDGEN_NANO_CPUS` | `2000000000` (2 CPUs) | Disposable container CPU limit in nanocpus (>= 0.1 CPU). |
| `WORLDGEN_PIDS_LIMIT` | `256` | Disposable container PIDs limit (32–4096). |
| `WORLDGEN_MAX_MOD_BYTES` | `1073741824` (1 GiB) | Maximum total size of live `mods/` files copied into staging (>= 1 MiB). |

Live server data is never mounted into the generation container or modified. On
success, the produced archive is structurally validated via the feature 8 upload
validator and committed under `.manager/uploads/<server-id>/<uuid>/`; activate
it separately through feature 8 (`selection-preview` and confirmed `select`).
Disposable containers and staging directories under `.manager/worldgen/` are
cleaned up automatically; if a manager restart interrupts generation, inspect
Docker for containers labeled `factorio-docker-manager.role=worldgen` and
`.manager/worldgen/` before acknowledging.

Requirements and limitations: requires Docker socket permission to create,
start, wait on, read logs from, and remove disposable containers, plus
sufficient free disk space on the dedicated data volume for copied mods,
generated archive (<= 256 MiB), and reserve. Assumes the target image provides
`/opt/factorio/bin/x64/factorio` (or `/bin/box64` on emulated ARM64) and
`/opt/factorio/data`; custom or non-standard image layouts fail closed.
Structural ZIP validation does not prove Factorio can load the save under
changed mods or future image versions. Bundled Space Age DLC mods remain
subject to feature 7/8's mod-file restrictions during activation.

The isolated real-Factorio end-to-end check is:

```sh
sh e2e/factorio-worldgen.sh
```

It uses a disposable `docker:dind` daemon and newly created temporary
directories/containers only, verifies failure isolation, generates a real
`factoriotools/factorio:2.1.24` world, activates it via feature 8, and confirms
real Factorio loads the activated world.

## Configuration templates and overrides

Imported templates and per-server overrides are stored atomically in
`config-templates.json` beside `STATE_FILE` (mode `0600`). Supported target
files are `server-settings.json`, `map-gen-settings.json`, and
`map-settings.json` (up to 100 templates, 256 KiB per template, 64 KiB per
override).

- `GET /api/config/templates`, `POST /api/config/templates`, and
  `DELETE /api/config/templates/{template-id}` list, import, and delete
  templates. Templates must be complete for their target file, declare a valid
  `factorioVersion` (and optional `sha256:` `imageId`), and have no non-empty
  secret fields (empty `""` placeholders from upstream examples are accepted
  and stripped).
- `GET /api/servers/{id}/config/overrides` and
  `PUT /api/servers/{id}/config/overrides` read and save per-server overrides
  for an adopted server without modifying live files. Overrides reject all
  secret keys (even `""` or `null`) and prototype-pollution keys.
- `POST /api/servers/{id}/config/preview` validates the stopped, verified,
  undrifted server, enforces exact Factorio version (and optional `imageId`)
  compatibility and default `SERVER_SETTINGS_FILE` for `server-settings.json`,
  and returns a redacted diff, lists of preserved secret fields and preserved
  config files, notes, and a confirmation `fingerprint` + `token`.
- `POST /api/servers/{id}/operations/apply-config` requires
  `{"token","previewToken","templateId","overrides","confirm":true}`. It
  revalidates the live config snapshot, creates a verified protected pre-change
  backup, stages a replacement `config/` directory preserving `server-id.json`,
  player lists, `rconpw`, and live secret values verbatim, swaps `config/` via
  journaled renames, and keeps the server stopped. Use the standard
  `rollback-preview` and `rollback` endpoints to restore the original `config/`
  directory if needed or after an interrupted rename.

Limitations: structural completeness checks verify required top-level keys,
not Factorio's full runtime schema; exact `factorioVersion` label matching is
required; secret-field editing remains disabled until protected secret storage
is designed; changes to `map-gen-settings.json` and `map-settings.json` affect
only newly generated worlds, not existing saves; external filesystem writers
can still race final checks.

## Backup retention

Per-server time-based retention policies and manual backup protection flags are
stored atomically in `retention-policies.json` beside `STATE_FILE` (mode
`0600`). Committed backup manifests under `.manager/backups/` remain immutable.
Retention applies to offline snapshots only; online capture requires a
separately verified consistency mechanism.

- `GET /api/servers/{id}/retention` and `PUT /api/servers/{id}/retention` read
  and save the server's policy (`keepAllMinutes`, `hourly`, `daily`, `weekly`,
  `monthly`, `lowDiskBytes`). Defaults: `keepAllMinutes: 60`, `hourly: 24`,
  `daily: 7`, `weekly: 4`, `monthly: 3`, `lowDiskBytes: 1073741824` (1 GiB).
- `PUT /api/servers/{id}/backups/{backup-id}/protection` sets
  `{"protected": true|false}` for a complete backup. Immutable manifest-protected
  backups (pre-change backups or manual backups created with
  `{"token", "protected": true}`) cannot be unprotected (HTTP 409).
- `GET`/`POST /api/servers/{id}/backups/retention-preview` evaluates the saved
  (or candidate) policy against the current backups using age-relative time
  buckets (`keepAllMinutes`, `hourly`, `daily`, `weekly`, `monthly`), returning
  kept backups with reasons, deletion candidates, skipped incomplete/invalid
  entries, reclaimable bytes, `statfs` free-space status and low-disk warnings,
  and a confirmation `fingerprint` + `token`.
- `POST /api/servers/{id}/operations/prune-backups` requires
  `{"token", "previewToken", "confirm": true}` (plus optional `policy` matching
  the preview). It is serialized with backups, restores, rollbacks, selections,
  world generation and config applies, fails closed (HTTP 409) if the inventory,
  policy, protection state, or bucket window changed after preview, and reports
  any failed or partial deletion as `failed` (blocking further operations until
  acknowledged) with exact `deleted` and `failed` backup IDs.

Limitations: retention only prunes offline backups explicitly on operator
confirmation (no background auto-prune timer); incomplete staging directories
(`incomplete-*`), invalid backups, and unrecognized entries are reported and
skipped rather than auto-deleted; online backup capture and off-host replication
remain future features.

## Multiple servers and networking

Multiple Factorio servers can be adopted and managed independently when each
server has its own immediate child directory under `DEDICATED_DATA_DIR` and
non-overlapping host UDP/TCP ports. Per-server lifecycle controls (`start`,
`stop`, `restart`) serialize independently per container ID, while data
mutations (`backup`, `restore`, `rollback`, `select`, `generate`,
`apply-config`, `prune-backups`) serialize globally in-process without sharing
state across servers.

Each server entry in `GET /api/servers` includes a `networking` object
(displayed in the dashboard's **Network / ports** column) that separates:

- **Configured endpoints**: from `HostConfig.NetworkMode`,
  `HostConfig.PortBindings`, and safe non-secret Factorio settings (`PORT`,
  `BIND`, `RCON_PORT`, and `--port`/`--bind`/`--rcon-port`/`--rcon-bind`).
- **Published endpoints (live)**: from `NetworkSettings.Ports` when running
  (empty when stopped; explicitly labeled `host-network` in `host` mode).
- **Known advertised endpoints**: `unknown` by default, or `declared` if the
  container sets the non-secret label
  `factorio-docker-manager.advertised-endpoint=<host>:<port>`. External
  reachability is always reported as `unverified` because the manager does not
  probe external networks.

Port conflict detection inspects all Docker containers (including non-Factorio
and stopped containers with configured `PortBindings`, as well as `host`-mode
containers). Wildcard binds (`""`, `0.0.0.0`, `::`) conflict with specific host
IPs on the same port and protocol (`udp` vs `tcp` on the same port number do
not conflict). Detected port conflicts block adoption (HTTP 409), drift review
(HTTP 409), `start`, and `restart`, while keeping `stop` and offline data
operations available. RCON TCP ports published on non-loopback interfaces or
exposed in `host` network mode trigger a privacy warning; keep RCON unpublished
or bound strictly to `127.0.0.1` / `::1`. RCON passwords and credentials are
never read into networking metadata or displayed.

Limitations: host-side processes outside Docker are not inspected for port
conflicts; external reachability and NAT/firewall forwarding are not tested;
host-network environment changes (`PORT`/`BIND`/`RCON_PORT`) are reflected live
in `networking` but are not stored in the credential-free registration drift
snapshot.

## Security hardening and hostname planning

See [security-and-hostnames](security-and-hostnames.md) for configuring
operator authentication (`AUTH_PASSWORD_HASH`, `AUTH_PASSWORD_FILE`,
`AUTH_REQUIRED`, `COOKIE_SECURE`), CSRF protection, HTTP security headers, the
credential-free `audit.jsonl` log (`GET /api/audit`), the full threat model,
and DNS SRV / Traefik UDP planning constraints.

## Guided save flows, downloads & local RCON awareness

- **Downloads**:
  - `GET /api/servers/{id}/saves/{name}/download` streams a validated live
    `.zip` save from `/factorio/saves/{name}` for an adopted,
    ownership-verified, undrifted server.
  - `GET /api/servers/{id}/backups/{backupId}/saves/{name}/download` streams a
    validated `.zip` save from `.manager/backups/{serverId}/{backupId}/saves/{name}`.
- **Stage existing save**:
  - `POST /api/servers/{id}/saves/{name}/stage` validates an existing live
    `.zip` (such as `_autosave2.zip`) through `stageUpload()` while stopped and
    returns `{ upload }` for Feature 8 `selection-preview` + `select`.
- **Opt-in local RCON (`RCON_ENABLED=1`, default enabled in `docker-compose.yml`)**:
  - `GET /api/servers/{id}/rcon/status` returns
    `{ available: true, onlineCount, players, uptimeText, checkedAt }` when
    running and reachable over loopback or an internal Docker bridge IP, or
    `{ available: false, reason }` cleanly when stopped/unavailable/disabled.
  - `POST /api/servers/{id}/rcon/save` runs `/server-save` (CSRF-protected,
    audited as `server.rcon_save`).
  - `POST /api/servers/{id}/rcon/announce` broadcasts a single-line message
    (`<= 200` chars, no control chars or leading `/`, prefixed `[Manager] `;
    CSRF-protected, audited as `server.rcon_announce`).
  - RCON passwords are read from `/factorio/config/rconpw` via pinned
    descriptors and are never sent to browsers, API responses, or logs.

## Mod library & per-server mod deployment

- **Shared Mod Library**:
  - `GET /api/mods`: lists validated mods stored in
    `<view>/.manager/mods-library/`, sorted by `name` ascending and `version`
    descending.
  - `POST /api/mods`: streams an `application/octet-stream` or
    `application/zip` mod `.zip` (up to 256 MiB), validates ZIP headers and
    `<modFolder>/info.json` (`<= 512 KiB` inflated, no extraction), rejects
    DLC name spoofing and path traversal, deduplicates identical SHA-256
    uploads (`200`), rejects differing bytes at the same `(name, version)`
    (`409`), and writes `<name>_<version>.zip` + `<name>_<version>.meta.json`
    (`0600`). Audited as `mods.upload`.
  - `DELETE /api/mods/:name/:version`: deletes the mod archive and metadata
    from `.manager/mods-library/` (already-deployed server copies in
    `/factorio/mods/` are untouched). Audited as `mods.delete`.
- **Per-Server Mods**:
  - `GET /api/servers/{id}/mods`: inspects live `/factorio/mods/` (`mod-list.json`,
    `.zip` `info.json` metadata, `mod-settings.dat` presence, compatibility with
    the server's `factorio.version` label, and dependency warnings).
  - `POST /api/servers/{id}/mods/preview`: validates `{ enable, disable, install, remove }`
    against live `/factorio/mods/` and `.manager/mods-library/` on a stopped,
    verified, undrifted server and returns `filesToAdd`, `filesToRemove`,
    `modListChanges`, compatibility/dependency warnings, `fingerprint`, and
    `token`. Audited as `server.mods_preview`.
  - `POST /api/servers/{id}/operations/apply-mods`: requires
    `{"token", "previewToken", "confirm": true, ...plan}` on a stopped server;
    creates a protected pre-change backup, stages replacement `mods/`
    preserving `mod-settings.dat`, swaps `mods/` via journaled renames, and
    retains full explicit `rollback-preview` / `rollback` support while keeping
    the server stopped. Audited as `server.operation.apply-mods`.

## Patch checking & automated upgrades

- `GET /api/servers/{id}/updates`: returns per-server update policy,
  `failedVersions`, `lastCheckedAt`, and `lastCheck` (including
  `modCompatibilityWarnings`).
- `PUT /api/servers/{id}/updates`: updates policy fields (`autoCheckEnabled`,
  `checkIntervalMinutes` 30–1440, `channel` `'stable' | 'latest' | 'pinned'`,
  `autoUpgradeEnabled`, `requireZeroPlayers`, `healthTimeoutSeconds` 60–300)
  persisted atomically in `update-policies.json` (`0600`). Audited as
  `server.update_policy`.
- `POST /api/servers/{id}/updates/check`: triggers an immediate check against
  `https://factorio.com/api/latest-releases` (10 s timeout, 64 KiB cap) and
  local Docker images, plus live mod compatibility checks. Audited as
  `server.update_check`.
- `POST /api/servers/{id}/updates/clear-failed`: removes a blocked version or
  image digest from `failedVersions`. Audited as `server.update_policy`.
- `POST /api/servers/{id}/upgrade/preview`: validates target image/version,
  surfaces mod compatibility warnings and disk space checks, and returns
  `fingerprint` + `token`. Audited as `server.upgrade_preview`.
- `POST /api/servers/{id}/operations/upgrade`: requires
  `{"token", "previewToken", "targetImage", "targetVersion", "confirm": true}`.
  Pulls/inspects the target image first, gracefully stops if running, creates a
  protected pre-upgrade backup, recreates the container preserving config/mounts/
  ports/networks/labels, migrates manager identity (`oldId -> newId`) across all
  stores and `.manager/` directories, starts the container, and verifies Docker
  health and startup logs. Failure triggers automatic downgrade to
  `previousImageId`, pre-upgrade backup restore, restart of the previous version,
  and recording the failed version in `failedVersions` with
  `requiresAcknowledgement: true`. Audited as `server.operation.upgrade`.

## Container integration tests

```sh
docker build -f docker/Dockerfile -t factorio-docker-manager:test .
sh test/docker-integration.sh factorio-docker-manager:test
```

The opt-in test `test/docker-lifecycle.test.js` runs the Docker control layer
against two new disposable containers (no Factorio image, mounts or data;
they are removed by ID afterwards), including a graceful exit and a
SIGTERM-ignoring container force-killed after a 1 s grace period:

```sh
DOCKER_LIFECYCLE_TEST_IMAGE=factorio-docker-manager:test node --test test/docker-lifecycle.test.js
```

`e2e/docker-e2e.sh MANAGER_IMAGE` is an opt-in end-to-end test of the manager
API against a real daemon, using a `mktemp -d` directory under the project (`.e2e-*`),
a temporary local image tag (only if it did not already exist) and new
containers; cleanup removes only the container IDs, tag and directory it
successfully created. It needs ownership to verify,
which fails closed if **any** other container on the daemon has an unsupported
mount (for example a Compose named volume). It then exits with status 3 after
confirming that controls are refused and the container is untouched. Run it on
a clean, dedicated rootful daemon with ext4/xfs/btrfs storage to exercise
start, restart, stop and force-kill through the API, for example inside a
disposable `docker run --privileged --network none -e DOCKER_TLS_CERTDIR= docker:dind` with
new ext4 bind mounts for `/var/lib/docker` and the work directory (copy `e2e/`
there, load the manager image with `docker save | docker exec -i ... docker
load`, and run the script with `docker exec -u 1000:<socket gid>`; ownership
verification requires a non-root manager). Never share the host socket with the
nested daemon. Privileged containers carry host-level risks; use only a trusted
image and isolated test resources.
The API exposes a server-side `operation.needsAcknowledgement` flag that the
dashboard uses to show the acknowledge button for every blocking result.

The script runs the Node tests, including simulated Docker API discovery, inside
the built image and checks the actual entrypoint, non-root user, HTTP responses,
custom port, shutdown and invalid
port handling. It creates only network-isolated manager containers, copies the
test files into one container, and removes only containers it created. It does
not require Docker host bind mounts or publish a port. Use a Docker daemon
whose user has permission to create and remove containers.

## CI

GitHub Actions and GitLab CI both build the Docker image and run the same
container integration script. Neither publishes an image or needs registry
credentials. GitHub runs on pushes, pull requests and manual runs.

The GitLab job uses a Docker executor runner with privileged Docker-in-Docker
support and its own daemon. Configure a trusted runner with `privileged = true`
in its Docker executor settings. The example uses an **unencrypted** Docker
service connection on port 2375, intended only for the isolated job network:
anyone able to reach it can control that job's daemon. Do not expose it or use
this configuration on an untrusted shared runner. Runner setup is an
administrator responsibility; adapt it to a TLS-enabled runner if needed.

Publishing, multi-platform builds and image signing are future choices. The
build downloads the Node base image; Node/npm are not needed on the host when
using Docker.
