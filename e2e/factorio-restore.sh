#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
image=${FACTORIO_TEST_IMAGE:-factoriotools/factorio:2.1.24}
directory="$PWD/.factorio-restore-validation"
dind_name=factorio-restore-validation-dind
directory_created=false
dind_started=false
manager_id=
target_id=
seed_id=
alternate_id=
fixed_id=
dind_id=

cleanup() {
  if [ "$dind_started" = true ]; then
    outer_container=${dind_id:-$dind_name}
    for container_id in "$manager_id" "$target_id" "$seed_id" "$alternate_id" "$fixed_id"; do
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
mkdir -m 700 "$directory/data" "$directory/data/seed" "$directory/data/alternate" "$directory/data/world" "$directory/data/fixed"
mkdir -m 700 "$directory/context"
mkdir -p "$directory/context/src" "$directory/context/public" "$directory/context/docker/files" "$directory/context/e2e" "$directory/context/test"
cp package.json "$directory/context/"
cp -a src/. "$directory/context/src/"
cp -a public/. "$directory/context/public/"
cp docker/Dockerfile "$directory/context/docker/"
cp docker/files/docker-entrypoint.sh "$directory/context/docker/files/"
cp e2e/factorio-restore-client.mjs "$directory/context/e2e/"
cp e2e/factorio-selection-client.mjs "$directory/context/e2e/"
cp -a test/. "$directory/context/test/"
chown -R 1000:1000 "$directory/context"
chmod -R a+rX "$directory/context"
for world in seed alternate world fixed; do
  mkdir -m 700 "$directory/data/$world/saves" "$directory/data/$world/config" "$directory/data/$world/mods"
  printf '%s\n' '{"name":"Isolated restore validation","description":"","visibility":{"public":false,"lan":false},"username":"","token":"","game_password":"","require_user_verification":false}' \
    > "$directory/data/$world/config/server-settings.json"
  printf '%s\n' '{"mods":[{"name":"base","enabled":true}]}' > "$directory/data/$world/mods/mod-list.json"
done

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
docker exec "$dind_id" chown -R 1000:1003 /test-area/data
docker exec "$dind_id" docker pull "$image"
docker exec "$dind_id" docker build --quiet -f /test-area/context/docker/Dockerfile \
  -t factorio-manager:restore-validation /test-area/context
docker exec "$dind_id" sh /test-area/context/test/docker-integration.sh factorio-manager:restore-validation

create_seed() {
  name=$1
  source=$2
  generate=$3
  shift 3
  docker exec "$dind_id" docker create --name "$name" --network none \
    -v "$source:/factorio" -e PUID=1000 -e PGID=1003 \
    -e GENERATE_NEW_SAVE="$generate" -e SAVE_NAME=world -e UPDATE_MODS_ON_START=false \
    -e DLC_SPACE_AGE=false \
    "$@" "$image"
}

wait_for_server() {
  container_id=$1
  directory_name=$2
  ready=false
  attempt=0
  while [ "$attempt" -lt 180 ]; do
    running=$(docker exec "$dind_id" docker inspect --format '{{.State.Running}}' "$container_id" 2>/dev/null || true)
    if [ "$running" = true ] && [ -s "$directory/data/$directory_name/saves/world.zip" ]; then
      logs=$(docker exec "$dind_id" docker logs "$container_id" 2>&1 || true)
      case "$logs" in
        *"Loading map"*|*"Hosting game at"*|*"hosting game at"*) ready=true; break ;;
      esac
    fi
    sleep 2
    attempt=$((attempt + 1))
  done
  if [ "$ready" != true ]; then
    docker exec "$dind_id" docker logs "$container_id" >&2 || true
    echo "Isolated Factorio container failed to generate and load a save." >&2
    exit 1
  fi
}

seed_id=$(create_seed restore-seed /test-area/data/seed true)
docker exec "$dind_id" docker start "$seed_id" >/dev/null
wait_for_server "$seed_id" seed
docker exec "$dind_id" docker stop --time 60 "$seed_id" >/dev/null
docker exec "$dind_id" docker rm "$seed_id" >/dev/null
seed_id=

alternate_id=$(create_seed restore-alternate /test-area/data/alternate true)
docker exec "$dind_id" docker start "$alternate_id" >/dev/null
wait_for_server "$alternate_id" alternate
docker exec "$dind_id" docker stop --time 60 "$alternate_id" >/dev/null
docker exec "$dind_id" docker rm "$alternate_id" >/dev/null
alternate_id=

cp "$directory/data/alternate/saves/world.zip" "$directory/data/seed/saves/other.zip"
touch -d '2020-01-01T00:00:00Z' "$directory/data/seed/saves/world.zip"
touch -d '2022-01-01T00:00:00Z' "$directory/data/seed/saves/other.zip"
cp -a "$directory/data/seed/." "$directory/data/world/"

target_id=$(create_seed restore-target /test-area/data/world false)
docker exec "$dind_id" docker start "$target_id" >/dev/null
wait_for_server "$target_id" world
docker exec "$dind_id" docker stop --time 60 "$target_id" >/dev/null

socket_gid=$(docker exec "$dind_id" stat -c '%g' /var/run/docker.sock)
manager_id=$(docker exec "$dind_id" docker run -d --name restore-manager --network none \
  --user 1000:1000 --group-add "$socket_gid" \
  -e HOST=0.0.0.0 -e PORT=3000 -e DEDICATED_DATA_ENABLED=1 \
  -e STATE_FILE=/managed-data/.manager/registrations.json \
  -v /var/run/docker.sock:/var/run/docker.sock -v /test-area/data:/managed-data \
  factorio-manager:restore-validation)

ready=false
attempt=0
while [ "$attempt" -lt 30 ]; do
  if docker exec "$dind_id" docker exec restore-manager node -e \
    'fetch("http://127.0.0.1:3000/healthz").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))' \
    >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
  attempt=$((attempt + 1))
done
if [ "$ready" != true ]; then
  docker exec "$dind_id" docker logs restore-manager >&2 || true
  echo "Isolated manager failed to become ready." >&2
  exit 1
fi

docker exec -i "$dind_id" docker exec -i restore-manager node --input-type=module \
  < "$directory/context/e2e/factorio-restore-client.mjs"
echo "actual upstream latest-save restore and rollback checks passed"

# Exercise fixed-name loading separately from latest-save selection. The
# other archive remains newer, but the configured filename must win.
cp -a "$directory/data/seed/." "$directory/data/fixed/"
touch -d '2020-01-01T00:00:00Z' "$directory/data/fixed/saves/world.zip"
touch -d '2022-01-01T00:00:00Z' "$directory/data/fixed/saves/other.zip"
fixed_id=$(create_seed restore-fixed /test-area/data/fixed false -e LOAD_LATEST_SAVE=false)
docker exec "$dind_id" docker start "$fixed_id" >/dev/null
wait_for_server "$fixed_id" fixed
fixed_logs=$(docker exec "$dind_id" docker logs "$fixed_id" 2>&1)
printf '%s\n' "$fixed_logs" | grep -i 'Loading map.*/factorio/saves/world\.zip' >/dev/null
docker exec "$dind_id" docker stop --time 60 "$fixed_id" >/dev/null

docker exec -i "$dind_id" docker exec -i restore-manager node --input-type=module \
  < "$directory/context/e2e/factorio-selection-client.mjs"
