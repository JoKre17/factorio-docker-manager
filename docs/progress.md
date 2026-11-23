# Progress and handoff

## Current state

- The independent manager has a dependency-free Node.js HTTP server, a
  read-only dashboard at `/`, `GET /healthz` and `GET /api/servers`.
  The dashboard periodically discovers likely Factorio containers, including
  stopped ones, using an opt-in Docker socket. Other paths return 404 and
  non-GET requests return 405.
- `mergeSettings` is a pure, tested JSON template/override primitive. It does
  not read or write server configuration.
- A non-root container image, normal and development Compose files, and
  GitHub Actions and GitLab CI image-build/test workflows provide the initial
  packaging.
- No Factorio servers are created, adopted or controlled; there is no
  persistence, configuration editor, save handling, or authentication.

See [development](development.md) to run and test the skeleton. Unit tests use
in-memory fixtures, a temporary simulated Docker socket and an ephemeral
loopback listener. Container integration
tests use disposable manager containers, but no Factorio containers or data.
CI execution itself requires configured GitHub or GitLab runners.
The Docker image, container integration script, normal Compose startup, and
discovery through the real Docker socket have been tested locally on a Linux
ARM64 Docker host. Discovery was tested with disposable non-Factorio containers;
no Factorio server or existing server data was modified.

## Next milestone

The ordered, session-sized plan with prerequisites and acceptance criteria is
in the [feature roadmap](roadmap.md).

1. Define persistent manager configuration, the server registration format,
   and operation/recovery flows before adding mutating operations.
2. Expand discovery and add logs. Require explicit adoption and check mount
   conflicts and container identity; name-based discovery alone is not proof.
3. Implement explicit start, graceful stop and restart with per-server
   serialization, reinspection, drift detection and visible failures. Do not
   restart a container automatically after an exit.
4. Add offline backups and staged restore only after safe mount resolution,
   pre-change backups and recovery behavior are implemented and tested.

For integration tests, create **new isolated containers and new dedicated
temporary directories for every save and configuration file**. Never reuse
existing server paths or containers; clean up only explicitly identified
test resources. Do not start a Factorio server merely to test this skeleton.

The detailed intended behavior, open choices and later ideas are in
[features](features.md), [decisions](decisions.md) and
[architecture](architecture.md).
