#!/bin/sh
set -eu

# CLI helper to scaffold a new Factorio server directory and docker-compose.yml
# compatible with factorio-docker-manager's dedicated-data ownership model.
#
# Usage:
#   DEDICATED_DATA_DIR=/srv/factorio-data ./scripts/create-factorio-server.sh \
#     --name world-a --port 34197 [--image factoriotools/factorio:stable] \
#     [--rcon-port 27015] [--save-mode fixed|latest] [--save-name world] \
#     [--traefik-entrypoint factorio-34197] [--traefik-network traefik-public] \
#     [--hostname world-a.example.com]

NAME=""
GAME_PORT="34197"
RCON_PORT=""
IMAGE="factoriotools/factorio:stable"
SAVE_MODE="fixed"
SAVE_NAME="world"
TRAEFIK_ENTRYPOINT=""
TRAEFIK_NETWORK="traefik-public"
HOSTNAME=""
UID_VAL="${MANAGER_UID:-$(id -u)}"
GID_VAL="${MANAGER_GID:-$(id -g)}"
DATA_DIR="${DEDICATED_DATA_DIR:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --port) GAME_PORT="$2"; shift 2 ;;
    --rcon-port) RCON_PORT="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --save-mode) SAVE_MODE="$2"; shift 2 ;;
    --save-name) SAVE_NAME="$2"; shift 2 ;;
    --traefik-entrypoint) TRAEFIK_ENTRYPOINT="$2"; shift 2 ;;
    --traefik-network) TRAEFIK_NETWORK="$2"; shift 2 ;;
    --hostname) HOSTNAME="$2"; shift 2 ;;
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    -h|--help)
      sed -n '3,14p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [ -z "$NAME" ] || [ -z "$DATA_DIR" ]; then
  echo "Error: --name and DEDICATED_DATA_DIR (or --data-dir) are required." >&2
  exit 1
fi

case "$NAME" in
  *[!a-z0-9_-]*|[!a-z0-9]*)
    echo "Error: --name must match ^[a-z0-9][a-z0-9_-]*$" >&2
    exit 1
    ;;
esac

TARGET_DIR="${DATA_DIR}/${NAME}"
if [ -e "$TARGET_DIR" ]; then
  echo "Error: ${TARGET_DIR} already exists; refusing to overwrite." >&2
  exit 1
fi

mkdir -m 0700 "$TARGET_DIR"
mkdir -m 0700 "$TARGET_DIR/saves" "$TARGET_DIR/config" "$TARGET_DIR/mods"

OUT_FILE="docker-compose.${NAME}.yml"
LOAD_LATEST="false"
if [ "$SAVE_MODE" = "latest" ]; then
  LOAD_LATEST="true"
fi

{
  echo "services:"
  echo "  ${NAME}:"
  echo "    image: \"${IMAGE}\""
  echo "    container_name: \"factorio-${NAME}\""
  echo "    restart: \"no\""
  echo "    ports:"
  echo "      - \"0.0.0.0:${GAME_PORT}:34197/udp\""
  if [ -n "$RCON_PORT" ]; then
    echo "      - \"127.0.0.1:${RCON_PORT}:27015/tcp\""
  fi
  echo "    environment:"
  echo "      PUID: \"${UID_VAL}\""
  echo "      PGID: \"${GID_VAL}\""
  echo "      LOAD_LATEST_SAVE: \"${LOAD_LATEST}\""
  if [ "$SAVE_MODE" = "fixed" ]; then
    echo "      SAVE_NAME: \"${SAVE_NAME}\""
  fi
  echo "      GENERATE_NEW_SAVE: \"false\""
  echo "    volumes:"
  echo "      - \"${TARGET_DIR}:/factorio:rw\""
  if [ -n "$TRAEFIK_ENTRYPOINT" ] || [ -n "$HOSTNAME" ]; then
    echo "    labels:"
    if [ -n "$TRAEFIK_ENTRYPOINT" ]; then
      echo "      \"traefik.enable\": \"true\""
      echo "      \"traefik.udp.routers.factorio-${NAME}.entrypoints\": \"${TRAEFIK_ENTRYPOINT}\""
      echo "      \"traefik.udp.routers.factorio-${NAME}.service\": \"factorio-${NAME}\""
      echo "      \"traefik.udp.services.factorio-${NAME}.loadbalancer.server.port\": \"34197\""
    fi
    if [ -n "$HOSTNAME" ]; then
      echo "      \"factorio-docker-manager.advertised-endpoint\": \"${HOSTNAME}:${GAME_PORT}\""
    fi
  fi
  if [ -n "$TRAEFIK_ENTRYPOINT" ]; then
    echo "    networks:"
    echo "      - ${TRAEFIK_NETWORK}"
    echo ""
    echo "networks:"
    echo "  ${TRAEFIK_NETWORK}:"
    echo "    external: true"
  fi
} > "$OUT_FILE"

echo "Created server directory: ${TARGET_DIR} (mode 0700)"
echo "Generated Compose file:   ${OUT_FILE}"
echo "Next step: docker compose -f ${OUT_FILE} create   (or 'up -d'), then adopt in the manager UI."
