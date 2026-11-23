# Development and operations

## Requirements and commands

Docker with Compose is sufficient to build and run the manager. A Docker socket
is needed for discovery, adoption and logs, but not for running the HTTP service. No
Factorio container, database, npm install or build tool is needed.
Alternatively, run locally with Node.js 18 or newer:

```sh
npm start
npm test
```

The local process defaults to `127.0.0.1:3000`. Test fixtures are in memory;
HTTP tests use a temporary loopback port and a simulated Docker socket in a new
temporary directory. Docker integration tests use isolated manager containers.
No test starts Factorio or uses its data. Follow the
isolated integration-test rules in [progress](progress.md).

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

Mount checks compare all Docker container mount metadata, including unmarked
and stopped containers. Equal and parent/child source paths and equal named
volumes are conflicts. By default host paths are not visible in the manager
container, and lexical comparisons cannot detect symlink or mount aliases.
Optionally set `DOCKER_HOST_ROOT` to an absolute path that genuinely exposes
the Docker daemon host's filesystem root to the manager, for best-effort
resolution of existing, accessible paths. This variable does not create a mount;
using a root bind mount exposes sensitive host files to the manager. Absolute
symlinks, inaccessible paths, different mount namespaces, remote daemons,
volume drivers, and aliases can defeat resolution. A resolved path is used
only to detect additional conflicts, never to claim ownership is verified.
Non-Docker processes and changes between checks remain outside its control.

If state is malformed or its version is unsupported, the API reports an error
instead of resetting it. Stop the manager and back up the state volume/file
before recovery. Restore a known-good copy or deliberately repair the JSON
while preserving unique container IDs. Version 1 files are read without
rewriting; their existing records show port configuration and restart retry
count as requiring review. A successful write upgrades the
file to version 2, preserving other unreviewed records. Back up state before
upgrading; older manager versions cannot read version 2.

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
trusted host and loopback or trusted network. It issues only Docker GET
requests today, but the socket itself does not enforce that restriction.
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
| `DOCKER_HOST_ROOT` | unset | Optional absolute host-root view for best-effort alias conflict detection; does not establish exclusive ownership. |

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
`POST /api/servers/{container-id}/adopt` explicitly registers a currently
discovered candidate; duplicate IDs return HTTP 409, missing candidates return
HTTP 404, and persistence failures are reported rather than acknowledged.
Invalid `PORT` values cause startup to fail.

## Container integration tests

```sh
docker build -f docker/Dockerfile -t factorio-docker-manager:test .
sh test/docker-integration.sh factorio-docker-manager:test
```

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
