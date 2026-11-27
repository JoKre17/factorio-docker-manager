# Progress and handoff

## Current state

- The independent manager has a dependency-free Node.js HTTP server, a
  dashboard at `/`, `GET /healthz` and `GET /api/servers`. The dashboard
  periodically discovers likely Factorio containers, including stopped ones,
  using an opt-in Docker socket. Explicit adoption stores a versioned,
  credential-free container snapshot in a durable JSON file; registrations
  survive manager restarts and missing containers remain visible. It reports
  configuration drift and known mount conflicts with all Docker containers.
  Drift currently excludes environment variables and other configuration not
  recorded in the registration snapshot.
  Explicit review updates the registration only; it does not modify containers
  or Factorio data. An optional dedicated-root trusted-host deployment can
  verify supported mappings without proving absolute exclusivity.
- Adopted containers with verified ownership and no drift/conflict can be
  started, gracefully stopped (60 s grace, force-kill reported as failure) and
  restarted from the dashboard or API. Requests are token-checked, reinspected,
  serialized per server and recorded in a small durable journal; stop and
  restart need confirmation. Timeouts and manager restarts during an operation
  yield `uncertain`/`interrupted` results that block that server until
  acknowledged. Restart-policy warnings are shown; nothing is restarted
  automatically and save selection is not touched. See
  [architecture](architecture.md#lifecycle-controls).
- In the optional dedicated-data deployment, explicitly adopted servers with
  verified, undrifted mappings have a bounded, read-only `.zip` metadata
  listing of `/factorio/saves` if Docker inspection reports a supported
  configuration. It is explicitly a limited folder listing, not an
  authoritative Factorio save inventory. It requires an exact entrypoint,
  no arguments and a strict environment profile. It uses pinned directory
  descriptors and Linux metadata-only `O_PATH` entry handles, rejects nested
  directories, symlinks, special files, undecodable names and mount changes,
  includes uppercase ZIP names, and reinspects filesystem metadata, relevant Docker
  configuration and ownership before responding. No save content is read or
  written. Current/next save is unknown rather than guessed. The result is not
  an atomic snapshot; external writers may still act after the final check. See
  [safe data access](roadmap.md#5-safe-data-access-and-save-inventory).
- Running and stopped discovered candidates have on-demand timestamped Docker
  log snapshots, bounded output and explicit retry/error handling. The dashboard
  distinguishes Docker state and health from unverified Factorio readiness.
  Logs are sensitive, unredacted, and visible to all dashboard users.
- `mergeSettings` is a pure, tested JSON template/override primitive. It does
  not read or write server configuration.
- A non-root container image, normal and development Compose files, and
  GitHub Actions and GitLab CI image-build/test workflows provide the initial
  packaging.
- Stopped, verified, undrifted servers can be backed up manually and restored
  through the staged restore/explicit rollback workflow (features 6 and 7; see
  below). Restore and rollback never start a server automatically.
- Staged uploads and deterministic fixed-name next-start selection are
  implemented for the scoped supported profile; latest-mode selection remains
  blocked. Isolated world creation (feature 9), configuration templates with
  per-server overrides, redacted previews, protected-backup apply, and explicit
  rollback (feature 10), backup retention (feature 11), multi-server networking
  (feature 12), and the core security hardening + hostname planning slice
  (feature 13) are implemented. The manager does not create Factorio servers;
  secret-field editing remains blocked pending protected secret storage.
  Discovery and adoption are separate operations. Operator authentication is
  opt-in (unauthenticated local loopback mode by default, with fail-closed
  `AUTH_REQUIRED=true` support).
- Single-instance assumption: the per-server locks, the global backup lock and
  the operation journal are in-process and assume exactly one active manager
  per state/data root. They are not cross-process locks; a second manager (or
  any other writer) is an external actor and running simultaneous managers is
  unsupported. The restart/interruption test keeps the old instance alive
  only to simulate a restart; it is not a supported production setup.

Registration state defaults to `/data/registrations.json` (override with
`STATE_FILE`) and is stored in the root Compose named volume. The JSON file
uses schema version 3 and atomic replacement with owner-only file permissions.
Unknown/corrupt state is reported rather than silently reset. For recovery,
stop the manager, make a copy of the state volume/file, and restore a known
good copy or deliberately repair the JSON while preserving unique container
IDs. Version 1 entries remain readable and require explicit review to record
their missing configured port bindings and restart retry count; the file
upgrades on the next write. Version 2 remains readable; verified named-volume
backing mappings require explicit review to record their fingerprint.
Do not delete a registration to
adopt a same-name replacement without verifying the container identity.

`POST /api/servers/{container-id}/adopt` re-discovers the candidate immediately
before recording it. The API reports adopted/missing status, drift and known
mount conflicts. Adoption itself never changes a container; controls and backups
are separate, token-checked operations (see above).

See [development](development.md) to run and test the skeleton. Unit tests use
in-memory fixtures, a temporary simulated Docker socket and an ephemeral
loopback listener. Manager container integration tests use disposable manager
containers, not Factorio containers or data.
CI execution itself requires configured GitHub or GitLab runners.
The Docker image, container integration script, normal Compose startup, and
discovery through the real Docker socket have been tested locally on a Linux
ARM64 Docker host. Discovery was tested with disposable non-Factorio containers;
no Factorio server or existing server data was modified.
Feature 1 validation: `npm test` (10 passing tests), both Compose configurations
validated with `docker compose config -q`, and the Docker image/container
integration test passed. No Factorio server or data was used.
Feature 2 partial validation: 14 Node tests, both Compose configuration checks,
Docker image/container integration, and actual Docker conflict/drift/review
checks passed using disposable non-Factorio containers and a new temporary
directory. No Factorio server or existing server data was modified.
Feature 3 validation: `npm test` (16 passing tests) with simulated Docker
fixtures and `git diff --check`. No real Docker containers or Factorio data
were used for this feature.
Feature 2 completion validation: 20 Node tests, all three Compose configuration
checks, an isolated manager image/container integration test, and a real
manager bind/self-inspection smoke check with a simulated server mapping.
No Factorio data or existing Factorio resources were used or changed.
Follow-up validation: 22 Node tests and the isolated manager Docker integration
test passed after adding filesystem-type and data-child permission checks. A
real ext4 manager bind with a simulated server mapping also changed from
verified to unverified when its new test directory lost write permission.

Feature 4 validation: `npm test` (simulated Docker fixtures covering
running/stopped, concurrency, external changes, stop timeout/force-kill and
manager restart during an operation, restart never starting after a
force-kill/changes, and post-Docker journal write failure) and the opt-in real-Docker test with two
new disposable containers (graceful stop, restart, 304 no-change and a
SIGTERM-ignoring container force-killed after 1 s). No Factorio image, data or
existing container was used. The manager-API end-to-end script
(`e2e/docker-e2e.sh`) cannot verify ownership on the development daemon because
an unrelated existing Compose container has a named volume (correctly fail
closed; it exits 3 after confirming controls are refused). It **passed** on a
separate disposable privileged Docker-in-Docker daemon (`docker:dind`, no host
socket or host networking, `/var/lib/docker` and the work directory bind-mounted
from a new ext4 directory, script run as a non-root user with the nested socket
group): manager API start, restart, graceful stop, a SIGTERM-ignoring container
force-killed (exit 137, failed, blocked until acknowledged) and refusal of stale
requests, all with real Docker and new containers only. The nested daemon,
directory and image were removed afterwards. Known limitations: see
[development](development.md#lifecycle-controls).
Feature 5 initial focused validation: five tests cover metadata-only reporting with
unchanged save bytes, symlink escapes, missing and over-limit directories,
verified named bind-backed volume inventory, external file changes and a
changed mount during a request. Existing ownership tests cover overlapping
paths and symlink aliases. The save API uses a simulated Docker daemon and
isolated test data; no Factorio image or existing Factorio data was used.
Full validation after feature 5: `npm test` passed (41 tests, one opt-in real
Docker lifecycle test skipped because its image was not configured),
`node --check` passed for all changed JavaScript modules, and `git diff
--check` passed. Tests used workspace-local temporary storage. No real Docker
or Factorio data was used for feature 5.
After the safety review, `npm test` passed with 43 tests and two skips: the
opt-in real-Docker lifecycle test lacked a configured image, and the isolated
device-node inventory test could not create a device node. A separate
metadata-only `/dev/null` descriptor test verified Linux `O_PATH` and that
reading through the descriptor fails; FIFO, symlink, unsupported/duplicate
save configuration and configuration-change tests also passed. Syntax checks
and `git diff --check` passed. No real Docker or Factorio data was used.
The first Docker image integration attempt after feature 5 failed because its
save fixtures tried to create directories under the non-root image's
unwritable `/app`. The fixtures now use `os.tmpdir()` like the other tests.
With `TMPDIR=/data`, the rebuilt image's `test/docker-integration.sh` passed:
43 tests passed and two were skipped (the opt-in real-Docker lifecycle test
and device-node creation), followed by the isolated manager HTTP/startup
checks. A local `npm test` also passed with 43 tests and the same
two skips, using a workspace-local `TMPDIR`. These integration tests used
disposable manager containers and simulated Docker fixtures, not a real
Factorio server or existing Factorio data; they do not validate save
inventory against a real Docker daemon or the feature 4 manager API workflow.

Feature 5 follow-up: the stricter listing rejects unsupported environment and
entrypoint configurations, nested directories, symlinks of any name, special
files and undecodable names, and includes uppercase ZIP names. An isolated
`factoriotools/factorio:2.1.24` ARM64 image in a disposable Docker-in-Docker
daemon generated and loaded a new `isolated.zip`, then loaded that same save
using latest mode; both reached `InGame` with networking disabled and new,
offline-only settings. Earlier attempts exposed the default authentication
requirement and an incomplete settings fixture; a readiness probe also missed
the lowercase log message before correction. Only newly created test data and
containers were used and removed. This validates those two observed modes, not
the manager's inventory against the real daemon, other image versions, or
runtime integrity. Image metadata and an entrypoint path cannot prove that a
container's writable layer or running process still uses the expected paths;
the listing must not be used as an authoritative inventory.
After the follow-up, `npm test` and the rebuilt manager image integration both
passed with 44 tests passing and two skips (real-Docker lifecycle test not
configured and device-node creation unavailable). `git diff --check` passed.

Feature 5 scoped-listing validation: a deterministic test deletes a save after
directory enumeration but before its metadata open and confirms the scan fails.
A real manager container adopted a newly created upstream
`factoriotools/factorio:2.1.24` ARM64 container on a separate disposable
Docker-in-Docker daemon. Actual container inspection showed
`Entrypoint=["/docker-entrypoint.sh"]` and `Cmd=null`; the configuration
inspector accepted the actual profile, ownership was verified, and the API
returned the generated `isolated.zip` metadata with current/next selection
unknown. Its size, mtime and ctime were unchanged across the request. Factorio
was stopped before inventory, no services were published, and the test used new
data and configuration only. This validates the supported scoped listing, not
other profiles, runtime integrity, atomic snapshots or save selection. The
daemon, containers and data were removed.
Final validation: `npm test` and the rebuilt manager image integration passed
with 45 tests passing and two skips (the opt-in real-Docker lifecycle test was
not configured; device-node creation was unavailable). `git diff --check`
passed.

## Feature 6: offline backups

Implemented in `src/backups.js` and the `backup` journal action in
`src/operations.js`. A backup is offered only for an adopted, ownership-verified,
undrifted server in the supported upstream configuration profile whose container
is `exited`. It runs under the same per-server journal/serialization as
lifecycle actions (one backup at a time globally), reinspects the container
before commit and never starts the server. Any non-successful backup requires
acknowledgement and blocks start/backup until acknowledged; an interrupted
`running` record is shown as interrupted after a manager restart.

Layout: `<data>/.manager/backups/<server>/<UTCstamp-random>/{manifest.json,saves,config,mods}`,
staged in `incomplete-<id>` and committed by rename + fsync; existing backups are
never overwritten and leftovers are only listed (`incomplete`), never deleted.
Sources are traversed with pinned descriptors; symlinks, special files, foreign
mounts and unpacked mod directories fail closed. Caps: 500 saves, 64 config files,
2000 mod entries, 8 MiB small files, 200 backups/server, `BACKUP_MAX_BYTES`
(16 GiB) and `BACKUP_RESERVE_BYTES` (256 MiB) free-space reserve. Integrity: sha256
while copying, read-back comparison, structural ZIP check (EOCD/central directory/local headers).
Config contents and environment are never returned by the API or logged.
Listing marks a backup `invalid` if the manifest is malformed or any copied save,
config or mod settings file is missing, truncated or not a regular file (pinned
size checks only; contents are not re-hashed).
Backups are refused if any `SERVER_SETTINGS_FILE`, `SERVER_ID_FILE`,
`SERVER_ADMINLIST_FILE`, `SERVER_BANLIST_FILE` or `SERVER_WHITELIST_FILE` is set
to anything but a canonical `/factorio/config/<name>`, so active settings outside
the copied directory are never silently omitted. ZIP64 archives are rejected as
unsupported. Mod archives are not copied but every mod file is sha256-hashed in
the manifest, which records `selfContained: false`; a future restore must fail
closed unless every listed mod file is available with an identical hash (the
feature 7 restore path enforces this). Before
commit the data root, server directory, saves/config/mods (including optional
absence) and the backup directory are reopened and compared with the pinned
handles, and Docker is rechecked again after the rescan immediately before the
rename. Only the backup that owns the global lock releases it.

Validation: `npm test` and the rebuilt Docker image integration each passed
62 tests, with two skips (opt-in real-Docker lifecycle test and unavailable
device-node creation), including disk-full/EIO,
size cap, concurrency with lifecycle, external change during copy, interruption
and restart, symlink/permission refusals. `e2e/docker-e2e.sh` passed on a
disposable `docker:dind` (new data dirs, new containers; all removed) covering start,
refused backup while running, stop, backup and listing with real Docker state.
The Docker-in-Docker run preceded the final listing and concurrency tests.

Known limitations: a valid archive structure does not prove Factorio can load
it; read-back may be served from page cache; backups are on the same disk (no
off-host copy); mod archives are not copied (hashes only, not self-contained);
no retention (feature 11) or listing re-hash; residual race window between
final rescan, recheck and rename; a non-zero exit code only warns; Docker
state is not game readiness; interrupted staging directories need manual
removal; a journal with a `backup` action is unreadable by older managers
(downgrade caveat).

## Feature 7: staged restore and rollback

Implemented in `src/backups.js`, `src/operations.js`, `src/docker.js`,
`src/server.js` and the dashboard. Restore is available only for an adopted,
verified, undrifted stopped server and a current preview. It validates the
selected backup, checks that every hash-only mod archive still matches, checks
space before staging and creates a separately verified protected pre-change
backup before changing live data. It copies and hashes saves/config/mod
settings into `.manager/restores/<server>/<operation>/stage`, validates the
staged files, and rechecks server/mount state before each directory rename.

The actual inspected upstream loading mode is reported rather than altered.
Restore requires an exact match between the backup source image ID and the
currently inspected Factorio image. Latest-save mode uses saved ZIP mtimes and
refuses ties; staged timestamp changes are fsynced and the actual staged ZIP
ordering is rechecked, failing if filesystem rounding could change the winner.
Fixed mode requires the configured `SAVE_NAME` to be present;
`GENERATE_NEW_SAVE=true` is refused. Unrecorded live mod-directory files are
rejected so extra archives cannot affect restored mod selection.
The manager never starts the server after restore/rollback. Original directory
identities and each durable phase are preserved for explicit rollback. Rollback
previews summarize the current live directories, bind confirmation to their
state, and preserve/verify those directories under the restore's `replaced`
recovery path before restoring originals. This permits rollback after normal
post-restore server writes without discarding them; changes after confirmation
or during rollback fail closed. Each rename is individually synchronized, but
replacing `saves`, `config` and `mods` is **not atomic as a group**. Recovery
records survive later start/stop operations and manager restarts. The UI offers
explicit rollback previews for retained restore records. Both heavy preview
routes share a one-request concurrency cap and return 503 when busy.

Focused tests cover restore/rollback, interrupted replacement, retained
rollback after start/stop and a manager restart, hash mismatch, stale preview,
latest-save ordering/ties, insufficient staging space, missing fixed saves,
generation-on-start refusal, image mismatch, extra mod archives, timestamp
rounding, preview concurrency, post-start changes, stale rollback previews and
changes during rollback. Regression tests also verify that an external start
during final restore verification leaves recovery blocked as uncertain, and
that repeated rollback-preview failures at an intermediate recovery path do
not leak directory descriptors.

Validation after the final review fixes: `npm test` passed with 78 tests and two
skips (the opt-in real-Docker lifecycle test was not configured; device-node
creation was unavailable). `sh e2e/factorio-restore.sh` built and tested the
manager image inside disposable Docker-in-Docker; the image suite passed with
the same 78 tests and two skips. The isolated Factorio 2.1.24 integration
preserved and loaded the newer ZIP with a one-millisecond timestamp difference,
then started/stopped the restored world, previewed rollback, preserved and
verified post-start save/config data, restored the pre-restore world and
confirmed that world loaded on startup. All test containers, data and the DIND
daemon were removed; no existing Factorio resources were used. Syntax checks
and `git diff --check` passed.

Known limitations: same-disk recovery is not off-host backup; a valid
structural ZIP check does not prove general loadability; upstream loading
semantics are verified against the inspected supported profile, not arbitrary
custom images or entrypoints; mod archives remain hash-only; external actors
can race checks; multi-directory replacement is non-atomic; restore directories
and protected backups are intentionally not auto-deleted. Retention and
off-host copies remain future features.

## Feature 8: save upload and deterministic selection

**Partially implemented.** Uploads are bounded and path/ZIP-structure validated
without extraction. Confirmed activation works for a verified stopped server
in supported fixed-name mode, using a protected backup and the existing staged
restore/rollback journal. The selected path and integrity state persist and are
rechecked on manager starts and restarts. Changed current bytes require explicit
review, not an overwrite; the manager cannot distinguish legitimate Factorio
writes from external changes. The running world is unknown, and fixed-name mode
does not automatically resume a newer autosave. Latest-mode activation and
world creation are not implemented. See
[architecture](architecture.md#uploaded-saves-and-fixed-name-selection).

Research against a fresh `factoriotools/factorio:2.1.24` image on an isolated
Docker-in-Docker daemon confirms that its entrypoint passes
`--start-server-load-latest` in latest mode and `--start-server` with the
configured filename in fixed mode. If no ZIP is found it enables world
generation, even when `GENERATE_NEW_SAVE` was false. A real fixed-mode test
loaded `world.zip` although `other.zip` was newer; after replacing the bytes
at `world.zip`, a second start again loaded that path without a Docker
environment change. The existing latest-mode integration also passed. These
observations do not establish which world is running or guarantee the behavior
of other images, modified entrypoints, or concurrent external writers.

Final validation: `npm test` passed with 87 passing tests and two skips (the
opt-in real-Docker lifecycle test was not configured; device-node creation was
unavailable), covering bounded upload staging and ZIP/path validation,
`Connection: close` on early-rejected uploads, fixed-name activation with
protected backup and rollback, durable start-intent journaling, digest-change
review, restore invalidation, and retried rollback restoring the pre-operation
selection. `sh e2e/factorio-restore.sh` built and tested the manager image
inside a disposable Docker-in-Docker daemon (87 passing tests, two skips),
re-verified the isolated `factoriotools/factorio:2.1.24` latest-save restore
and rollback flow, and verified the fixed-name uploaded selection flow (upload
staging, confirmed activation, repeated loading of `world.zip` despite a newer
`other.zip`, post-start review, and explicit rollback preserving post-start
bytes). All test containers, temporary directories and the DIND daemon were
removed; no existing Factorio resources were used. Syntax checks and
`git diff --check` passed.

Remaining open items for feature 8: latest-mode activation (a safe design must
preserve additional saves and autosaves without relying on timestamps, or use a
separately provisioned and verified wrapper) and direct selection of an
existing server-side save.

## Feature 9: isolated world creation

**Implemented** in `src/worldgen.js`, `src/docker.js`, `src/operations.js`,
`src/safety.js`, `src/server.js` and `public/index.html`. Available for an
explicitly adopted, ownership-verified, undrifted stopped (`exited`) server in
the supported upstream profile, serialized with backups, restores, rollbacks
and selections.

`POST /api/servers/{id}/operations/generate` validates the save filename,
optional `preset`, optional `seed` (`0`–`4294967295`), and optional
`mapGenSettings` / `mapSettings` JSON objects (<= 256 KiB each; Factorio
requires a complete `map-settings.json` when `mapSettings` is supplied). It
prepares a private staging tree under
`.manager/worldgen/<server-id>/<operation-id>/factorio/`, copies only verified
regular files from live `mods/` (pinned descriptors, mount-ID and symlink
checks, bounded total size; never live saves or config secrets), and runs a
disposable Docker container pinned to the target server's exact `imageId` as
the non-root manager `UID:GID` with `NetworkMode: "none"`, `Privileged: false`,
`CapDrop: ["ALL"]`, `SecurityOpt: ["no-new-privileges:true"]`,
`ReadonlyRootfs: true`, a 64 MiB `/tmp` tmpfs, and bounded memory/CPU/PIDs/timeout.
Disposable containers are labeled `factorio-docker-manager.role=worldgen` so
discovery ignores them, and are force-removed by tracked ID along with the
staging directory on both success and failure.

On exit code 0, the generated archive is read from a pinned descriptor and
staged through `stageUpload()` (full structural ZIP validation and SHA-256
read-back) into `.manager/uploads/<server-id>/<uuid>/`. Live server data is
never modified during generation; activation remains a separate confirmed
feature 8 operation (`selection-preview` + `select`) with protected backup and
explicit rollback.

Validation: `node --check` passed on all modified/added JS/MJS modules;
`git diff --check` passed; `npm test` passed with 92 passing tests, 0 failures,
and 2 skips (opt-in real-Docker lifecycle test not configured; device-node
creation unavailable), covering input validation, isolated staging and container
flags, discovery exclusion, non-zero exit/corrupt ZIP/create failure/timeout
cleanup, disk-space and mod-symlink refusals, manager restart interruption, and
end-to-end feature 8 activation and rollback. `sh e2e/factorio-worldgen.sh`
passed on a disposable `docker:dind` daemon with `factoriotools/factorio:2.1.24`,
verifying real Factorio failure isolation (invalid preset), real world
generation (`preset`, `seed`, `mapGenSettings`, `mapSettings`), untouched live
data, feature 8 confirmed activation with protected backup, live server startup
loading the generated world, and zero leftover containers or temp directories.

Known limitations: requires Docker socket permission to create/run/remove
disposable containers and sufficient disk space on the dedicated data volume;
assumes the upstream `/opt/factorio/bin/x64/factorio` (or `/bin/box64`) and
`/opt/factorio/data` layout; structural ZIP validation does not prove general
loadability across changed mods or versions; an interrupted
manager restart during generation requires manual inspection of any leftover
`worldgen` container or `.manager/worldgen` directory before acknowledging.
(Note: Factorio 2.0+ image-bundled Space Age DLC mods are now exempt from
requiring `.zip` archives in `/factorio/mods/` during restore; see below.)

## Feature 10: configuration templates and overrides

**Implemented** in `src/config-templates.js`, `src/backups.js`,
`src/operations.js`, `src/docker.js`, `src/server.js`, and `public/index.html`.
Supports importing complete, version-compatible templates for
`server-settings.json`, `map-gen-settings.json`, and `map-settings.json`,
merging per-server JSON overrides via `mergeSettings` (preserving `""`,
`false`, `0`, `null`, arrays, and nested objects while rejecting invalid input
and prototype-pollution keys), previewing redacted diffs, and applying
explicitly while stopped with a verified protected pre-change backup and
explicit rollback.

Version compatibility requires an exact match between `template.factorioVersion`
and the target server's inspected `factorio.version` label (plus `imageId` when
pinned), and fails closed on missing/unknown or mismatched versions or
non-default `SERVER_SETTINGS_FILE`. Secret-field editing is blocked in plain
templates (non-empty values rejected on import) and in overrides (all secret
keys rejected); existing live secrets, `server-id.json`, player lists
(`server-adminlist.json`, `server-banlist.json`, `server-whitelist.json`), and
`rconpw` are preserved verbatim and never exposed in previews, API responses,
or journals. Staged replacement reuses `.manager/restores/` with
`recovery.directories: ['config']` so both completed and interrupted
`apply-config` operations recover cleanly through the existing
`rollback-preview` and `rollback` endpoints while keeping the server stopped.

Validation: `node --check` passed on all new/modified JS modules; `git diff
--check` passed; `npm test` passed with 99 passing tests, 0 failures, and 2
skips (opt-in real-Docker lifecycle test not configured; device-node creation
unavailable), including 7 new tests in `test/config-templates.test.js` covering
completeness validation, explicit JSON values (`""`, `false`, `0`, `null`,
arrays, nested objects), unsafe keys, version/image/env enforcement, secret
rejection/redaction/preservation, preservation of `server-id.json`/player
lists/`rconpw`, concurrent live changes invalidating preview, explicit
rollback, interrupted mid-rename recovery, and `map-gen-settings.json`
creation.

Known limitations: completeness checks are structural rather than full Factorio
runtime schema validation; exact `factorio.version` label matching is required;
secret-field editing requires future protected secret storage; `map-gen-settings.json`
and `map-settings.json` changes do not retroactively modify existing saves;
external filesystem writers can still race final checks.

## Feature 11: backup retention

**Implemented** in `src/retention.js`, `src/backups.js`, `src/operations.js`,
`src/server.js`, and `public/index.html`. Supports per-server durable
time-based retention policies (`keepAllMinutes`, `hourly`, `daily`, `weekly`,
`monthly`, `lowDiskBytes`) stored atomically in `retention-policies.json` beside
`STATE_FILE` (mode `0600`), manual backup protection toggles without mutating
committed manifests, optional `protected: true` at manual backup creation,
deletion previews with keep reasons, reclaimable bytes, and `statfs` low-disk
warnings, and explicitly confirmed `prune-backups` execution serialized under
the per-server and global data-mutation locks.

Protection is fail-closed: manifest-protected backups (pre-change backups and
created-protected manual backups), manually protected backup IDs, backups
referenced by active or retained recovery records in `operations.json`, the
last usable recovery point (newest complete backup even when all buckets are
zero or expired), future-dated backups, and incomplete/invalid/unrecognized
entries are never deleted. Stale previews fail closed with HTTP 409 on
concurrent inventory, policy, protection, or bucket-boundary changes. Partial
or failed deletions are reported explicitly as `failed` (requiring
acknowledgement) with exact deleted and failed backup IDs rather than reporting
success.

Validation: `node --check` passed on all new/modified JS modules; `git diff
--check` passed; `npm test` passed with 105 passing tests, 0 failures, and 2
skips (opt-in real-Docker lifecycle test not configured; device-node creation
unavailable), including 6 new tests in `test/retention.test.js` using an
injectable controlled clock (`nowFn`) covering policy validation, exact 1 ms
bucket boundaries, sparse backups, last-usable-recovery-point and protected
backup preservation, recovery-reference protection, stale preview rejection,
simulated `EACCES` deletion failure reporting, and low-disk-space warnings.
Also fixed deterministic ZIP `utimes` in `test/lifecycle.test.js` `seedWorld`
to prevent timestamp-tie flakes on fast CI filesystems.

Known limitations: offline snapshots only (online capture requires a separately
verified consistency mechanism); retention pruning is explicit/confirmed rather
than background-scheduled; incomplete/invalid/unrecognized entries require
manual inspection and removal; backups remain on the same disk (no off-host
replication).

## Feature 12: multiple servers and networking

**Implemented** in `src/networking.js`, `src/docker.js`, `src/safety.js`,
`src/operations.js`, `src/server.js`, and `public/index.html`. Multi-server
workflows remain isolated across independently adopted servers (registrations,
dedicated data subdirectories, saves, backups, uploads, world generation,
configuration overrides, retention policies, and per-server lifecycle
locks/journals, while data mutations share the global in-process lock).

`src/networking.js` extracts safe, credential-free networking metadata per
server and reports **configured**, **published (live)**, and **known
advertised** endpoints separately in `GET /api/servers` and the dashboard.
Configured endpoints are derived from `HostConfig.NetworkMode`,
`HostConfig.PortBindings`, and non-secret Factorio settings (`PORT`, `BIND`,
`RCON_PORT`, and `--port`/`--bind`/`--rcon-port`/`--rcon-bind`; `BIND` port
overrides `PORT`). Published endpoints reflect live `NetworkSettings.Ports`
when running (empty when stopped; explicitly labeled `host-network` in `host`
mode). Advertised endpoints default to `unknown` unless declared via the
non-secret label `factorio-docker-manager.advertised-endpoint`, and always
report `reachability: "unverified"`.

Cross-container UDP/TCP host port conflict detection inspects all Docker
containers (Factorio and non-Factorio, running and stopped, bridge and
host-network modes, wildcard `""`/`0.0.0.0`/`::` vs specific host IP matching,
UDP/TCP protocol separation, and ephemeral port handling). Port conflicts fail
closed on adoption (HTTP 409), drift review (HTTP 409), `start`, and `restart`,
while keeping `stop` and offline data operations available. Non-loopback or
host-network RCON exposure (`27015/tcp` or configured `RCON_PORT`) is flagged
with explicit privacy warnings without reading or exposing RCON secrets.

Validation: `node --check` passed on all new/modified JS modules;
`git diff --check` passed; `npm test` passed with 111 passing tests, 0
failures, and 2 skips (opt-in real-Docker lifecycle test not configured;
device-node creation unavailable), including 6 new tests in
`test/networking.test.js` covering IP/wildcard/loopback rules, bridge/host/
non-Factorio UDP/TCP conflicts, separate endpoint reporting and unverified
reachability, RCON privacy warnings with zero secret leakage, independent
two-server workflows and locks, and fail-closed conflict enforcement.

Known limitations: host processes outside Docker are not inspected for port
conflicts; external reachability and NAT/firewall forwarding are not tested;
host-network environment changes are shown live in `networking` rather than
stored in the credential-free registration drift snapshot.

## Feature 13: hostnames and security hardening

**Core slice implemented** in `src/security.js`, `src/server.js`,
`src/networking.js`, `public/index.html`, and `docs/security-and-hostnames.md`.

- **Opt-in operator authentication & fail-closed configuration**: supports
  `AUTH_PASSWORD_HASH` (`scrypt$<saltHex>$<keyHex>`) or owner-only
  (`0600`/`0400`) regular-file `AUTH_PASSWORD_FILE`, verified with `scryptSync`
  and `timingSafeEqual`. Fails closed at startup if `AUTH_REQUIRED=true` without
  valid credentials, if both hash and file are set, if file permissions are
  loose/symlinked, or if the hash is malformed. Default loopback dev/test mode
  keeps `auth.enabled: false` and displays a clear unauthenticated-mode banner
  in the dashboard.
- **Sessions, rate limiting & CSRF**: bounded in-memory session table (max 100
  sessions, 30 min idle / 12 h absolute TTL, injectable `nowFn`), `fdm_session`
  cookie (`HttpOnly; SameSite=Strict; Path=/`, plus `Secure` when
  `COOKIE_SECURE=true` or TLS), bounded per-IP and global failed-login rate
  limiting (`429` + `Retry-After`), `GET /api/auth/status`, `POST /api/auth/login`,
  and `POST /api/auth/logout`. When auth is enabled, `GET /healthz`, `GET /`,
  `GET /api/auth/status`, and `POST /api/auth/login` remain public while all
  other `/api/*` routes require a valid session (`401`). All mutating `/api/*`
  requests enforce same-origin `Origin`/`Sec-Fetch-Site` checks and (when auth
  is enabled) per-session `X-CSRF-Token` verification (`403`).
- **HTTP security headers**: all responses set `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`,
  and `Content-Security-Policy` (HTML-compatible for `/`, `default-src 'none'`
  for API/other); all `/api/*` responses set `Cache-Control: no-store`.
- **Credential-free durable audit log**: append-only `audit.jsonl` beside
  `STATE_FILE` (mode `0600`, 2 MiB single-generation rotation) recording auth
  events and mutating management requests with truncated session fingerprints
  (never raw passwords, hashes, cookies, or CSRF tokens), exposed via bounded
  `GET /api/audit` and a dashboard audit panel.
- **Hostname planning & threat model**: `buildHostnameAdvisory()` in
  `src/networking.js` and the dashboard display read-only DNS SRV
  (`_factorio._udp.<hostname>`) planning examples and Traefik UDP constraints;
  `docs/security-and-hostnames.md` documents the complete threat model and
  operational limits.

Validation: `node --check` passed on all new/modified JS modules;
`git diff --check` passed; `npm test` passed with 115 passing tests, 0 failures,
and 2 skips (opt-in real-Docker lifecycle test not configured; device-node
creation unavailable), including 4 new tests in `test/security.test.js` covering
scrypt hashing/fail-closed config, authenticated sessions/cookies/CSRF/security
headers/logout/audit log redaction and mode `0600`, login rate limiting (`429`),
and DNS SRV/Traefik advisories. All existing tests passed unchanged with auth
disabled.

Known limitations: single-operator password model (no multi-user RBAC);
in-memory sessions and in-process rate limiter reset on manager restart; HTML
CSP permits `'unsafe-inline'` for the single-file dashboard; same-disk
`audit.jsonl` is not tamper-evident against host-root compromise; TLS
termination, restricted Docker socket proxies, image scanning/signing, and
off-host backup replication remain external operational responsibilities (see
[security-and-hostnames](security-and-hostnames.md)).

## Server creation, Traefik UDP templates & unified Compose setup

**Implemented** in `config/traefik-labels.template.json`, `src/server-creation.js`,
`src/docker.js`, `src/security.js`, `src/server.js`, `public/index.html`,
`docker-compose.yml`, `.env.example`, `templates/factorio-server.compose.yml`,
`scripts/create-factorio-server.sh`, and `README.md`.

- **Mountable Traefik UDP template & persistent defaults**: `config/traefik-labels.template.json`
  (mounted at `/config/traefik-labels.template.json` via `TRAEFIK_TEMPLATE_FILE`)
  defines Traefik **UDP** router/service labels (`traefik.enable`,
  `traefik.udp.routers.<router>.entrypoints`, `traefik.udp.routers.<router>.service`,
  `traefik.udp.services.<service>.loadbalancer.server.port`) plus optional
  `factorio-docker-manager.advertised-endpoint` metadata. User-entered defaults
  persist atomically in `server-templates.json` beside `STATE_FILE` (mode `0600`)
  via `GET/PUT /api/server-templates`.
- **Server creation & preview**: `POST /api/servers/create-preview` validates
  inputs, checks directory/container-name/mount/port conflicts, and renders
  resolved labels and a ready-to-use `docker-compose.yml` snippet without
  mutating disk or Docker. `POST /api/servers/create` requires dedicated-data
  mode and a verified host data root, fails closed on any conflict, creates
  mode-`0700` server subdirectories, creates the Factorio container **stopped**
  (`RestartPolicy: no`, non-root `UID:GID`, loopback-only RCON, optional Traefik
  UDP labels/network), cleans up directories on Docker failure, optionally
  auto-adopts, and records a credential-free `server.create` audit entry.
- **Unified Compose & Getting Started**: Root `docker-compose.yml` + `.env.example`
  serve as the single common entrypoint; redundant `docker/docker-compose.ownership.yml`
  and `docker/docker-compose.socket.yml` were removed, `docker/docker-compose.yml`
  remains the dev hot-reload override, and `README.md` was restructured around
  purpose, feature overview, and step-by-step Getting Started.

## Space Age DLC restore fix & Backups panel polish

- **Bundled Factorio 2.0+ DLC mod exemption (`src/backups.js`)**: Exempted
  image-bundled DLC mods (`base`, `elevated-rails`, `quality`, `space-age`)
  from requiring `.zip` archive hashes in `/factorio/mods/` during restore
  preview and restore, since restore already enforces an exact `imageId` match
  against the source Factorio image. Enabled custom mods without archived `.zip`
  hashes remain blocked. Covered by a regression test in
  `test/lifecycle.test.js`.
- **Backups & Retention UI polish (`public/index.html`)**: Replaced the plain
  list with a sorted structured table showing local timestamps, human-readable
  byte sizes (`formatBytes`), custom mod archive counts (`.zip` only),
  plain-English lock labels (`Keep forever` / `Restore...`), stale-request
  guards, and clearer retention policy descriptions.

## Phase 1 (Feature 14): Modern SPA UI redesign

**Implemented** in `web/` (`web/package.json`, `web/vite.config.js`, `web/tailwind.config.js`, `web/src/`), `docker/Dockerfile`, `src/server.js`, `src/security.js`, and `public/index.html`:

- **React + Vite + Tailwind CSS SPA (`web/`)**: Replaced the monolithic inline-script dashboard with a modular dark-industrial SPA featuring a collapsible sidebar (`Servers`, `Create Server`, `Config Templates`, `Audit Log`), operator sign-in screen, unauthenticated-mode banner, non-blocking toast notifications, accessible `ConfirmModal` dialogs (zero `alert`/`confirm`/`prompt`), and per-server tabbed detail views (`Overview & Logs`, `Saves & Worlds`, `Configuration`, `Backups & Retention`, plus `Mods` and `Updates` placeholders for Phases 3–4).
- **Zero runtime backend dependencies & multi-stage Docker build**: Root `package.json` remains 100% dependency-free; `docker/Dockerfile` uses a `web-builder` stage (`node:24-alpine`) to compile `web/dist` into the runtime image's `/app/public` with zero `node_modules` in the final runtime container.
- **Static asset serving & tightened CSP (`src/server.js`, `src/security.js`)**: `src/server.js` serves `web/dist/` (falling back to `public/`) on `GET /` and `/assets/*` with strict path-traversal and symlink-escape rejection, allowlisted MIME types, immutable asset caching, and `404` on unknown routes. HTML CSP tightened to `script-src 'self'` (eliminating `'unsafe-inline'` scripts).

## Phase 2 (Feature 15): Guided save flows, downloads & local RCON awareness

**Implemented** in `src/rcon.js`, `src/backups.js`, `src/uploads.js`, `src/docker.js`, `src/security.js`, `src/server.js`, `docker-compose.yml`, `.env.example`, and `web/src/`:

- **Safe save & backup downloads**: Added `GET /api/servers/{id}/saves/{name}/download` and `GET /api/servers/{id}/backups/{backupId}/saves/{name}/download` streaming validated `.zip` archives through pinned directory descriptors (`O_PATH | O_NOFOLLOW`, mount-ID checks, regular-file checks) with `Content-Type: application/zip`, `Content-Disposition: attachment`, and `Cache-Control: no-store`.
- **Stage existing live save & guided SPA workflows**: Added `POST /api/servers/{id}/saves/{name}/stage` (supporting `_autosave*.zip` via updated `validUploadName`) handing off to Feature 8 preview/activation with protected safety backup and explicit rollback. Updated `SavesWorldsTab.jsx`, `BackupsRetentionTab.jsx`, and added `GuidedSaveModal.jsx` for 1-click **Download**, **Load this save**, **Upload & Load**, and **Create & Load** wizards.
- **Opt-in local RCON awareness**: Added dependency-free `src/rcon.js` (`node:net` Source RCON client, 5 s timeout, bounded packets, strict private/loopback-only target enforcement, `rconpw` read via pinned descriptors and never leaked). Added `GET /api/servers/{id}/rcon/status`, `POST /api/servers/{id}/rcon/save`, and `POST /api/servers/{id}/rcon/announce` (`<= 200` chars, single-line, `[Manager]` prefix, CSRF + audit logged), plus live Online Players pills, **Save Now (Live)**, **Announce to Players**, and online-player warnings inside Stop/Restart modals.

## Phase 3 (Feature 16): Mod library & per-server mod deployment

**Implemented** in `src/mods.js`, `src/uploads.js`, `src/backups.js`, `src/operations.js`, `src/security.js`, `src/server.js`, and `web/src/`:

- **Shared Mod Library (`.manager/mods-library/`)**: `ModLibraryStore` validates uploaded `.zip` archives using `inspectZipStructure()` (256 MiB archive cap, bounded entry count, no path traversal, no symlinks/special files) and reads `<modFolder>/info.json` via `node:zlib` `inflateRawSync` capped at 512 KiB output without extracting to disk. Validates Factorio `name` (rejecting bundled DLC spoofing), `X.Y.Z` `version`, `title`, `author`, `factorio_version`, and `dependencies`, storing `<name>_<version>.zip` + `<name>_<version>.meta.json` atomically (`0600`/`0700`) with SHA-256 deduplication (`200`) and conflict rejection (`409`). Exposed via `GET /api/mods`, `POST /api/mods` (`mods.upload`), and `DELETE /api/mods/:name/:version` (`mods.delete`).
- **Per-Server Mod Inspection & Compatibility**: `GET /api/servers/{id}/mods` reads `/factorio/mods/` via pinned descriptors (`O_NOFOLLOW`, mount-ID check, regular files only), reports bundled DLC toggles (`base`, `elevated-rails`, `quality`, `space-age`), custom `.zip` archives with `info.json` metadata and SHA-256, library availability, `factorio_version` compatibility checks (including 2.0-on-2.1 warnings and major mismatches), and dependency checks.
- **Per-Server Deployment & Rollback (`apply-mods`)**: `POST /api/servers/{id}/mods/preview` and `POST /api/servers/{id}/operations/apply-mods` (requires stopped, verified, undrifted server + `confirm: true` + fresh fingerprint/token) create a verified protected pre-change backup, stage a replacement `mods/` directory preserving `mod-settings.dat` and verifying SHA-256 hashes, swap `mods/` via journaled renames (`recovery.directories: ['mods']`), and keep the server stopped with full explicit rollback support.
- **SPA UI**: Added `ModLibraryView.jsx` (sidebar **Mod Library**) and upgraded `ModsTab.jsx` with DLC/custom toggles, library deployment picker, compatibility/dependency warnings, and preview diff modal.

## Phase 4 (Feature 17): Patch checking & automated upgrades with health check and auto-rollback

**Implemented** in `src/updates.js`, `src/docker.js`, `src/registrations.js`, `src/backups.js`, `src/operations.js`, `src/retention.js`, `src/config-templates.js`, `src/security.js`, `src/server.js`, `test/updates.test.js`, and `web/src/`:

- **Durable Update Policy & Release Checking (`src/updates.js`)**: `UpdatePolicyStore` persists per-server settings (`autoCheckEnabled`, `checkIntervalMinutes` 30–1440, `channel` `'stable' | 'latest' | 'pinned'`, `autoUpgradeEnabled` opt-in, `requireZeroPlayers`, `healthTimeoutSeconds` 60–300), `lastCheckedAt`, `lastCheck`, and `failedVersions` atomically in `update-policies.json` beside `STATE_FILE` (mode `0600`, fsynced, serialized write queue). `checkLatestReleases()` queries `https://factorio.com/api/latest-releases` with a 10 s timeout and 64 KiB cap (graceful offline fallback + local `inspectImage` comparison) and checks live custom mods against target `factorioVersion` to surface `modCompatibilityWarnings` before upgrading.
- **Image Inspection, Container Recreation & Identity Migration (`src/docker.js`, `src/registrations.js`, `src/backups.js`, `src/retention.js`, `src/config-templates.js`)**: Added `inspectImage()`, `inspectContainerFull()`, `recreateManagedContainer()` (preserving `Env`, `Entrypoint`, `Cmd`, `User`, `ExposedPorts`, non-stale `Labels`, `HostConfig` mounts/ports/network/restart policy/limits, and custom Docker networks without `v=1`), and `replaceRegistration()` + `migrateServerDataDirectories()` + `migrateServerId()` so Docker's new 64-hex container ID seamlessly inherits all registrations, `.manager/{backups,uploads,restores,worldgen}` directories, manifests, operations, retention policies, config overrides, and update policies.
- **Managed Upgrade Pipeline, Health/Log Verification & Auto-Rollback (`src/operations.js`, `src/server.js`)**: `POST /api/servers/:id/upgrade/preview` and `POST /api/servers/:id/operations/upgrade` pull and inspect the target image before touching the running container, gracefully stop if running, take a verified protected pre-upgrade backup, durably journal `previousImageId` and `previousContainerSpec`, recreate and start the container, and poll Docker inspect + bounded logs for fatal errors (`Error Util.cpp`, `Failed to load mods`, etc.). Failures automatically stop the bad container, recreate onto `previousImageId`, restore the protected pre-upgrade backup, restart the previous version, record the failed version/digest in `failedVersions`, and require acknowledgement. Added an `unref()`'d periodic scheduler in `createApp` (cleaned up on `server.close()`) gated on `autoUpgradeEnabled`, `failedVersions`, mod compatibility, and RCON `onlineCount === 0`.
- **SPA UI (`web/src/`)**: Added `"Update available: X -> Y"` amber badges on `ServersOverview.jsx` and `ServerDetailView.jsx`, built `UpdatesTab.jsx` (current vs latest check, mod warnings, 1-click upgrade preview & confirmation modal, automation settings, and blocked version clearing), and added seamless redirect in `App.jsx` when `serverId` changes across container recreation.

Validation: `npm run build:web` passed; `node --check` passed on all JS modules and tests; `git diff --check` passed; `npm test` passed with 141 passing tests, 0 failures, and 2 skips (opt-in real-Docker lifecycle test not configured; device-node creation unavailable), including 5 new tests in `test/updates.test.js` covering policy persistence/offline resilience, mod compatibility pre-checks, end-to-end upgrade + identity/store migration, failed upgrade auto-downgrade + backup restore, and RCON-gated unattended auto-upgrades; `docker build` and `sh test/docker-integration.sh` passed (141 passing, 0 failures, 2 skips inside the container plus HTTP/CSP/startup checks).

## Next milestone

All planned core features (1–13) and lifecycle phases (14–17) in `docs/roadmap.md` are implemented. Ongoing operational work and future enhancements are tracked in [roadmap](roadmap.md) and [security-and-hostnames](security-and-hostnames.md).

For integration tests, create **new isolated containers and new dedicated
temporary directories for every save and configuration file**. Never reuse
existing server paths or containers; clean up only explicitly identified
test resources. The opt-in Factorio restore integration test follows these
rules; no existing server or its data is used.

The detailed intended behavior, open choices and later ideas are in
[features](features.md), [decisions](decisions.md) and
[architecture](architecture.md).
