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
  and dependencies, and a simple architecture. The initial frontend is
  static HTML served by Node's built-in HTTP server, with no frontend framework,
  third-party packages, CDN, or JavaScript build tool. Ordinary browser
  JavaScript may call a future manager API to provide interactive features.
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
  uncertain ownership or conflicting mounts.
- Each server needs its own host UDP game port; optional published RCON uses
  a separate TCP port. Keep RCON private. Do not equate the running container,
  health status, and externally reachable endpoint.
- Preserve existing data, create safe pre-change backups, stage changes and
  provide recovery. Start with offline operations; do not assume a valid
  archive is loadable or that changing a container's environment on disk
  changes an existing container.
- Configuration templates need per-server overrides and separate secret
  handling. Server identity and player lists remain server-specific.
- Hostname/DNS and optional Traefik integration are deferred. Traefik UDP
  routing cannot select a backend by DNS hostname alone; DNS SRV is a
  possible Factorio hostname-to-port mechanism.

These are intended design decisions, not claims that the features exist.
Detailed design choices such as a future controller boundary, persistence format,
backup retention defaults and secret storage remain open.
