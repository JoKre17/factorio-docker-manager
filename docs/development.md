# Development and operations

## Requirements and commands

Docker with Compose is sufficient to build and run the manager. A Docker socket
is needed for discovery, but not for running the HTTP service. No Factorio
container, database, npm install or build tool is needed.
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
The Docker API may contain sensitive host paths; no environment variables,
credentials or arbitrary Docker inspection data are sent to the browser.

The inventory refreshes every 10 seconds and can be refreshed manually. It
matches only containers whose configured image reference names
`factoriotools/factorio` (including Docker Hub's qualified names); image IDs,
renamed images and derived images are not automatically recognized. A match is
a candidate, not proof of compatibility or adoption. State, health, exit
status, image version label if present, port mappings, mounts, network mode and
restart policy come from Docker. Docker errors are shown rather than treated
as an empty inventory. Container removal during inspection can cause a
temporary error until the next refresh.

## Start parameters

| Parameter | Default | Meaning |
| --- | --- | --- |
| `HOST` | local Node: `127.0.0.1`; image/Compose: `0.0.0.0` | HTTP bind address inside the process. Binding to container loopback prevents normal Docker port forwarding. |
| `PORT` | `3000` | HTTP listener port, an integer from 1 through 65535. Compose also uses it as the container-side mapped port. |
| `MANAGER_PORT` | `3000` | Compose host-side port, bound to `127.0.0.1`; not an application setting. |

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
or Factorio health. `GET /api/servers` returns candidates or HTTP 503 with a
discovery error. Invalid `PORT` values cause startup to fail.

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
