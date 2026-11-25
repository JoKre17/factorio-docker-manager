# Factorio Docker Manager

A separate, private management service for Factorio Docker servers. It can
discover likely Factorio containers and explicitly register them when Docker
access is enabled. It can also show bounded snapshots of recent Docker logs.
Logs may contain credentials and are accessible to anyone who can reach the
unauthenticated dashboard; keep it private. Registration is informational only: it does not change a
container or Factorio data. For adopted containers with verified ownership, it
can explicitly start, gracefully stop and restart the container (restart is a
verified graceful stop followed by a rechecked start). With the opt-in
dedicated-data deployment, it can also show a bounded, read-only listing of
case-insensitive `.zip` files and metadata in `/factorio/saves`; it never reads
or modifies save contents. The listing has strict configuration and folder-layout
requirements and is not an authoritative inventory of saves used by Factorio.
Manual offline backups of stopped, verified servers are available
(see [development](docs/development.md#offline-backups)); staged restore and
explicit rollback are available for the supported upstream loading modes
(see [staged restore and rollback](docs/development.md#staged-restore-and-rollback)).
Configuration editing and save upload/selection are not implemented.

The project is independent of the third-party
[Factorio Docker image](https://github.com/factoriotools/factorio-docker);
it does not modify or include that image.

## Run with Docker

Requires Docker with the Compose plugin. From this directory:

```sh
docker compose up --build
```

Open <http://127.0.0.1:3000>. Stop with `docker compose down`. The default
publication is on the host's loopback interface only. To change the host port:

```sh
MANAGER_PORT=8080 docker compose up --build
```

The container listens on `0.0.0.0:3000` by default; `HOST` and `PORT` configure
that listener. Compose maps `MANAGER_PORT` on host loopback to `PORT` inside the
container. Direct image use, for example:

```sh
docker build -f docker/Dockerfile -t factorio-docker-manager .
docker run --rm -p 127.0.0.1:3000:3000 factorio-docker-manager
```

Docker discovery is opt-in. On a Linux host using `/var/run/docker.sock`:

```sh
export DOCKER_GID="$(stat -c '%g' /var/run/docker.sock)"
docker compose -f docker-compose.yml -f docker/docker-compose.socket.yml up --build
```

The socket gives the manager effectively **host-level Docker privileges**, even
when mounted read-only. Only enable it on a trusted host and network. The
dashboard reports an error if Docker access is unavailable; the service's
`/healthz` endpoint checks only that the HTTP server is responding.

Registrations are stored in the Compose-managed `manager-state` volume at
`/data/registrations.json`. They survive container recreation and contain
container identity/configuration and mount metadata, but never container
environment variables or credentials. The dashboard reports drift and known
mount conflicts. An optional dedicated-directory deployment can verify mappings
within a strict trusted-host model; it does not guarantee absolute exclusivity.
Start, stop and restart are blocked unless ownership is verified, nothing has
drifted and no earlier operation is unresolved; stop and restart require
confirmation, and the manager never restarts a container automatically or
changes its restart policy or save selection. See
[development and operations](docs/development.md) for setup, limitations and
state recovery.

The image entrypoint executes the image command, which defaults to
`node src/index.js`; a command passed to `docker run` replaces that default.
See [development and operations](docs/development.md) for the development
Compose file, parameters, Docker integration tests and CI requirements.

There is **no authentication or authorization**. Anyone who can reach the
service will eventually be able to administer servers. Do not expose it to the
internet or untrusted networks, including through a reverse proxy. The default
Compose configuration mounts neither the Docker socket nor server data.

## Documentation

- [Project progress and next steps](docs/progress.md)
- [Feature roadmap and session handoffs](docs/roadmap.md)
- [Decisions](docs/decisions.md)
- [Planned features and safeguards](docs/features.md)
- [Architecture and upstream integration](docs/architecture.md)
- [Factorio configuration inventory](docs/factorio-configuration.md)
- [Development and operations](docs/development.md)
