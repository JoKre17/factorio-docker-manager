# Architecture

## Present

```text
Browser -- HTTP --> manager container -- optional Docker socket --> Docker engine
                    static dashboard + HTTP API                      |
                                                                    +--> Factorio containers
```

The manager image is built from this project, not from the Factorio image. The
runtime contains Node and application files, runs as a non-root user and has no
installed application packages. There is no compile step or dependency
installation, so a separate builder stage would not currently reduce the
runtime requirements. The image is based on the maintained Node Alpine image;
it still includes the runtime and tools supplied by that base image.
The manager uses Docker GET requests for discovery, reinspection and bounded
log snapshots. Explicit
adoption records a credential-free snapshot in a Compose-managed state volume;
it does not modify, start or stop containers or touch Factorio data. The
default Compose setup does not mount the socket; an explicit override enables
it.

The upstream source inspected locally is `../factorio-docker` (outside this
project); its public source is
[factoriotools/factorio-docker](https://github.com/factoriotools/factorio-docker).
Its image's entrypoint owns Factorio startup, configuration initialization,
save selection, and health checking. Versions and custom entrypoints may
behave differently: inspect the deployed container rather than assuming it
matches this checkout. See the [configuration inventory](factorio-configuration.md).

## Intended integration

```text
Browser --> manager UI/API --> narrowly scoped controller --> Docker engine
                                    |                         |
                                    +--> managed data         +--> existing
                                         and backups               Factorio containers
```

This is a target, not an implemented service boundary. The first discovery
implementation uses direct socket access for simplicity; a more restricted
controller remains future design work; an optional scoped data-root mapping is implemented. A mounted Docker
socket gives effectively host-level control, even if mounted read-only; it is
opt-in. Never expose arbitrary Docker operations or arbitrary host paths through
the UI. Avoid adding a database, proxy, broker or other service without a
demonstrated need.

The browser does not need direct access to Docker or server files. The planned
backend obtains bounded log snapshots and may later manage containers and read or change registered
server data, exposing narrowly defined HTTP endpoints to the frontend. Static
HTML can include ordinary browser JavaScript to request data, submit changes
and update the page; continuous log streaming is not implemented.
No frontend framework or package is required for these interactions. The
dashboard, discovery, explicit registration, drift reporting and explicit
baseline review are implemented. The manager compares configured port bindings
rather than runtime port mappings, so stopping a server is not port drift.
Adopted records remain informational only; scoped ownership verification does
not prove absolute exclusivity, and lifecycle and data-management APIs are not implemented.

Discovery currently polls all containers, including stopped ones, and matches
the configured upstream image reference. Image IDs, renamed or derived images
are not detected. Add Docker events and more robust identification later.
Show candidate discoveries, but require explicit adoption. Verify container
identity, actual mounts, configuration,
image, ports and restart policy; names and mutable tags alone are not proof.
Use stable manager labels and verified mounts for replacement matching, and
flag ambiguous identity or ownership. Reinspect before operations, detect
drift and reject overlapping directories, parent/child paths, symlink aliases
and named-volume conflicts. Manager locks serialize its own operations, not
external Docker or filesystem changes.

The optional dedicated-directory deployment binds one restricted host data
root into the manager, inspects the manager's own Docker mount, and checks all
container mounts and local bind-backed volume options. Only accessible, non-symlink
paths beneath that root can be mapped; outside or unknown mappings fail closed.
`verified` means the observable checks passed under the documented trusted-host
assumptions, not that aliases or outside actors have been ruled out. The manager
never mounts the host root or offers arbitrary path access. See the detailed
[setup and limitations](development.md#dedicated-data-directory-and-ownership-checks).
Registration and snapshot review cannot override an unverified result. Future
operations must re-inspect immediately, reject drift and conflicts and account
for TOCTOU and external changes. Management remains unimplemented.

Conceptual future storage (not implemented):

```text
servers/<server-id>/
  live/                 # Factorio data; mounted into that server
  backups/manual/       # manual and protected pre-change backups
  backups/retention/    # automatically retained snapshots
  staging/              # uploads and prepared restores
```

Keep backups outside live saves, so the upstream latest-save behavior cannot
select them accidentally. Separate the running world, next-start selection and
backups. Upstream supports latest-save and fixed `SAVE_NAME` modes; deterministic
switching must respect the actual configured mode and must not rely solely on
timestamps. An optional wrapper or derived image may be considered later
without changing upstream or altering its defaults. Back up, validate, stage
and allow rollback before destructive operations; after uncertainty or failure
leave the server stopped and recovery data intact.

## Networking

Under bridge networking, map a unique host UDP port for each game server.
Optionally publish distinct host TCP ports for RCON, preferably not publicly.
For host networking, listening ports themselves must be distinct. `BIND` with
an explicit port overrides `PORT` in the upstream image. Display configured,
published and, when known, advertised endpoints separately; external
reachability is unknown until tested. Public server-list discovery and NAT
behavior depend on the deployed version and network. Factorio supports DNS
SRV records for named servers, except on Nintendo Switch according to the
[multiplayer guide](https://wiki.factorio.com/Multiplayer#DNS_SRV_Records);
defer this and optional Traefik integration until core management works.
