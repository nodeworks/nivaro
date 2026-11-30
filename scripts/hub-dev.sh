#!/usr/bin/env bash
# Hot-reloading development Hub (HUB=on) from this checkout, on the data of the local Hub stack.
#
#   scripts/hub-dev.sh start    API (tsx watch) on 127.0.0.1:3260 + admin (vite, HMR) on 3261,
#                               reachable as https://hub-dev.localhost:3280 through the hub-edge
#                               Traefik. The stack's own Hub service is scaled to 0 meanwhile, so
#                               only one Hub works on its database.
#   scripts/hub-dev.sh stop     stops both processes and the database proxy, scales the stack's Hub
#                               back to 1.
#   scripts/hub-dev.sh status   what is running.
#   scripts/hub-dev.sh logs     tails the API log.
#
# Edits under api/src and admin/src reload exactly like the app dev servers (3055/3056), which it
# never touches. The Hub's extensions folder is an empty folder (NIVARO_EXTENSIONS_DIR), so an
# app's extensions in api/extensions never load into it.
#
# Reads:   $HUB_STACK_DIR/hub.env   (default ~/.nivaro-hub-local; the stack's own settings and
#                                    secrets, never printed)
# Writes:  $HUB_DEV_DIR             (default ~/.nivaro-hub-dev: env, logs, pids, uploads copy,
#                                    vite cache, empty extensions folder)
#          $HUB_EDGE_DYNAMIC/hub-dev.yml (default ~/.nivaro-hub-agent/edge/dynamic: Traefik route)
#
# The database stays reachable from the stack's network only; a small proxy container
# (hub-dev-pg, the Nivaro image's node) publishes it on 127.0.0.1:$HUB_DEV_PG_PORT alone.
#
# The local Docker agent (~/.nivaro-hub-agent, 127.0.0.1:7480) is reached by the stack's Hub, in a
# container, as Docker Desktop's host address ($AGENT_FROM_CONTAINER); this Mac cannot route to
# that address, so `start` points Docker drivers at $AGENT_FROM_HOST and `stop` points them back.
#
# Note: a migration added in this checkout runs on the stack's database at the next dev boot. The
# stack's image refuses to boot on a database ahead of it, so `stop` then needs a matching image
# (NIVARO_VERSION=<newer> docker stack deploy …) or the stack's Hub stays down.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
STACK=${HUB_STACK:-hub-local}
STACK_DIR=${HUB_STACK_DIR:-$HOME/.nivaro-hub-local}
DEV_DIR=${HUB_DEV_DIR:-$HOME/.nivaro-hub-dev}
EDGE_DYNAMIC=${HUB_EDGE_DYNAMIC:-$HOME/.nivaro-hub-agent/edge/dynamic}
CA_PEM=${HUB_DEV_CA:-$HOME/.nivaro-hub-agent/edge/certs/ca.pem}
API_PORT=${HUB_DEV_API_PORT:-3260}
ADMIN_PORT=${HUB_DEV_ADMIN_PORT:-3261}
PG_PORT=${HUB_DEV_PG_PORT:-54329}
HOST_NAME=${HUB_DEV_HOST:-hub-dev.localhost}
EDGE_PORT=${HUB_EDGE_PORT:-3280}
REDIS=${HUB_DEV_REDIS_URL:-redis://localhost:6379/8}
PROXY=hub-dev-pg
AGENT_FROM_CONTAINER=${HUB_AGENT_FROM_CONTAINER:-http://192.168.65.254:7480}
AGENT_FROM_HOST=${HUB_AGENT_FROM_HOST:-http://127.0.0.1:7480}

say() { printf '%s\n' "$*"; }
alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }

stack_image() {
  docker service inspect "${STACK}_nivaro" -f '{{.Spec.TaskTemplate.ContainerSpec.Image}}' 2>/dev/null |
    sed 's/@.*//'
}

write_env() {
  local src="$STACK_DIR/hub.env"
  [ -f "$src" ] || { say "No $src — is the local Hub stack set up?"; exit 1; }
  mkdir -p "$DEV_DIR/extensions" "$DEV_DIR/uploads"
  # The stack's settings, then what differs for a process on this Mac. Later lines win in the
  # shell, so the overrides come last.
  {
    grep -vE '^(NODE_ENV|PUBLIC_URL|ADMIN_URL|DB_HOST|DB_PORT|REDIS_URL|PORT|NODE_EXTRA_CA_CERTS)=' "$src"
    cat <<EOF
NODE_ENV=development
PORT=$API_PORT
PUBLIC_URL=https://$HOST_NAME:$EDGE_PORT
ADMIN_URL=https://$HOST_NAME:$EDGE_PORT
DB_HOST=127.0.0.1
DB_PORT=$PG_PORT
REDIS_URL=$REDIS
REDIS_CHANNEL_PREFIX=hubdev:
CRON_TICKS=on
NIVARO_DOTENV=off
NIVARO_EXTENSIONS_DIR=$DEV_DIR/extensions
STORAGE_LOCAL_ROOT=$DEV_DIR/uploads
NIVARO_SQLITE_APPS_DIR=$DEV_DIR/uploads/app-db
NODE_EXTRA_CA_CERTS=$CA_PEM
EOF
  } > "$DEV_DIR/env"
  chmod 600 "$DEV_DIR/env"
}

start_proxy() {
  if [ "$(docker inspect -f '{{.State.Running}}' "$PROXY" 2>/dev/null)" = true ]; then return; fi
  docker rm -f "$PROXY" >/dev/null 2>&1 || true
  local image; image=$(stack_image)
  [ -n "$image" ] || { say "Stack service ${STACK}_nivaro not found."; exit 1; }
  # Plain TCP relay to the stack's database, published on loopback only.
  docker run -d --name "$PROXY" --restart unless-stopped \
    --network "${STACK}_internal" -p "127.0.0.1:$PG_PORT:5432" \
    --entrypoint node "$image" -e "
      const net = require('net')
      net.createServer((c) => {
        const s = net.connect(5432, 'db')
        c.pipe(s).pipe(c)
        c.on('error', () => s.destroy()); s.on('error', () => c.destroy())
      }).listen(5432)" >/dev/null
}

copy_uploads_once() {
  [ -f "$DEV_DIR/uploads/.copied" ] && return
  local image; image=$(stack_image)
  docker run --rm --entrypoint sh -v "${STACK}_uploads:/from:ro" -v "$DEV_DIR/uploads:/to" "$image" \
    -c 'cp -a /from/. /to/ 2>/dev/null; true'
  touch "$DEV_DIR/uploads/.copied"
}

write_route() {
  mkdir -p "$EDGE_DYNAMIC"
  cat > "$EDGE_DYNAMIC/hub-dev.yml" <<EOF
# Development Hub (scripts/hub-dev.sh): admin vite on the Mac, which proxies /api to the API.
http:
  routers:
    hub-dev:
      rule: Host(\`$HOST_NAME\`)
      entryPoints: [web]
      service: hub-dev
      tls: {}
  services:
    hub-dev:
      loadBalancer:
        servers:
          - url: http://host.docker.internal:$ADMIN_PORT
EOF
}

# Rewrites every Docker driver whose agent_url is $1 to $2, on the stack's database (no output).
point_agents() {
  local db user c
  db=$(sed -n 's/^DB_DATABASE=//p' "$STACK_DIR/hub.env")
  user=$(sed -n 's/^DB_USER=//p' "$STACK_DIR/hub.env")
  c=$(docker ps -q --filter "name=${STACK}_db" | head -1)
  [ -n "$c" ] && [ -n "$db" ] && [ -n "$user" ] || { say "Could not reach ${STACK}'s database to repoint the agent."; return 0; }
  docker exec "$c" psql -U "$user" -d "$db" -qtAc \
    "update nivaro_hub_drivers set config = jsonb_set(config::jsonb, '{agent_url}', to_jsonb('$2'::text))::text where kind = 'docker' and config::jsonb->>'agent_url' = '$1'" \
    >/dev/null || say "Could not repoint the agent from $1 to $2."
}

start() {
  if alive "$DEV_DIR/api.pid"; then say "Already running."; status; return; fi
  write_env
  start_proxy
  copy_uploads_once
  write_route
  docker service scale "${STACK}_nivaro=0" >/dev/null 2>&1 || true
  point_agents "$AGENT_FROM_CONTAINER" "$AGENT_FROM_HOST"

  (
    set -a; . "$DEV_DIR/env"; set +a
    cd "$ROOT/api"
    nohup npx tsx watch --exclude 'src/scratch/**' src/index.ts > "$DEV_DIR/api.log" 2>&1 &
    echo $! > "$DEV_DIR/api.pid"
  )
  (
    cd "$ROOT/admin"
    NIVARO_API_TARGET="http://127.0.0.1:$API_PORT" VITE_CACHE_DIR="$DEV_DIR/vite-cache" \
      nohup npx vite --port "$ADMIN_PORT" --strictPort --host 127.0.0.1 > "$DEV_DIR/admin.log" 2>&1 &
    echo $! > "$DEV_DIR/admin.pid"
  )

  say "Waiting for the API…"
  for _ in $(seq 1 90); do
    curl -s -o /dev/null "http://127.0.0.1:$API_PORT/api/version" && break
    sleep 2
  done
  status
  say "Open https://$HOST_NAME:$EDGE_PORT"
}

kill_tree() {
  local f=$1
  [ -f "$f" ] || return 0
  local pid; pid=$(cat "$f")
  pkill -P "$pid" 2>/dev/null || true
  kill "$pid" 2>/dev/null || true
  rm -f "$f"
}

stop() {
  kill_tree "$DEV_DIR/api.pid"
  kill_tree "$DEV_DIR/admin.pid"
  # Anything left listening on our two ports is ours (never 3055/3056).
  for p in "$API_PORT" "$ADMIN_PORT"; do
    for pid in $(lsof -tiTCP:"$p" -sTCP:LISTEN 2>/dev/null); do kill "$pid" 2>/dev/null || true; done
  done
  docker rm -f "$PROXY" >/dev/null 2>&1 || true
  rm -f "$EDGE_DYNAMIC/hub-dev.yml"
  point_agents "$AGENT_FROM_HOST" "$AGENT_FROM_CONTAINER"
  docker service scale "${STACK}_nivaro=1" >/dev/null 2>&1 || true
  say "Stopped. ${STACK} Hub scaled back to 1 (https://${STACK}.localhost:$EDGE_PORT)."
}

status() {
  local v
  v=$(curl -s --max-time 3 "http://127.0.0.1:$API_PORT/api/version" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')
  say "api   :$API_PORT   $(alive "$DEV_DIR/api.pid" && echo running || echo stopped)${v:+ ($v)}"
  say "admin :$ADMIN_PORT   $(alive "$DEV_DIR/admin.pid" && echo running || echo stopped)"
  say "db proxy 127.0.0.1:$PG_PORT   $(docker inspect -f '{{.State.Status}}' "$PROXY" 2>/dev/null || echo absent)"
  say "stack Hub replicas: $(docker service inspect "${STACK}_nivaro" -f '{{.Spec.Mode.Replicated.Replicas}}' 2>/dev/null || echo '?')"
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  logs) tail -f "$DEV_DIR/api.log" ;;
  *) say "usage: scripts/hub-dev.sh start|stop|status|logs"; exit 2 ;;
esac
