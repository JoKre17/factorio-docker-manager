# Factorio Docker Manager

A separate, private management service for Factorio Docker servers. This is
currently a **skeleton**, not a working server manager: it serves a placeholder
page and a health endpoint. It does not connect to Docker, discover containers,
edit configuration, or manage saves.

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

The image entrypoint executes the image command, which defaults to
`node src/index.js`; a command passed to `docker run` replaces that default.
See [development and operations](docs/development.md) for the development
Compose file, parameters, Docker integration tests and CI requirements.

There is **no authentication or authorization**. Anyone who can reach the
service will eventually be able to administer servers. Do not expose it to the
internet or untrusted networks, including through a reverse proxy. The current
Compose files deliberately mount neither the Docker socket nor server data.

## Documentation

- [Project progress and next steps](docs/progress.md)
- [Decisions](docs/decisions.md)
- [Planned features and safeguards](docs/features.md)
- [Architecture and upstream integration](docs/architecture.md)
- [Factorio configuration inventory](docs/factorio-configuration.md)
- [Development and operations](docs/development.md)
