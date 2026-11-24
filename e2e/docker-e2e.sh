#!/bin/sh
# Opt-in end-to-end test: real manager container + real Docker daemon, using only
# newly created disposable containers, a new local image tag and a new directory.
# Cleanup removes only resources this run created and recorded (by ID/path).
# Exit status 3 means the host cannot satisfy the manager's fail-closed ownership checks.
set -eu

if [ "$#" -ne 1 ]; then
  echo "Usage: sh e2e/docker-e2e.sh MANAGER_IMAGE" >&2
  exit 2
fi
cd "$(dirname "$0")/.."
image=$1
dir=
tag=
tag_created=false
backup_tag=
backup_tag_created=false
aux=
container_ids=

cleanup() {
  status=$?
  trap - EXIT
  for container in $container_ids; do
    docker rm -f "$container" >/dev/null 2>&1 || true
  done
  if [ "$tag_created" = true ]; then
    docker rmi "$tag" >/dev/null 2>&1 || true
  fi
  if [ "$backup_tag_created" = true ]; then
    docker rmi "$backup_tag" >/dev/null 2>&1 || true
  fi
  if [ -n "$aux" ]; then
    rm -rf "$aux"
  fi
  if [ -n "$dir" ]; then
    rm -rf "$dir"
  fi
  exit "$status"
}
trap cleanup EXIT

# mktemp creates a new mode-0700 directory and fails rather than reusing a path.
dir=$(mktemp -d "$PWD/.e2e-lifecycle.XXXXXX")
aux=$(mktemp -d "$PWD/.e2e-aux.XXXXXX")
mkdir -m 700 "$dir/graceful" "$dir/stubborn" "$dir/backuptarget"
mkdir -m 700 "$dir/backuptarget/saves" "$dir/backuptarget/config" "$dir/backuptarget/mods"
printf '{"game_password":"e2e-secret-value"}' > "$dir/backuptarget/config/server-settings.json"
printf '{"mods":[{"name":"base","enabled":true}]}' > "$dir/backuptarget/mods/mod-list.json"

tag="factoriotools/factorio:e2e-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
if docker image inspect "$tag" >/dev/null 2>&1; then
  echo "Refusing to use existing image tag $tag" >&2
  exit 1
fi
docker tag "$image" "$tag"
tag_created=true

uid=$(id -u)
gid=$(id -g)
# A minimal image with the upstream entrypoint path and no image environment or command, so the
# supported save-folder profile can be inspected. It never runs Factorio.
backup_tag="factoriotools/factorio:e2e-backup-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
printf '#!/bin/sh\ntrap "exit 0" TERM\nwhile :; do sleep 1; done\n' > "$aux/docker-entrypoint.sh"
chmod 755 "$aux/docker-entrypoint.sh"
base_id=$(docker create --network none "$image")
container_ids="$container_ids $base_id"
docker cp "$aux/docker-entrypoint.sh" "$base_id:/docker-entrypoint.sh"
docker export "$base_id" | docker import --change 'ENTRYPOINT ["/docker-entrypoint.sh"]' - "$backup_tag" >/dev/null
backup_tag_created=true
docker run --rm --network none --user "$uid:$gid" -v "$dir/backuptarget/saves:/seed" --entrypoint node "$image" -e '
const names = ["level.dat0"]; const name = Buffer.from(names[0]);
const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(name.length, 26);
const entry = Buffer.alloc(46); entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(name.length, 28);
const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(30 + name.length, 16);
require("fs").writeFileSync("/seed/e2e.zip", Buffer.concat([local, name, entry, name, end]));'
# Sets last_id without a subshell so the cleanup trap knows every created container.
last_id=
create() {
  last_id=$(docker create --network none --user "$uid:$gid" -v "$dir/$1:/factorio" --entrypoint node "$tag" -e "$2")
  container_ids="$container_ids $last_id"
}
backup_create() {
  last_id=$(docker create --network none --user "$uid:$gid" -v "$dir/backuptarget:/factorio" \
    -e PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    -e SAVES=/factorio/saves -e CONFIG=/factorio/config -e MODS=/factorio/mods -e SCENARIOS=/factorio/scenarios \
    -e SCRIPTOUTPUT=/factorio/script-output -e TOKEN=e2e-secret-token "$backup_tag")
  container_ids="$container_ids $last_id"
}
backup_create
backup_id=$last_id
create graceful "process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)"
graceful_id=$last_id
create stubborn "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"
stubborn_id=$last_id

manager=$(docker run -d --network none --user "$uid:$gid" --group-add "$(stat -c %g /var/run/docker.sock)" \
  -e HOST=0.0.0.0 -e PORT=3000 -e DEDICATED_DATA_ENABLED=1 -e STOP_TIMEOUT_SECONDS=3 \
  -e STATE_FILE=/managed-data/.manager/registrations.json \
  -v "$dir:/managed-data" -v /var/run/docker.sock:/var/run/docker.sock:ro "$image")
container_ids="$container_ids $manager"
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  docker exec "$manager" node -e 'fetch("http://127.0.0.1:3000/healthz").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' && break
  sleep 1
done
docker exec -i -e SERVER_BACKUP="$backup_id" -e SERVER_GRACEFUL="$graceful_id" -e SERVER_STUBBORN="$stubborn_id" "$manager" node --input-type=module < e2e/docker-e2e-client.mjs
