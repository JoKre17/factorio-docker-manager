# Progress and handoff

## Current state

- The independent manager has a dependency-free Node.js HTTP server, a static
  placeholder page at `/`, and `GET /healthz`. Other paths return 404 and
  non-GET requests return 405.
- `mergeSettings` is a pure, tested JSON template/override primitive. It does
  not read or write server configuration.
- A non-root container image, normal and development Compose files, and
  GitHub Actions and GitLab CI image-build/test workflows provide the initial
  packaging.
- No Factorio servers are created or controlled; there is no Docker API access,
  persistence, configuration editor, save handling, or authentication.

See [development](development.md) to run and test the skeleton. Unit tests use
in-memory fixtures and an ephemeral loopback listener. Container integration
tests use disposable manager containers, but no Factorio containers or data.
CI execution itself requires configured GitHub or GitLab runners.
The Docker image, container integration script, and normal Compose startup
have been tested locally on a Linux ARM64 Docker host.

## Next milestone

1. Define persistent manager configuration, the server registration format,
   and operation/recovery flows before connecting to Docker.
2. Discover all containers, including stopped ones; show their status,
   health, logs, ports, mounts, image and restart policy. Require explicit
   adoption and check mount conflicts and container identity.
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
