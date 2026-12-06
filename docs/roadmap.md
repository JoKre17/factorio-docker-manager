# Feature roadmap and session handoffs

This is a proposed implementation order, not a record of completed features.
See [progress](progress.md) for the current state and [decisions](decisions.md)
for constraints. Each numbered item is intended as a separate session; split
one further if its design or implementation proves too large.

## Starting a new session

Use a prompt such as:

> Implement roadmap feature 1 from `docs/roadmap.md`. Read the project
> documentation and current code first; preserve existing decisions, update
> progress and tests, and report any unresolved choices.

Replace the number and make sure its prerequisites have been completed. Each
session should inspect the current repository and worktree rather than assuming
the previous session's changes were committed. At completion, update
[progress](progress.md) with what actually works, validation performed, known
limitations and the next step. Update the roadmap if the plan changes.

## Shared constraints

- Keep the manager separate from the unmodified upstream Factorio project.
  Prefer the Node standard library, browser APIs and Docker over additional
  packages and services.
- The private UI has no authentication; all users who can reach it are trusted.
  Keep access private and do not defer checks necessary to avoid accidental
  data loss or unsafe operations. Docker socket access is effectively host-level
  privilege even with a read-only mount.
- Discovery is not adoption. Never automatically restart a failed server or
  silently revert changes made outside the manager.
- For Factorio integration tests, create new isolated containers and new
  dedicated temporary directories for **all** saves and configuration. Do not
  use existing servers or data. Clean up only explicitly identified test
  resources. Unit tests should use simulated Docker/filesystem fixtures where
  practical, and Docker integration tests must also work in CI.
- Do not assume container paths map directly to host paths, or that a successful
  archive integrity check proves Factorio can load the save. Stop and surface
  uncertainty rather than guessing.

## 1. Server registration and persistent state

**Prerequisites:** current read-only discovery.

Define the smallest durable state format and safe persistence location, then
implement explicit adoption of a discovered container. Record verified
identity, image and relevant configuration/mounts, but never credentials.
Display discovered versus adopted status. Registration alone must not modify
the container or Factorio data.

**Done when:** registrations survive manager restart; duplicate or ambiguous
identities and uncertain mount ownership are rejected or clearly blocked;
stopped containers can be adopted; failure to persist is visible. Tests cover
restart, duplicates, missing/replaced containers and persistence failures.
Document migration and recovery expectations for the chosen state format.

## 2. Drift detection and ownership checks

**Prerequisites:** 1.

**Implemented:** drift reporting, explicit review, known conflict detection and
scoped mapping verification for the documented dedicated-directory trusted-host
model. This is not absolute exclusivity; management remains unimplemented. No
attestation or label-based override exists for uncertain ownership.
Reinspect adopted containers, detect replacement or changes to image, mounts,
ports, network and restart policy, and show actionable drift warnings. Define
safe matching and explicit review of legitimate changes. Reject conflicting
resolved data paths, including parent/child paths, symlink aliases and named
volume conflicts; fail closed where ownership cannot be established. External
changes cannot be prevented by manager-local locks.

**Done when:** drift and conflicts are visible, uncertain cases cannot be
silently accepted for management, and nothing is automatically reverted or
recreated. Tests cover replacements, overlapping paths and ambiguous matches.
Clarify which Docker host paths can be verified from inside the manager.

## 3. Logs and diagnostics

**Prerequisites:** current discovery; feature 1 is recommended for a stable
server identity. This can be developed independently of feature 2.

**Implemented:** bounded, timestamped log snapshots with manual refresh and
visible errors; Docker health is separate from unverified Factorio readiness.
Continuous streaming, log search and filtering remain future enhancements.

Show bounded, timestamped Docker logs and distinguish Docker running state
from health/readiness. Handle stopped containers and Docker errors explicitly;
provide refresh or reconnection behavior. Treat logs as sensitive.

**Done when:** users can inspect recent logs without unbounded memory growth;
disconnects and unavailable logs are visible; log output is rendered as text,
not HTML. Test running/stopped containers, errors and output bounds.

## 4. Explicit lifecycle controls

**Prerequisites:** 1 and 2.

