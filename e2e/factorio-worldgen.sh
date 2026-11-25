#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
image=${FACTORIO_TEST_IMAGE:-factoriotools/factorio:2.1.24}
directory="$PWD/.factorio-worldgen-validation"
dind_name=factorio-worldgen-validation-dind
directory_created=false
dind_started=false
manager_id=
target_id=
seed_id=
dind_id=

cleanup() {
  if [ "$dind_started" = true ]; then
    outer_container=${dind_id:-$dind_name}
    for container_id in "$manager_id" "$target_id" "$seed_id"; do
      if [ -n "$container_id" ]; then
        docker exec "$outer_container" docker rm -f "$container_id" >/dev/null 2>&1 || true
      fi
    done
    docker rm -fv "$outer_container" >/dev/null 2>&1 || true
  fi
  if [ "$directory_created" = true ] && [ -d "$directory" ]; then
    rm -rf "$directory"
  fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if [ -e "$directory" ]; then
  echo "Refusing to reuse existing test directory: $directory" >&2
  exit 1
fi
if docker inspect "$dind_name" >/dev/null 2>&1; then
  echo "Refusing to reuse existing container: $dind_name" >&2
  exit 1
fi
if ! docker image inspect docker:dind >/dev/null 2>&1; then
  echo "docker:dind must already be available; no image was pulled from the shared daemon." >&2
  exit 1
fi

mkdir -m 700 "$directory"
directory_created=true
mkdir -m 700 "$directory/data" "$directory/data/world"
mkdir -m 700 "$directory/data/world/saves" "$directory/data/world/config" "$directory/data/world/mods"
printf '%s\n' '{"name":"Isolated worldgen validation","description":"","visibility":{"public":false,"lan":false},"username":"","token":"","game_password":"","require_user_verification":false}' \
  > "$directory/data/world/config/server-settings.json"
printf '%s\n' '{"mods":[{"name":"base","enabled":true}]}' > "$directory/data/world/mods/mod-list.json"

mkdir -m 700 "$directory/context"
mkdir -p "$directory/context/src" "$directory/context/public" "$directory/context/docker/files" "$directory/context/e2e"
cp package.json "$directory/context/"
cp -a src/. "$directory/context/src/"
cp -a public/. "$directory/context/public/"
cp docker/Dockerfile "$directory/context/docker/"
cp docker/files/docker-entrypoint.sh "$directory/context/docker/files/"
cp e2e/factorio-worldgen-client.mjs "$directory/context/e2e/"
chown -R 1000:1000 "$directory/context"
chmod -R a+rX "$directory/context"

docker run -d --privileged --name "$dind_name" --network bridge \
  -e DOCKER_TLS_CERTDIR= \
  -v "$directory:/test-area" \
  docker:dind --host=unix:///var/run/docker.sock >/dev/null
dind_started=true
dind_id=$(docker inspect --format '{{.Id}}' "$dind_name")

ready=false
attempt=0
while [ "$attempt" -lt 90 ]; do
  if docker exec "$dind_id" docker info >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
  attempt=$((attempt + 1))
done
if [ "$ready" != true ]; then
  echo "Disposable Docker-in-Docker daemon did not become ready." >&2
  exit 1
fi

docker exec "$dind_id" chown -R 1000:1000 /test-area/data
docker exec "$dind_id" docker pull "$image"
docker exec "$dind_id" docker build --quiet -f /test-area/context/docker/Dockerfile \
  -t factorio-manager:worldgen-validation /test-area/context

# Seed an initial world.zip in /test-area/data/world, then stop and remove the seeder.
seed_id=$(docker exec "$dind_id" docker create --name worldgen-seed --network none \
  -v /test-area/data/world:/factorio -e PUID=1000 -e PGID=1000 \
  -e GENERATE_NEW_SAVE=true -e SAVE_NAME=world -e UPDATE_MODS_ON_START=false \
  -e DLC_SPACE_AGE=false "$image")
docker exec "$dind_id" docker start "$seed_id" >/dev/null
ready=false
attempt=0
while [ "$attempt" -lt 180 ]; do
  running=$(docker exec "$dind_id" docker inspect --format '{{.State.Running}}' "$seed_id" 2>/dev/null || true)
  if [ "$running" = true ] && [ -s "$directory/data/world/saves/world.zip" ]; then
    logs=$(docker exec "$dind_id" docker logs "$seed_id" 2>&1 || true)
    case "$logs" in
      *"Loading map"*|*"Hosting game at"*|*"hosting game at"*) ready=true; break ;;
    esac
  fi
  sleep 2
  attempt=$((attempt + 1))
done
if [ "$ready" != true ]; then
  docker exec "$dind_id" docker logs "$seed_id" >&2 || true
  echo "Isolated Factorio seed container failed to initialize." >&2
  exit 1
fi
docker exec "$dind_id" docker stop --time 60 "$seed_id" >/dev/null
docker exec "$dind_id" docker rm "$seed_id" >/dev/null
seed_id=

# Create the target fixed-name server (stopped, exited 0).
target_id=$(docker exec "$dind_id" docker create --name worldgen-target --network none \
  -v /test-area/data/world:/factorio -e PUID=1000 -e PGID=1000 \
  -e LOAD_LATEST_SAVE=false -e GENERATE_NEW_SAVE=false -e SAVE_NAME=world \
  -e UPDATE_MODS_ON_START=false -e DLC_SPACE_AGE=false "$image")
docker exec "$dind_id" docker start "$target_id" >/dev/null
ready=false
attempt=0
while [ "$attempt" -lt 180 ]; do
  logs=$(docker exec "$dind_id" docker logs "$target_id" 2>&1 || true)
  case "$logs" in
    *"Loading map"*"/factorio/saves/world.zip"*) ready=true; break ;;
  esac
  sleep 2
  attempt=$((attempt + 1))
done
if [ "$ready" != true ]; then
  docker exec "$dind_id" docker logs "$target_id" >&2 || true
  echo "Isolated Factorio target container failed to load initial save." >&2
  exit 1
fi
docker exec "$dind_id" docker stop --time 60 "$target_id" >/dev/null

socket_gid=$(docker exec "$dind_id" stat -c '%g' /var/run/docker.sock)
manager_id=$(docker exec "$dind_id" docker run -d --name worldgen-manager --network none \
  --user 1000:1000 --group-add "$socket_gid" \
  -e HOST=0.0.0.0 -e PORT=3000 -e DEDICATED_DATA_ENABLED=1 \
  -e STATE_FILE=/managed-data/.manager/registrations.json \
  -v /var/run/docker.sock:/var/run/docker.sock -v /test-area/data:/managed-data \
  factorio-manager:worldgen-validation)

ready=false
attempt=0
while [ "$attempt" -lt 30 ]; do
  if docker exec "$dind_id" docker exec worldgen-manager node -e \
    'fetch("http://127.0.0.1:3000/healthz").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))' \
    >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
  attempt=$((attempt + 1))
done
if [ "$ready" != true ]; then
  docker exec "$dind_id" docker logs worldgen-manager >&2 || true
  echo "Isolated manager failed to become ready." >&2
  exit 1
fi

docker exec -i "$dind_id" docker exec -i worldgen-manager node --input-type=module \
  < "$directory/context/e2e/factorio-worldgen-client.mjs"

leftover=$(docker exec "$dind_id" docker ps -aq --filter label=factorio-docker-manager.role=worldgen)
if [ -n "$leftover" ]; then
  echo "Leftover disposable worldgen container(s) found: $leftover" >&2
  exit 1
fi
echo "isolated real-Factorio world creation and feature-8 activation checks passed"
