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
  authoritative Factorio save inventory. It uses pinned directory descriptors
  and Linux metadata-only `O_PATH` entry handles, rejects symlinks, special
  files and mount changes, and reinspects filesystem metadata, relevant Docker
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
- No Factorio servers are created; there is no configuration editor, save
  mutation, upload, selection, backup, restore or authentication. Discovery
  and adoption are separate operations.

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

## Next milestone

The ordered, session-sized plan with prerequisites and acceptance criteria is
in the [feature roadmap](roadmap.md).

1. Use the scoped ownership checks and documented trust model when designing
   lifecycle and data operations. Uncertain ownership must block management;
   operator attestation and labels are not overrides. Registration and snapshot
   review remain informational and external races remain possible.
2. Expand discovery; optional log streaming, search and filtering remain future work.
3. Complete feature 5: the limited folder listing does not establish
   Factorio's actual save paths. Feature 6 requires verified save-path behavior.
4. Add offline backups and staged restore only after safe mount resolution,
   pre-change backups and recovery behavior are implemented and tested.

For integration tests, create **new isolated containers and new dedicated
temporary directories for every save and configuration file**. Never reuse
existing server paths or containers; clean up only explicitly identified
test resources. Do not start a Factorio server merely to test this skeleton.

The detailed intended behavior, open choices and later ideas are in
[features](features.md), [decisions](decisions.md) and
[architecture](architecture.md).