**Implemented:** start, graceful stop (60 s default grace) and restart (a verified stop then a rechecked start) for verified,
undrifted adopted containers with token/confirmation checks, per-server
serialization, immediate reinspection, progress, a minimal durable operation
journal and explicit acknowledgement of uncertain or interrupted results. See
[architecture](architecture.md#lifecycle-controls) for limits; Docker state is
not Factorio readiness. The manager API workflow passed against disposable
containers on a separate Docker daemon. Feature 6 may extend the journal.

Implement start, graceful stop and restart only for explicitly adopted,
verified containers. Reinspect immediately before changes, serialize operations
per server, confirm disruptive actions, and report progress, failures and
unexpected changes. Do not change save selection when starting. Never restart
automatically after an exit; warn about external restart policies.

**Done when:** controls work with isolated test containers; duplicate,
conflicting, stale or drifted requests are blocked; failures do not report
success. Test concurrency, external changes, stop timeout and manager restart
during an operation. Do not expose a general-purpose Docker API.

## 5. Safe data access and save inventory

**Prerequisites:** 1 and 2.

**Implemented:** read-only `.zip` metadata listing for the mapped `/factorio/saves`
folder of explicitly adopted servers, limited to verified dedicated-directory
mappings. It is not an authoritative inventory of saves used by Factorio:
image contents, writable-layer changes and runtime behavior are not verified.
Docker inspection requires `/docker-entrypoint.sh` with no arguments, a strict
environment allowlist with default upstream data paths and `PATH`, no automatic
mod updates, and no absolute or path-containing `SAVE_NAME`. Missing, malformed,
unknown, duplicate or changed configuration is rejected. The manager
reinspects ownership and registration before and after the scan, opens the
verified data child through pinned directory descriptors with symlink and
mount-ID checks, and uses Linux metadata-only `O_PATH | O_NOFOLLOW` descriptors
for entries; devices are never opened as devices. It rechecks file/directory metadata before returning. It
does not read save contents or modify saves. A 500-entry bound and two-request
concurrency cap limit resource use. Size and filesystem modification time come
from open regular-file descriptors. Current/next-save selection is always
reported as unknown; it is not inferred from timestamps.

The folder listing is a metadata snapshot, not an atomic Factorio save snapshot.
Changes detected during its filesystem checks or Docker reinspection fail
closed; an external writer can still act immediately after the final check.
Only case-insensitive `.zip` files directly inside `/factorio/saves` are shown;
nested directories, symlinks, special files and undecodable names cause errors
rather than an incomplete listing. This scoped directory listing does not prove
the running process's actual save paths or loading behavior; future operations
must not treat it as authoritative.

**Done when:** listing uses verified mounts and cannot escape allowed paths;
missing, inaccessible or changed mounts produce visible errors. Test symlinks,
overlapping paths, named volumes, missing files and external interference.
No save is modified.

## 6. Offline backup and operation recovery

**Status: implemented** (same-disk backups; see [progress](progress.md) and
[development](development.md#offline-backups) for limits).

**Prerequisites:** 2, 4 and 5.

Add manual offline backups and the minimum durable operation journal needed
to detect interruption. Store backups outside live saves, retain required
version/mod/config metadata, check space and integrity, and surface failures.
Never silently start a server after an uncertain or failed backup.

**Done when:** backup works only against a verified stopped server; incomplete
operations are identifiable after a manager restart; failed or interrupted
backups do not replace usable recovery points. Test disk/write failures,
concurrent requests, interruption and external state changes.

## 7. Staged restore and rollback

**Prerequisites:** 6.

**Status: implemented** (same-disk staging; see
[progress](progress.md#feature-7-staged-restore-and-rollback) and
[development](development.md#staged-restore-and-rollback) for validation and
limits).

Preview and confirm a restore, create and verify a protected pre-change backup,
stage and validate the replacement, and keep a rollback path. Record each
operation's recovery state; preserve data and keep the server stopped on
failure or uncertainty. Require a matching source Factorio image ID and reject
unrecorded live mod archives. Rollback must preview and preserve the current
live state after legitimate server writes, while failing closed on changes
after confirmation.

**Done when:** a successful restore and rollback can be demonstrated using
isolated test data; interrupted, invalid, insufficient-space and externally
modified cases are recoverable and never report success. Verify behavior
against the actual upstream loading mode.

## 8. Save upload and deterministic selection

**Prerequisites:** 5, 6 and 7.

**Status: partial.** Bounded upload and confirmed, recoverable fixed-name
selection are implemented. Latest-mode activation is blocked; a managed
single-ZIP directory needs a safe autosave-preservation and explicit
reselection workflow, while an opt-in wrapper would require separately
provisioned and verified image/entrypoint support. See
[progress](progress.md#feature-8-save-upload-and-deterministic-selection).

Add upload/staging and explicit next-start save selection. Distinguish the
running world, selected next save and backups. Determine how the deployed
upstream image's latest-save and fixed-name modes can be handled safely;
consider an opt-in wrapper only if required, without changing upstream.

**Done when:** uploads are bounded and path/archive validated; switching has a
confirmed preview and recovery path; subsequent restarts use the intended save
without relying on unverified timestamps or assumed environment changes.
Test invalid uploads, restart and interrupted switching.

## 9. Isolated world creation

**Prerequisites:** 5, 6 and 8.

**Status: implemented** (isolated disposable container staging handing off to
feature 8 confirmed activation; see
[progress](progress.md#feature-9-isolated-world-creation) and
[development](development.md#isolated-world-creation)).

Generate a world in isolated staging using the target Factorio version, mods
and map-generation settings; do not overwrite existing live data. Make
activation a separate confirmed operation through feature 8.

**Done when:** generation can be tested using a newly created Factorio
container and dedicated temporary configuration and saves; failures leave
existing worlds untouched. Document image/version and resource requirements.

## 10. Configuration templates and overrides

**Prerequisites:** 2, 5 and 6.

**Status: implemented** (complete templates, per-server overrides, redacted
previews, exact version enforcement, live-secret/identity/player-list
preservation, protected-backup apply, and explicit rollback; secret-field
editing remains blocked pending protected secret storage; see
[progress](progress.md#feature-10-configuration-templates-and-overrides) and
[development](development.md#configuration-templates-and-overrides)).

Import complete version-compatible templates, merge per-server overrides,
preview redacted changes and apply explicitly while stopped with a backup.
Design protected secret storage before allowing secret editing; preserve
server-specific identities and player lists.

**Done when:** valid overrides are applied safely and recoverably; invalid
input, unsupported versions, secrets in previews/logs and concurrent changes
are handled explicitly. Test JSON values including empty strings, false and
null, as well as rollback and interrupted writes.

## 11. Backup retention

**Prerequisites:** 6 and 7.

**Status: implemented** (configurable per-server time-based retention for
offline snapshots, deletion previews, manual/pre-change backup protection,
recovery-reference and last-usable-recovery-point protection, explicit
confirmed pruning, failed-deletion and low-disk-space reporting; online capture
remains future work; see [progress](progress.md#feature-11-backup-retention)
and [development](development.md#backup-retention)).

Add configurable time-based retention with a deletion preview, protected
manual/pre-change backups and last-usable-recovery-point protection. Start
with offline snapshots; online capture requires a separately verified
consistency mechanism.

**Done when:** retention preserves the configured time buckets and protected
backups, reports failures and low disk space, and can be tested with a
controlled clock. Test boundary times, sparse backups and failed deletions.
An every-tenth-autosave rule alone cannot guarantee hourly coverage.

## 12. Multiple servers and networking

**Prerequisites:** 2, 4 and 5; apply backup/restore features only after their
own prerequisites.

**Status: implemented** (independent multi-server isolation, cross-container
UDP/TCP host port conflict detection for bridge and host-network modes,
separate configured/published/advertised endpoint reporting with explicit
unverified reachability, and private-RCON exposure warnings; see
[progress](progress.md#feature-12-multiple-servers-and-networking) and
[development](development.md#multiple-servers-and-networking)).

Extend workflows across independently adopted servers, validate data and
UDP/TCP port conflicts, and display configured, published and known advertised
endpoints separately. Keep RCON private; don't claim external reachability
without testing it.

**Done when:** two isolated test servers remain independent and overlapping
data or incompatible port configurations are surfaced. Test both bridge and
relevant host-network configurations without exposing test services publicly.

## 13. Later: hostnames and security hardening

**Prerequisites:** core management and networking for hostname work;
authentication and authorization are mandatory before exposing the manager to
untrusted networks.

**Status: core slice implemented** (opt-in fail-closed scrypt operator
authentication, bounded sessions, login rate limiting, CSRF protection, HTTP
security headers, credential-free durable JSONL audit log, read-only DNS SRV /
Traefik advisory helper, and documented threat model; multi-user RBAC,
restricted Docker socket controller, image signing/scanning pipelines, and
off-host backup replication remain operational/future items; see
[security-and-hostnames](security-and-hostnames.md) and
[progress](progress.md#feature-13-hostnames-and-security-hardening)).

Plan DNS SRV hostname discovery and optional Traefik integration separately;
Traefik cannot route ordinary UDP by hostname alone. Also consider
authentication, authorization, CSRF protection, secure sessions, transport
security, auditing, restricted Docker access, dependency/image scanning,
signed images, off-host backups and restore drills. Authentication alone does
not make Docker socket access or file operations safe.

**Done when:** each chosen feature has its own design, threat model or network
validation as appropriate, focused tests and documented operational limits.

## Next outlook: lifecycle phases (14–17)

The next four phases build a modern operator experience and end-to-end
day-2 lifecycle automation on top of the verified backend primitives (features
1–13 and server creation). Each phase preserves the dependency-free Node.js
runtime backend, fail-closed safety invariants, protected pre-change backups,
and explicit recovery paths.

### Phase 1 (Feature 14): Modern SPA UI redesign

**Prerequisites:** 1–13 and server creation APIs.

Replace the single-file dashboard with a modern React + Vite + Tailwind CSS
single-page application under `web/`, compiled into static assets during a
multi-stage `Dockerfile` build and served by the existing dependency-free
Node.js backend (zero runtime npm dependencies added to the server).

- **Navigation & structure:** sidebar navigation across servers, templates,
  server creation, and audit log, with per-server detail tabs:
  `Overview & Logs`, `Saves & Worlds`, `Mods`, `Configuration`,
  `Backups & Retention`, and `Updates`.
- **Operator UX:** confirmation modals, non-blocking toasts, live operation
  progress indicators, human-readable local timestamps and byte sizes, and
  friendly structured settings forms alongside raw JSON override editors.
- **Security & compatibility:** preserve all auth, CSRF, fail-closed preview
  fingerprints, and HTTP security headers (eliminating `'unsafe-inline'`
  scripts in the compiled SPA).

**Done when:** all existing manager workflows work end-to-end through the new
SPA with build/typecheck and server integration tests passing, static assets
build cleanly in the multi-stage Docker image, and the Node.js server adds zero
runtime npm dependencies.

### Phase 2 (Feature 15): Guided save flows, downloads & local RCON awareness

**Prerequisites:** 8, 9 and 14.

**Status: implemented** (`src/rcon.js`, `src/backups.js`, `src/uploads.js`,
`src/docker.js`, `src/security.js`, `src/server.js`, and `web/src/`; fixed-name
activation path for existing saves, uploads, and generated worlds; latest-mode
activation remains blocked).

Streamline day-to-day world management and add safe, private runtime awareness:

- **Guided save workflows:** 1-click **Upload & Load** (graceful stop →
  protected safety backup → staged install → optional start), a guided
  **Create & Load** world wizard, and switching between existing server-side
  saves and autosaves (safely handling both fixed-name and latest-save modes).
- **Downloads:** bounded, safe browser downloads for live saves and committed
  backups using pinned descriptors without exposing secrets or escaping
  verified directories.
- **Opt-in local RCON awareness:** a local-only RCON client reading
  `/factorio/config/rconpw` over loopback or an internal Docker network only
  (never exposing RCON passwords to the browser, API responses, or logs) to
  report live online player count and names, trigger `/server-save`, and
  broadcast in-game restart warnings before disruptive actions.

**Done when:** guided upload/create/switch workflows preserve pre-change
backups and rollback, downloads stream safely from verified paths, and local
RCON reports player status and sends warnings/saves without ever leaking
credentials or requiring public RCON exposure.

### Phase 3 (Feature 16): Mod library & per-server mod deployment

**Prerequisites:** 6, 7 and 14.

**Status: implemented** (`src/mods.js`, `src/uploads.js`, `src/backups.js`,
`src/operations.js`, `src/security.js`, `src/server.js`, and `web/src/`; shared
`.manager/mods-library/` storage, safe `<modFolder>/info.json` parsing without
disk extraction, per-server live inspection and compatibility/dependency checks,
protected pre-change backup deployment with explicit rollback).

Add centralized mod archive management and safe per-server mod deployment:

- **Shared manager mod library:** store uploaded `.zip` mod archives in
  `.manager/mods-library/` with SHA-256 deduplication and size/path validation.
- **Safe metadata parsing:** parse `info.json` (`name`, `version`,
  `factorio_version`, `dependencies`) directly from bounded ZIP entries without
  unsafe archive extraction to disk.
- **Per-server deployment & compatibility:** enable/disable mods and deploy
  specific versions per server while stopped, backed by a protected pre-change
  backup and explicit rollback, plus pre-upgrade mod compatibility checks
  against a target Factorio version.

**Done when:** invalid or malicious mod ZIPs are rejected without extraction,
mod deployment updates `mods/` and `mod-list.json` recoverably with protected
backups, and incompatibility warnings/blocks surface before server upgrades.

### Phase 4 (Feature 17): Patch checking & automated upgrades with health check and auto-rollback

**Prerequisites:** 7, 14, 15 and 16.

**Status: implemented** (`src/updates.js`, `src/docker.js`,
`src/registrations.js`, `src/backups.js`, `src/operations.js`,
`src/retention.js`, `src/config-templates.js`, `src/security.js`,
`src/server.js`, and `web/src/`; durable `update-policies.json`,
`factorio.com/api/latest-releases` + local image checks, pre-upgrade mod
compatibility checks, 1-click & RCON-gated unattended upgrades with seamless
container recreation and identity migration, post-upgrade health/log
verification, and automatic previous-`imageId` downgrade + pre-upgrade backup
restore).

Automate Factorio image patch tracking and recoverable server upgrades:

- **Periodic version checks:** poll Docker Hub and/or
  `factorio.com/api/latest-releases` on a bounded interval (every 1–2 hours) to
  detect available patches per server without modifying running containers.
- **Manual & unattended upgrades:** 1-click manual upgrade and opt-in
  per-server unattended auto-upgrade gated on `0` online players (via local
  RCON) or a configured maintenance window, honoring pre-upgrade mod
  compatibility checks.
- **Safe container recreation:** pull the target image, create a protected
  pre-upgrade backup and record the previous `imageId`, and recreate the
  container preserving mounts, ports, environment variables, networks, Traefik
  labels, and manager registration seamlessly without false drift.
- **Post-upgrade verification & auto-rollback:** verify Docker health status
  and scan startup logs for fatal errors; on failure or timeout, automatically
  recreate the container pinned to the recorded previous `imageId` and restore
  the pre-upgrade protected backup (because Factorio saves are
  forward-compatible only and cannot be loaded by an older Factorio version
  once saved by a newer release).

**Done when:** version polling, manual upgrade, player/window-gated
auto-upgrade, container recreation, post-upgrade health/log verification, and
automatic image downgrade + pre-upgrade backup restore are verified in unit and
isolated Docker tests with zero silent data loss.

### Phase 5 (Feature 18): Live save snapshots, tiered retention, RCON networking & unified timeline

**Prerequisites:** 6, 7, 11, 12, 14, 15 and 17.

**Status: planned** — detailed implementation plan in
[feature-18-save-management-and-timeline](feature-18-save-management-and-timeline.md).

Expand save management, RCON reachability, retention granularity, and operator
visibility without introducing extra game pauses or breaking fail-closed safety:

- **Default RCON provisioning & shared internal Docker network:** enable
  loopback/private RCON by default during server provisioning and support an
  `internal: true` Docker bridge network (`RCON_DOCKER_NETWORK`) shared between
  the manager container and Factorio containers (fixing multi-network handling
  in `recreateManagedContainer` and non-retry after command send in `rcon.js`).
- **Passive live save capture & explicit named RCON saves:** watch
  `/factorio/saves/` via pinned descriptors with a 30 s settle window,
  SHA-256 deduplication, and ZIP validation to archive autosaves into
  `.manager/save-snapshots/<serverId>/` with zero extra game pauses; extend
  `/rcon/save` (`/server-save`, never achievement-disabling `/c`) to support
  operator-named, optionally pinned milestone snapshots.
- **Multi-tier sub-daily retention & opt-in auto-pruning:** extend retention
  policies with count-in-window and sub-daily bucket tiers (e.g., 30 in 24 h,
  12/day for 7 days, 1/day for 30 days), safe `maxTotalBytes` eviction, and
  lock-aware automatic pruning while keeping protected and newest-usable
  invariants fail-closed.
- **1-click snapshot reload & unified timeline UI:** add `activate-snapshot`
  (supporting both fixed `SAVE_NAME` and `LOAD_LATEST_SAVE=true` modes with
  protected pre-change backups and explicit rollback) and a chronological server
  timeline combining lifecycle events, config/mod changes, backups, live saves,
  and captured snapshots.

**Done when:** passive autosave capture, named RCON live saves, multi-tier
retention/auto-pruning, fixed/latest snapshot activation with rollback, shared
internal RCON networking, and the unified timeline UI pass unit, SPA build, and
isolated Docker integration tests.
