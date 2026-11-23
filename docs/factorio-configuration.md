# Factorio configuration inventory

This inventory describes the inspected upstream `factoriotools/factorio-docker`
checkout. Image versions and custom entrypoints can differ. Inspect the actual
container, mounts and environment before managing it. `/factorio` is the
default data volume; `CONFIG`, `SAVES`, `MODS`, `SCENARIOS`, and `SCRIPTOUTPUT`
can change the corresponding paths.

| Default path | Purpose and behavior |
| --- | --- |
| `/factorio/config/server-settings.json` | Server name, description, visibility, game password, Factorio account credentials, autosave policy and other settings. Copied from the image's example if missing. `SERVER_SETTINGS_FILE` can select an absolute alternative. |
| `/factorio/config/rconpw` | RCON password, generated on first startup if absent. Separate from `game_password`; protect it as a secret. |
| `/factorio/config/server-whitelist.json` | Player allowlist; `SERVER_WHITELIST_FILE` can select another absolute path. |
| `/factorio/config/server-banlist.json` | Player ban list; `SERVER_BANLIST_FILE` can select another absolute path. |
| `/factorio/config/server-adminlist.json` | Player administrator list; `SERVER_ADMINLIST_FILE` can select another absolute path. Factorio 0.15/0.16 use different admin handling. |
| `/factorio/config/server-id.json` | Persistent server identity; `SERVER_ID_FILE` can select another absolute path. Keep unique per server and preserve it on recovery. |
| `/factorio/config/map-gen-settings.json` | World-generation settings, copied from the image example if absent; used when generating a world, not retroactively on existing saves. |
| `/factorio/config/map-settings.json` | Map settings used during world generation; copied from the image example if absent. Changing this file does not automatically change an existing save. |
| `/factorio/mods/mod-list.json` and mod archives | Enabled mods and versions. The image creates the list if missing and may change DLC entries on startup. Mod compatibility matters when restoring worlds. |
| `/factorio/saves/` | Live saves and rotating autosaves; not a backup archive. |
| `/factorio/scenarios/`, `/factorio/script-output/` | Optional scenarios and script output. |

The image also has `/opt/factorio/config/config.ini` inside the container; its
entrypoint sets the write-data path to `/factorio`. Factorio server options
such as autosave interval/slots are also in `server-settings.json`; do not
assume an INI setting controls the headless server without checking the
version. Extra paths or files may be introduced by mods, overrides or custom
entrypoints, so this is not exhaustive for every deployment.

Container configuration matters too: image version, `PORT` (UDP), `BIND` (an
explicit port overrides `PORT`), `RCON_PORT` (TCP), mounts, network mode,
restart policy, stop grace period, `LOAD_LATEST_SAVE`, `SAVE_NAME`, `PRESET`,
`GENERATE_NEW_SAVE`, `DLC_SPACE_AGE`, and mod-update settings. The mod updater
can use `/run/secrets/username` and `/run/secrets/token`, environment
variables, or server settings; it is distinct from public-listing settings.
Read the image's README and entrypoint for version-specific behavior.

## Settings templates

Planned workflow: import a **complete version-compatible**
`server-settings.json` as a reusable template and specify per-server JSON
overrides, for example:

```json
{
  "name": "Factory A",
  "visibility": { "public": false },
  "game_password": "example-only"
}
```

The pure `mergeSettings` function in `src/settings.js` is the first building
block: objects merge recursively; arrays and scalars replace; `false`, empty
strings and `null` are explicit values, not deletion markers. It does not
validate Factorio's schema or write files. An actual application must validate
against the target version, preview changes with secrets redacted, preserve
existing files, obtain a safe backup, and explicitly apply the rendered JSON
while the server is stopped. Encode JSON structurally, never with raw string
substitution. Store secrets separately from shared templates, logs, labels and
version control; choose protected secret storage before building the editor.
Preserve server-specific player lists and identity rather than overwriting them
from a common template.
