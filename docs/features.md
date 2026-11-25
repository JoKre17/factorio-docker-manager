# Features and ideas

Unless noted otherwise, features below are **planned**, not implemented. See
[progress](progress.md) for what currently works.

## First milestone: one server, safely

- **Initial read-only discovery is implemented:** show candidates by upstream
  image reference, including running and stopped containers, with state, image,
  version label, health, exit code, ports, mounts, network and restart policy.
  Detection is not proof of compatibility or adoption.
- Expand discovery to identify compatible containers more robustly and show state, image and
  version when identifiable, health, uptime, exit code, state changes,
  restart policy, network mode, UDP/TCP ports, mounts and recent operations.
  Distinguish unhealthy, stopped, starting, stopping and error states.
- Require explicit registration/adoption; reject ambiguous matches and
  overlapping data mounts. Detect external changes and require review rather
  than silently reverting them.
- **Implemented (feature 4):** explicit start, graceful stop and restart for
  verified adopted containers, with the safeguards in
  [architecture](architecture.md#lifecycle-controls). Original intent: provide explicit start, graceful stop and restart with confirmation for
  disruptive actions, progress and errors. Starting without selecting a new
  world must not implicitly change it. Never automatically restart on failure.
- Show timestamped logs with bounded history, filtering, search and reconnect
  behavior. Treat logs as sensitive; startup output may contain credentials.
  Show readiness separately from Docker running state.

## Saves and recovery

- **Implemented (feature 5):** for explicitly adopted servers with verified
  dedicated-directory ownership and supported inspected environment, list
  case-insensitive `.zip` names, sizes and filesystem modification times in `/factorio/saves`
  without reading contents. This bounded, read-only folder listing is not an
  authoritative Factorio save inventory; image behavior and current/next-save
  selection remain unknown. See the [safe data access limits](roadmap.md#5-safe-data-access-and-save-inventory).
- Future: browse/download, upload, rename and delete saves, and generate worlds
  in isolated staging using the server's version, mods and map settings.
- **Implemented (feature 7):** staged offline restore with a verified protected
  pre-change backup, an explicit preview/confirmation flow and explicit
  rollback, for supported inspected upstream loading modes. It fails closed on
  a different source image ID, missing/changed or extra mod files, unsupported
  save selection, unsafe timestamp rounding, insufficient space, interruption
  and data changes after rollback confirmation. Rollback preserves and
  verifies legitimate post-restore directory changes. It does not claim
  atomicity across directory replacement; see
  [development](development.md#staged-restore-and-rollback).
- Select a next-start save and upload/activate it. Distinguish current,
  selected and backup saves. Record the latest confirmed save without
  accidentally loading an older one. Safely support the upstream loading mode
  actually in use.
- **Implemented (feature 6):** completed, consistent offline backups, with a
  protected pre-change backup before restore. Future uploads must validate
  sizes, filenames, paths and archives, check free space and stage writes.
  Do not silently resume after uncertain or failed operations; retain recovery
  data and enough state for crash recovery.
- Offer configurable time-based retention: for example all snapshots from the
  last hour, one per hour for the rest of the last day, and one per six hours
  for the rest of the last week. Preview deletions, protect manual/pre-change
  backups and never remove the last usable recovery point. Capturing every
  tenth autosave alone cannot guarantee hourly coverage.
- Later: consistent online capture, disk-space and backup-age alerts, off-host
  copies and periodic restore tests, including version, mods and configuration.

## Configuration and connectivity

- Import version-compatible configuration templates with per-server overrides,
  redacted previews, validation, backup, explicit application, player-list
  editing and restart-required indicators. Keep secrets and identities separate.
- Expand from one adopted server to multiple servers with independently
  managed data and port-conflict checks. Show configured, published and
  advertised endpoints separately.
- Later: DNS SRV hostnames and optional Traefik integration; consider optional
  controlled RCON operations only after defining the security boundary.

## Additional ideas and future security improvements

- Expand the minimal lifecycle journal into a queryable operation history
  with a recovery checklist for interrupted operations, and add notification
  of external restarts or unexpected exits; add a Factorio-aware readiness
  check (for example RCON or log markers) instead of Docker state alone.
- Add a read-only diagnostics/export view with secrets redacted and an explicit
  test for backup restorability in an isolated environment.
- Add authentication, authorization, CSRF protection, secure session
  handling, audit logging, rate limits and transport security before any
  exposure to untrusted clients. Review the design as capabilities are added.
- Minimize Docker privileges, isolate any controller, validate all inputs and
  paths, restrict file permissions and handle secrets without logging them.
  Docker socket access is effectively host-level privilege.
- Pin and regularly update base images and CI actions, scan images and
  dependencies, and consider signed images/provenance when publishing.
