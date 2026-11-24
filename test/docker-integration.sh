#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  echo "Usage: sh test/docker-integration.sh IMAGE" >&2
  exit 2
fi

cd "$(dirname "$0")/.."
image=$1
unit_container=
server_container=

cleanup() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ] && [ -n "$server_container" ]; then
    docker logs "$server_container" >&2 || true
  fi
  if [ -n "$server_container" ]; then
    docker rm -f "$server_container" >/dev/null || true
  fi
  if [ -n "$unit_container" ]; then
    docker rm -f "$unit_container" >/dev/null || true
  fi
  exit "$status"
}
trap cleanup EXIT

unit_container=$(docker create --network none -e TMPDIR=/data "$image" node --test)
docker cp test "$unit_container:/app/"
docker start -a "$unit_container"
test "$(docker inspect -f '{{.State.ExitCode}}' "$unit_container")" = 0

server_container=$(docker run -d --network none -e PORT=3100 "$image")
ready=false
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if docker exec "$server_container" node -e \
    'fetch("http://127.0.0.1:3100/healthz").then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))'; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != true ]; then
  echo "Manager failed to become ready" >&2
  exit 1
fi

docker exec "$server_container" node --input-type=module -e '
  import assert from "node:assert/strict";
  assert.notEqual(process.getuid(), 0);
  const base = "http://127.0.0.1:3100";
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Management remains blocked/);
  const health = await fetch(`${base}/healthz`);
  assert.deepEqual(await health.json(), { status: "ok" });
  assert.equal((await fetch(`${base}/servers`)).status, 404);
  assert.equal((await fetch(`${base}/servers`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${base}/api/servers`)).status, 503);
'
docker stop -t 5 "$server_container" >/dev/null
test "$(docker inspect -f '{{.State.ExitCode}}' "$server_container")" = 0

if output=$(docker run --rm --network none -e PORT=0 "$image" 2>&1); then
  echo "Manager unexpectedly accepted an invalid PORT" >&2
  exit 1
fi
case "$output" in
  *"PORT must be an integer between 1 and 65535"*) ;;
  *) echo "Unexpected invalid PORT error: $output" >&2; exit 1 ;;
esac

echo "Docker integration tests passed"
