# Feature 18 Implementation Plan: Live Save Snapshots, Tiered Retention, RCON Networking & Unified Timeline

**Status:** Planned (Phase 5 / Feature 18)  
**Roadmap link:** [roadmap.md](roadmap.md#phase-5-feature-18-live-save-snapshots-tiered-retention-rcon-networking--unified-timeline)

---

## 1. Goals & Scope

1. **Reliable local RCON by default:** Enable `rconEnabled: true` by default in server provisioning and add optional shared internal Docker network connectivity (`RCON_DOCKER_NETWORK`) so a containerized manager can reach Factorio containers without exposing RCON externally or requiring `network_mode: host`.
2. **Passive, zero-interruption autosave capture:** Monitor `/factorio/saves/` on adopted, verified, undrifted servers using pinned descriptors, settle-window stability checks (default 30 s), SHA-256 deduplication, and ZIP structural verification, storing single-save snapshots in `.manager/save-snapshots/<serverId>/` without extra `/server-save` pauses.
3. **Explicit named live saves via RCON:** Allow operators to trigger `/server-save` on a running server with an optional custom label and optional retention pin, storing the resulting verified `.zip` in `.manager/save-snapshots/<serverId>/` while keeping `/factorio/saves/` clean (avoiding accidental `LOAD_LATEST_SAVE=true` hijacking).
4. **Multi-tier sub-daily retention & opt-in auto-pruning:** Support expressive window/bucket rules (e.g., 30 saves in the last 24 h, 12/day for the last 7 days, 1/day for the last 30 days) for save snapshots, with fail-closed lock/newest-usable/recovery protections and optional background pruning.
5. **1-click Load / Restore for save snapshots:** Support reloading any captured snapshot (or live save) in both `LOAD_LATEST_SAVE=false` (`SAVE_NAME`) and `LOAD_LATEST_SAVE=true` modes via a unified `activate-snapshot` operation with protected pre-change backup and explicit rollback.
6. **Unified Server & Save Timeline UI:** Combine lifecycle events, configuration/mod changes, RCON actions, full backups, live saves, and captured save snapshots into a filterable chronological timeline with inline Download, Lock/Unlock, Load/Restore, Rollback, and Save Now actions.

---

## 2. Detailed Design & File-by-File Changes

### 2.1 RCON Provisioning & Shared Internal Docker Network

**Affected files:** `src/server-creation.js`, `src/docker.js`, `src/rcon.js`, `src/networking.js`, `src/server.js`, `src/security.js`, `docker-compose.yml`, `docker-compose.prod.yml`, `templates/factorio-server.compose.yml`, `scripts/create-factorio-server.sh`, `web/src/components/CreateServerView.jsx`, `web/src/components/RconStatus.jsx`

1. **Provisioning defaults (`src/server-creation.js`, `web/src/components/CreateServerView.jsx`)**:
   - Set `defaultServerDefaults.rconEnabled = true` (default `rconPort: 27015`, loopback-only `127.0.0.1`).
   - Fix `validateCreateServerRequest()` (`src/server-creation.js:218`) to inherit `savedDefaults?.rconEnabled` when `body.rconEnabled` is `undefined` (`body.rconEnabled !== undefined ? body.rconEnabled === true : Boolean(savedDefaults?.rconEnabled)`).
   - Add an option `publishRconPort` (boolean, default `true` when not on an internal RCON network, or configurable) so operators running the manager in Docker with `RCON_DOCKER_NETWORK` can optionally skip host `127.0.0.1:<rconPort>:27015/tcp` publishing entirely (eliminating host TCP port collisions across many servers).
   - In `CreateServerView.jsx`, auto-suggest the next unused host UDP game port (`34197+`) and TCP RCON port (`27015+`) from existing `/api/servers` networking data instead of hardcoding `34197` and `27015`.
   - Keep `scripts/create-factorio-server.sh` and `templates/factorio-server.compose.yml` safe for standalone multi-server host usage: document `127.0.0.1:${RCON_PORT:-27015}:27015/tcp` and `RCON_DOCKER_NETWORK` clearly without forcing port collisions when users run multiple standalone templates.
   - Update `test/server-creation.test.js` multi-server fixtures where omitted `rconPort` would collide on `27015`.

2. **Shared internal Docker network (`docker-compose.yml`, `docker-compose.prod.yml`, `src/docker.js`)**:
   - Define an internal bridge network in Compose with an explicit unprefixed name so container-to-container lookups match `RCON_DOCKER_NETWORK`:
     ```yaml
     networks:
       default: {}
       rcon-internal:
         name: "${RCON_DOCKER_NETWORK:-factorio-manager-internal}"
         internal: true
     ```
   - Attach the `manager` service explicitly to **both** `default` (retaining outbound internet access for `factorio.com/api/latest-releases` and published manager ports) and `rcon-internal`. Set `RCON_DOCKER_NETWORK=${RCON_DOCKER_NETWORK:-factorio-manager-internal}` in the manager environment (keeping graceful no-op fallback when running outside Compose or with `--network none` as in `e2e/docker-e2e.sh`).
   - **Fix `recreateManagedContainer()` multi-network bug (`src/docker.js:986-1008`):**
     - Currently, when `HostConfig.NetworkMode === 'bridge'` and a secondary custom network is attached, `primaryCustomNet` falls back to `customNetworks[0]`, sending conflicting `HostConfig.NetworkMode: 'bridge'` + `NetworkingConfig.EndpointsConfig` to Docker `POST /containers/create`.
     - **Fix:** When `['bridge', 'host', 'none'].includes(hostConfig.NetworkMode)`, keep `primaryCustomNet = null` (omit `body.NetworkingConfig`) and connect **all** `customNetworks` after container creation via `POST /networks/{netName}/connect`.
   - In `createManagedFactorioContainer()`, keep the container's primary network (`bridge` or user-selected `networkMode`), and if `RCON_DOCKER_NETWORK` is configured and `networkMode !== 'host'` and `networkMode !== 'none'`, verify the network exists and has `Internal === true` (`GET /networks/{name}`), then connect the new container via `POST /networks/{name}/connect`.
   - Add `POST /api/servers/{id}/rcon/attach-network` (and `classifyAuditEvent` entry `server.rcon_attach_network`) for existing adopted containers:
     - Requires adopted, ownership-verified, undrifted container (`networkMode !== 'host'`, `networkMode !== 'none'`), validates `RCON_DOCKER_NETWORK` against `NETWORK_NAME_RE`, inspects `GET /networks/{name}` and **fails closed if `Internal !== true`**, checks that the manager container (`selfId`) is also on `RCON_DOCKER_NETWORK`, warns if the container specifies `--rcon-bind 127.0.0.1`, and attaches the container via `POST /networks/{name}/connect`.
     - Note: `driftFor()` (`src/safety.js`) compares `HostConfig.NetworkMode` and `ownershipFor()` inspects `Mounts`, so attaching an internal secondary network does not trigger false drift or ownership conflicts.
   - Document `GET /networks/{name}` and `POST /networks/{name}/connect` in `docs/architecture.md` and `docs/security-and-hostnames.md`.

3. **Target resolution & RCON timeout/retry safety (`src/rcon.js`, `src/docker.js`)**:
   - **Fix `runWithTargets()` duplicate-execution bug (`src/rcon.js:366-388`):**
     - Currently `runWithTargets()` catches `504 RCON request timed out` *after* authentication succeeded and `/server-save` was already sent, then retries on the next target IP, potentially triggering `/server-save` twice.
     - **Fix:** Distinguish connection/auth failure from post-command failure (`commandSent` flag in `executeSingleRconSession`); once `state === 'command'` has sent the command packet, never fail over to another target on timeout or stream close.
   - Add a dedicated `rconSaveTimeoutMs` (default `45_000` ms) for `/server-save` while keeping `DEFAULT_TIMEOUT_MS = 5000` for `/players online`, `/time`, and announcements.
   - **Target ordering (`src/rcon.js:160-208`, `src/docker.js:211-224`):**
     - Pass optional `selfNetworks` (inspected from `selfId` with a short TTL cache, invalidated on miss/attach) into `resolveRconTargetsFromDetails(details, { selfNetworks, preferredNetwork })`.
     - When `selfNetworks` is present (containerized manager), prioritize shared network IPs (with `RCON_DOCKER_NETWORK` first), then other bridge IPs, then loopback; when `selfNetworks` is omitted, preserve existing loopback-first ordering for host-mode managers and existing unit tests.

---

### 2.2 Safe Save Snapshot Store (`src/save-snapshots.js`)

- **Dedicated directory layout on `<view>`** (same dedicated data mount as `.manager/backups`):
  ```text
  <view>/.manager/save-snapshots/<serverId>/
    ├── incomplete-<snapshotId>/
    └── <snapshotId>/
        ├── manifest.json
        └── save.zip
  ```
- **Safety & descriptor invariants:**
  - Mode `0700` directories, `0600` files, owned by `process.geteuid()`.
  - All traversals use pinned directory handles, `O_NOFOLLOW`, `mountId()` checks, and `openSaveMetadataDescriptor` (`O_PATH`).
  - Support up to `maxSnapshotsPerServer = 2000` (higher than `backupLimits.maxBackups = 200` to accommodate tiered sub-daily schedules) and `backupLimits.maxBytes` (16 GiB) rather than the 256 MiB HTTP upload cap.
  - Validate ZIP structure using a shared structural ZIP helper (EOCD, central directory, local headers, non-ZIP64 check) parameterized by `backupLimits.maxBytes` (never `uploadMaxBytes`).
- **`manifest.json` (`version: 1`):**
  ```json
  {
    "version": 1,
    "id": "20261205T033000Z-0123456789abcdef",
    "serverId": "<64-hex>",
    "createdAt": "2026-12-05T03:30:00.000Z",
    "completedAt": "2026-12-05T03:30:04.120Z",
    "sourceType": "autosave-capture | manual-rcon-save | manual-copy",
    "originalName": "_autosave3.zip",
    "customName": "before-mega-bus",
    "note": null,
    "protected": false,
    "consistency": "live-settled-pinned-copy",
    "save": {
      "name": "_autosave3.zip",
      "size": 52428800,
      "sha256": "...",
      "archive": "central-directory-ok",
      "mtimeNs": "1796441400000000000"
    },
    "source": {
      "factorioVersion": "2.1.24",
      "imageId": "sha256:..."
    },
    "mods": {
      "present": true,
      "enabled": ["base", "space-age"],
      "files": [{ "name": "mod-list.json", "size": 120, "sha256": "..." }]
    }
  }
  ```
  - Capture `mods` list + hashes via pinned descriptors on live `/factorio/mods/` when available (never storing `config/` secrets).
- **Server ID migration (`src/backups.js:3555-3610`):**
  - Update `migrateServerDataDirectories()` to migrate `.manager/save-snapshots/<oldId>` -> `<newId>` and rewrite `manifest.serverId` inside each snapshot manifest during Factorio image upgrades/downgrades.

---

### 2.3 Passive Autosave Watcher & Explicit Named RCON Save (`src/save-watcher.js`, `src/server.js`)

1. **Passive Autosave Capture (`src/save-watcher.js`)**:
   - Periodic `unref()`'d scanner (`SAVE_WATCH_INTERVAL_MS`, default `15_000` ms) with an explicit `stop()` awaited during `server.close()` (mirroring `updateTimer` cleanup in `src/server.js`).
   - **Startup baseline seeding:** On first scan for a server, seed known `{ originalName -> { size, mtimeNs }, knownDigests: Set<sha256> }` from existing committed manifests in `.manager/save-snapshots/<serverId>/` so manager restarts do **not** re-capture all 5 existing autosaves.
   - **Dedicated watcher scanner (not `readSaveInventory`):**
     - `readSaveInventory()` (`src/saves.js`) drops `mtimeNs`/`ctimeNs`/`ino` and throws 409 if any transient `*.tmp.zip` changes mid-scan.
     - Implement a dedicated pinned-descriptor `scanSavesForWatcher(view, child)` that ignores `*.tmp.zip` and tolerates `ENOENT` on disappearing temp files while still failing closed on symlinks (`ELOOP`), subdirectories, foreign mounts, or unsafe filenames.
   - **Eligible servers:** Adopted, ownership-verified, undrifted, supported save-folder configuration, with `autoCaptureEnabled === true`, and either `state === 'running'` or cleanly exited (`state === 'exited'`, `exitCode === 0`) when no operation is active (allowing capture of Factorio's clean-shutdown save even if stopped < 30 s after an autosave).
   - **Settle & atomic capture pipeline:**
     1. Track `(dev, ino, size, mtimeNs, ctimeNs)` per save filename. When a file changes, wait until its stat key remains unchanged for `>= settleSeconds` (default `30` s).
     2. Acquire a **per-server snapshot lock** (also checked/awaited or aborted via `AbortSignal` by `LifecycleController` before `backup`, `restore`, `activate-snapshot`, `upgrade`, or `migrateServerDataDirectories`). Skip if `isServerBusy(id)` or `lifecycle.isDataMutationActive()`.
     3. Check `statfs`: require `availableBytes >= fileSize + Math.max(reserveBytes, lowDiskBytes, 2 * fileSize)` (or configurable headroom) and `totalSnapshotBytes + fileSize <= maxTotalBytes` (triggering `autoPrune` first if enabled, or skipping with a warning if full).
     4. Clean up stale `incomplete-<id>` staging folders left from a prior crash (only while holding the per-server snapshot lock).
     5. Pin & copy via `/proc/self/fd/${pin.fd}` with before/after `key(stat)` verification (`copyFile` semantics). Abort cleanly and reset timer if Factorio overwrites the slot mid-copy.
     6. **Autosave deduplication:** If `sha256` matches an already-committed snapshot for the same `(originalName, mtimeNs)` or the immediately preceding snapshot for this server (e.g., idle/paused server), discard staging without creating a duplicate.
     7. Validate staged ZIP (`checkZip`), write `manifest.json`, `fsync`, and atomically rename + `fsync` parent directory.
     8. If `autoPrune` is enabled in `snapshotPolicy`, run `pruneSaveSnapshotsForServer()` immediately under the same snapshot lock.

2. **Explicit Named Live Save via RCON (`POST /api/servers/{id}/rcon/save`)**:
   - Accept optional JSON body `{ name?: string, protect?: boolean, note?: string }`.
     - Validate `name` (optional ASCII label `^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$`, no control chars/path separators), `protect` (boolean), `note` (optional single-line `<= 200` chars).
   - **Concurrency & test compatibility:**
     - Acquire `activeRconRequests` **only** for the RCON TCP command (`/server-save` with `rconSaveTimeoutMs`), then release `activeRconRequests` immediately before disk capture so slow maps never starve `rcon/status` or `rcon/announce` across servers.
     - Preserve backwards compatibility when no capture/name options are supplied and no local save file changes immediately (returning `{ ok: true, response }`).
   - **Identifying the exact file written by `/server-save`:**
     - Record pre-command `scanSavesForWatcher()` keys `(name, ino, size, mtimeNs, ctimeNs)` before sending `/server-save`.
     - Determine expected save target from `inspectUpstreamRestoreProfile`:
       - If `LOAD_LATEST_SAVE=false`: target `<SAVE_NAME>.zip` specifically (never accidentally grabbing a concurrent `_autosave*.zip`).
       - If `LOAD_LATEST_SAVE=true`: prefer the booted save file (parsed from recent startup log line `Loading map /factorio/saves/...` if available, or non-autosave `.zip` that updated after command start, ignoring `*.tmp.zip`).
     - Wait briefly (bounded, e.g., up to 10 s with short settle check or handoff to background capture task) to capture the newly written `.zip` into `.manager/save-snapshots/<serverId>/` with `sourceType: 'manual-rcon-save'`, `customName`, `note`, and **no SHA-256 deduplication** (explicit operator milestones are always saved even if `auto_pause` left state unchanged).
     - Store operator pinning via `RetentionPolicyStore` (`protectedSnapshotIds`) when `protect: true` so the operator can later unlock it via **Allow cleanup** (unlike immutable `manifest.protected` on pre-change safety backups).
     - Pass custom name / snapshot summary into the single `auditLog.record()` finish hook (`server.rcon_save`) without double-logging.

---

### 2.4 Multi-Tier Sub-Daily Retention & Auto-Prune (`src/retention.js`, `src/operations.js`)

1. **Backwards-compatible `RetentionPolicyStore` (`src/retention.js`):**
   - Migrate `version: 1` `retention-policies.json` transparently (accepting `version: 1` and upgrading to `version: 2` on write, or keeping `version: 1` with optional per-server `snapshotPolicy` and `protectedSnapshotIds` fields).
   - **Critical invariant:** Update `setServerPolicy`, `setBackupProtection`, `setSnapshotPolicy`, `setSnapshotProtection`, and `migrateServerId` so **every mutator preserves all sibling server fields** (`policy`, `protectedBackupIds`, `snapshotPolicy`, `protectedSnapshotIds`, `updatedAt`).
   - Keep `validateRetentionPolicy()` strict for backup `policy` (`keepAllMinutes`, `hourly`, `daily`, `weekly`, `monthly`, `lowDiskBytes`) and add a separate `validateSnapshotRetentionPolicy()` for `snapshotPolicy`.

2. **Tiered retention schema & evaluator (`evaluateSnapshotRetention`):**
   - `snapshotPolicy` defaults (matching high-frequency save retention):
     ```js
     {
       autoCaptureEnabled: true,
       settleSeconds: 30,
       autoPrune: true,
       maxTotalBytes: 10 * 1024 * 1024 * 1024, // 10 GiB cap
       tiers: [
         { kind: 'count', spanHours: 24, maxKeep: 30 },          // 30 most recent in last 24h
         { kind: 'bucket', bucketMinutes: 120, slots: 84 },      // 12/day for 7 days (7 * 12 = 84)
         { kind: 'bucket', bucketMinutes: 1440, slots: 30 },     // 1/day for 30 days
       ],
     }
     ```
   - Two unambiguous tier primitives (avoiding redundant contradictory fields):
     - `{ kind: 'count', spanHours, maxKeep }`: keeps up to `maxKeep` newest **unprotected** snapshots within `[now - spanHours, now]`, while also ignoring `ageMs < 0` (future timestamps). Counting unprotected snapshots ensures pinning manual milestones never prematurely evicts passive autosaves.
     - `{ kind: 'bucket', bucketMinutes, slots }`: aligns buckets backward from `now` (`bucketIndex = Math.floor(ageMs / (bucketMinutes * 60_000))`) and keeps the newest usable snapshot per bucket for `0 <= bucketIndex < slots`.
   - **Fail-closed protections preserved:** Always keep `protected` snapshots (manifest or manual), `referencedSnapshotIds` (active recovery records), the newest usable snapshot overall (`last-usable-snapshot`), future-dated snapshots, and `incomplete-` / invalid directories.
   - **`maxTotalBytes` enforcement:** If kept unprotected snapshots still exceed `maxTotalBytes`, mark the oldest unprotected, non-referenced, non-newest-overall snapshots for eviction (`over-size-cap`) and surface a clear warning if protected snapshots alone exceed `maxTotalBytes`.

3. **Safe `autoPrune` execution:**
   - Runs under the per-server snapshot lock (never via `LifecycleController.request()`, so it doesn't churn `operations.json` or evict `actionHistory`).
   - Reads `operations.json` before pruning: skips if `journalError`, `previousBlock(record)`, or an active operation exists on that server, and passes any `referencedSnapshotIds` into `evaluateSnapshotRetention`.
   - Emits an `audit.jsonl` event (`server.snapshot_auto_prune`) only when snapshots are actually deleted or when deletion fails.

---

### 2.5 Snapshot Reload / Restore (`src/backups.js`, `src/operations.js`, `src/server.js`)

- **Dedicated `activate-snapshot` pipeline (instead of `stageUpload()`):**
  - Do **not** funnel snapshot reloads through `stageUpload()` (`src/uploads.js`), which imposes a 256 MiB / 2 GiB cap and strict ASCII upload filename regex, and omits Factorio version/mod checks.
  - Add `previewSnapshotActivate(id, { snapshotId, liveSaveName })` and `activate-snapshot` operation (also usable for quick-loading any live save or captured snapshot).
  - **Lifecycle integration:** Register `'activate-snapshot'` across `journalActions`, `disruptive`, `rollbackableActions`, `mutatesData`, `#effective()`, `#execute()` (`requiresAcknowledgement` on non-succeeded, `selection.invalidated = true`), `describeActionLabel()`, and `src/server.js` `/operations/...` route regex.
- **Version & mod compatibility checks:**
  - Because snapshot restore replaces `saves/` only (not `config/` or `mods/`), allow patch/minor upgrades rather than requiring exact `imageId` equality:
    - **Fail closed** on Factorio version downgrades (`compareVersions(snapshot.source.factorioVersion, server.version) > 0`), since saves are forward-compatible only.
    - Warn in preview when `server.version` is newer than `snapshot.source.factorioVersion` or when `snapshot.mods.enabled` differs from live `mods/` (exempting `BUNDLED_DLC_MOD_SET` (`['base', 'elevated-rails', 'quality', 'recycler', 'space-age']`) and `isContainerBundledMod()`).
- **Safe installation for both loading modes (requires stopped `exited` server; fails closed on `GENERATE_NEW_SAVE=true`):**
  1. Create a verified protected pre-change backup (`preChangeBackupId`, `allowEmptySaves: true`) of live state.
  2. In `LOAD_LATEST_SAVE=false` (`SAVE_NAME=<target>`):
     - Stage `saves/` preserving existing non-target saves and installing the selected snapshot as `<SAVE_NAME>.zip` (matching existing `select` behavior + setting `operation.selection` hash check for next start).
  3. In `LOAD_LATEST_SAVE=true`:
     - Check `liveSaves.length + 1 <= backupLimits.maxSaves` (`500`).
     - Stage `saves/` with the snapshot installed under a collision-resistant name (e.g. `restored-<slug>-<UTCstamp>.zip`), setting its `utimes` to `max(nowNs, maxExistingSaveMtimeNs + 2_000_000_000n)` (a `>= 2 s` margin prevents IEEE-754 float rounding or 1 s filesystem precision ties).
     - Verify `stagedLatest[0].name === installedName` and `stagedLatest[0].mtimeNs > stagedLatest[1].mtimeNs` (without failing if two *older* pre-existing saves had tied timestamps).
  4. Perform atomic directory swap with `recovery.directories: ['saves']` so **Roll back before this change** restores the exact pre-load `saves/` directory.

---

### 2.6 Unified Server & Save Timeline API & Web UI

1. **Backend timeline API (`src/operations.js`, `src/security.js`, `src/server.js`):**
   - Fix `previousServerIds` preservation in `Operations.request()` (`src/operations.js:544-604`) so prior container IDs from upgrades are retained across subsequent `start`/`stop`/`backup` operations instead of being dropped.
   - Raise `MAX_ACTION_HISTORY` (`src/operations.js:65`) from `25` to `100`.
   - Add `AuditLog.readForServers(trackedIds, { limit, before })` (`src/security.js`) scanning `audit.jsonl` and `audit.jsonl.1` (bounded 4 MiB rotated pair) backwards, tolerant of `ENOENT` during rotation, so global traffic on other servers never pushes a server's `server.create` / `server.adopt` out of view.
   - Add new route classifications (`save-snapshots/*`, `rcon/attach-network`) to `classifyAuditEvent()` (`src/security.js:387`).
   - Implement `GET /api/servers/{id}/timeline?limit=50&before=<iso>&types=all` (with a concurrency cap like `activeBackupLists`):
     - Merges `operations.json` + `auditLog.readForServers()` (deduplicating `server.operation.*` audit lines against `operations.json` records so operations aren't shown twice or misrepresented as HTTP 202 `succeeded`), `.manager/backups/<serverId>/`, `.manager/save-snapshots/<serverId>/` (with retention bucket/expiry status), and live `/factorio/saves/*.zip` (gated by the same verified ownership + undrifted + `inspectSaveFolderConfiguration` check as `/saves`, omitting live saves with a warning if unverified).
     - Never exposes `rconpw`, `Env`, config secrets, or host paths.

2. **Frontend SPA (`web/src/`):**
   - Add `'timeline'` to **both** `DETAIL_TABS` (`web/src/utils/router.js:2`) and `SPA_ROUTE_RE` (`src/server.js:65`), or embed the unified timeline prominently in **Backups & Saves** + **Timeline** tab.
   - **Timeline UI (`TimelineTab.jsx`):**
     - Top RCON quick-save bar (when running & RCON connected): optional custom save name input + `Keep forever` checkbox + **Save Now** button; if RCON is unreachable due to Docker networking, show a clear diagnostic + **Connect to RCON Network** button.
     - Filter pills (`All`, `Saves & Snapshots`, `Backups`, `Config & Mods`, `Lifecycle & Upgrades`) + search + cursor pagination (`Load older`).
     - Vertical date-grouped timeline nodes with inline actions:
       - Save snapshots & backups: **Download .zip**, **Keep forever / Allow cleanup**, **Load Save...** (launches `GuidedSaveModal` extended for `mode: 'snapshot'`, handling stop → safety backup → install → optional start).
       - Config/mod/restore entries: **Roll back before this change** when `rollbackAvailable`.
   - **Retention Policy Editor (`BackupsRetentionTab.jsx`):**
     - Add Save Snapshot Retention section with presets (`High-frequency: 30/24h + 12/day×7d + 1/day×30d`, `Balanced`, `Minimal`), editable tier rules, `Auto-capture autosaves (30 s settle)` and `Auto-prune` toggles, `Max snapshot storage (GB)` cap, preview cleanup breakdown, and disk usage summary (`Live Saves` vs. `Save Snapshots` vs. `Full Backups`).

---

## 3. Verification Plan

1. **Unit & Integration Tests (`npm test`):**
   - `test/docker-lifecycle.test.js` / `test/rcon.test.js`: verify `recreateManagedContainer` multi-network fix (`bridge` + custom internal network), `runWithTargets` non-retry after `command` sent, `rconSaveTimeoutMs`, `selfNetworks` target ordering, and `attach-network` `Internal === true` enforcement.
   - `test/save-snapshots.test.js`: startup manifest seeding (no re-capture on restart), `*.tmp.zip` ignoring + `ENOENT` tolerance, 30 s settle window, mid-copy mutation abort, SHA-256 deduplication for autosaves vs. non-deduplication for `manual-rcon-save`, `checkZip` validation > 256 MiB, `migrateServerIdentity` across upgrades, and `activate-snapshot` in both fixed and latest modes (including 2 s `utimes` margin, `GENERATE_NEW_SAVE=true` refusal, bundled DLC mod exemption, version downgrade refusal, and rollback).
   - `test/retention.test.js`: `RetentionPolicyStore` `version: 1` migration and sibling-field preservation, `count` + `bucket` multi-tier evaluation (`30 in 24h`, `12/day × 7d`, `1/day × 30d`), unprotected counting for `maxKeep`, `maxTotalBytes` eviction order, and `autoPrune` skipping during active operations.
   - `test/server.test.js` & `test/security.test.js`: `SPA_ROUTE_RE` sync, `AuditLog.readForServers` across rotation, `previousServerIds` preservation across post-upgrade operations, and `/timeline` deduplication + secret redaction.
2. **Frontend Build:** `cd web && npm run build`.
3. **Isolated Docker E2E (`e2e/`):** Real `factoriotools/factorio` container + containerized manager on `RCON_DOCKER_NETWORK` in `docker:dind`, verifying RCON `/server-save` with custom label, passive autosave capture after settle window, retention pruning, and 1-click snapshot reload + rollback in both fixed and latest save modes.
