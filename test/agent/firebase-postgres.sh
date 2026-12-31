#!/bin/sh
# Disposable local integration. Requires cached postgres:16-alpine, Firebase CLI,
# and the exact AG1a Admin checkout with its installed dependencies.
set -eu
: "${BP_ADMIN_ROOT:?Set BP_ADMIN_ROOT to the clean AG1a Admin checkout}"
root=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
admin=$(cd "$BP_ADMIN_ROOT" && pwd)
test "$(git -C "$admin" rev-parse HEAD)" = cd37dc7cafe84d2d6af3ef9227e5fd2a22cd27ef || {
  echo 'Expected Admin cd37dc7 for this fixture harness' >&2; exit 1;
}
tmp=$(mktemp -d /private/tmp/bp-agent-integration.XXXXXX)
container=
cleanup() {
  if [ -n "$container" ]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT HUP INT TERM
export POSTGRES_PASSWORD=disposable-fixture-password
container=$(docker run -d --pull=never --rm -e POSTGRES_PASSWORD -p 127.0.0.1::5432 postgres:16-alpine)
attempt=0
until docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; do
  attempt=$((attempt+1)); [ "$attempt" -lt 30 ] || { echo 'PostgreSQL startup failed' >&2; exit 1; }
  sleep 1
done
port=$(docker port "$container" 5432/tcp | awk -F: 'NR==1 {print $NF}')
export DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@127.0.0.1:$port/postgres"
export DATABASE_URL_AGENT_READ="postgresql://beerpassport_agent_reader:$POSTGRES_PASSWORD@127.0.0.1:$port/postgres"
"$admin/server/node_modules/.bin/prisma" db push --schema "$admin/server/prisma/schema.prisma" --skip-generate >"$tmp/setup.log" 2>&1 || {
  echo 'Disposable schema setup failed' >&2; exit 1;
}
psql() { docker exec -i "$container" psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"; }
psql -q < "$admin/server/test/fixtures/agent-snapshot/seed.sql" >"$tmp/seed.log" 2>&1
docker cp "$admin/server/db/agent-reader-role.sql" "$container:/tmp/agent-reader-role.sql" >/dev/null
docker cp "$admin/server/db/agent-catalog-artwork-view.sql" "$container:/tmp/agent-catalog-artwork-view.sql" >/dev/null
psql -q -f /tmp/agent-reader-role.sql >"$tmp/role.log" 2>&1
psql -q -c "ALTER ROLE beerpassport_agent_reader PASSWORD 'disposable-fixture-password'" >>"$tmp/role.log" 2>&1
fingerprint() {
  docker exec "$container" pg_dump -U postgres -d postgres --data-only --no-owner --no-privileges >"$tmp/dump" 2>"$tmp/dump.log"
  sed '/restrict /d' "$tmp/dump" | shasum -a 256 | awk '{print $1}'
}
before=$(fingerprint)
# Demo project and isolated home prevent use of a real Firebase account.
mkdir -m 700 "$tmp/home" "$tmp/config"
export HOME="$tmp/home" XDG_CONFIG_HOME="$tmp/config" CI=true FIREBASE_CLI_DISABLE_UPDATE_CHECK=1
export BP_ADMIN_ROOT="$admin" BP_TEST_PRIVATE_DIR="$tmp" TS_NODE_PROJECT="$admin/server/tsconfig.json"
export CHECKPOINT_DISABLE=1 PRISMA_HIDE_UPDATE_MESSAGE=1
node - "$tmp/firebase.json" <<'JS'
const net=require('node:net'), fs=require('node:fs');
(async()=>{
  const servers=[];
  for(let i=0;i<3;i++) servers.push(await new Promise(r=>{const s=net.createServer().listen(0,'127.0.0.1',()=>r(s));}));
  const ports=servers.map(s=>s.address().port);
  fs.writeFileSync(process.argv[2],JSON.stringify({emulators:{auth:{host:'127.0.0.1',port:ports[0]},
    hub:{host:'127.0.0.1',port:ports[1]},logging:{host:'127.0.0.1',port:ports[2]},ui:{enabled:false}}}),{mode:0o600});
  for(const s of servers) s.close();
})().catch(()=>{process.exitCode=1});
JS
if ! firebase emulators:exec --only auth --project demo-bp-agent --config "$tmp/firebase.json" \
  "node '$root/test/agent/firebase-postgres.cjs'" >"$tmp/emulator.log" 2>&1; then
  echo 'Disposable Firebase/PostgreSQL integration failed' >&2
  grep -E 'integration failed at|Error:|failed to start' "$tmp/emulator.log" | head -5 | sed 's/https\{0,1\}:\/\/[^ ]*/[redacted]/g' >&2 || true
  exit 1
fi
after=$(fingerprint)
[ "$before" = "$after" ] || { echo 'Unexpected database data changes' >&2; exit 1; }
echo 'Firebase emulator and PostgreSQL read-only integration passed; database fingerprint unchanged'
