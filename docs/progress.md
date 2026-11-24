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
  verify supported mappings without proving absolute exclusivity. Adopted
  entries remain registration-only and management is unimplemented.
- Running and stopped discovered candidates have on-demand timestamped Docker
  log snapshots, bounded output and explicit retry/error handling. The dashboard
  distinguishes Docker state and health from unverified Factorio readiness.
  Logs are sensitive, unredacted, and visible to all dashboard users.
- `mergeSettings` is a pure, tested JSON template/override primitive. It does
  not read or write server configuration.
- A non-root container image, normal and development Compose files, and
  GitHub Actions and GitLab CI image-build/test workflows provide the initial
  packaging.
- No Factorio servers are created or controlled; there is no configuration
  editor, save handling, or authentication. Discovery and adoption are separate
  operations.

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
mount conflicts; it exposes no container control operation.

See [development](development.md) to run and test the skeleton. Unit tests use
in-memory fixtures, a temporary simulated Docker socket and an ephemeral
loopback listener. Container integration
tests use disposable manager containers, but no Factorio containers or data.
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

## Next milestone

The ordered, session-sized plan with prerequisites and acceptance criteria is
in the [feature roadmap](roadmap.md).

1. Use the scoped ownership checks and documented trust model when designing
   lifecycle and data operations. Uncertain ownership must block management;
   operator attestation and labels are not overrides. Registration and snapshot
   review remain informational and external races remain possible.
2. Expand discovery; optional log streaming, search and filtering remain future work.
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
