#!/bin/sh
# Manual Yaci devnet lifecycle — fallback for machines where yaci-cli's
# built-in port check misreports free ports as busy ("Node Port 3001 is
# not available" while nothing listens there), so `yaci-devkit up`
# refuses to start. Starts the same components yaci-cli would — the
# Haskell node, submit-api, Ogmios, yaci-store (n2c) — plus a small
# admin shim (scripts/admin-shim.mjs) for the tip/faucet endpoints the
# test seam probes.
#
# Usage: sh scripts/manual-devnet.sh start|stop
# State: .manual-devnet.pids (component PIDs), logs in .manual-devnet.log.
# The chain is ephemeral: genesis times are rewritten to now and the
# node DB is wiped on every start.
set -eu

cd "$(dirname "$0")/.."
YACI_HOME="${YACI_HOME:-$HOME/.yaci-cli}"
CLUSTER="$YACI_HOME/local-clusters/default"
CLI="$YACI_HOME/cardano-node/bin/cardano-cli"
PIDS_FILE=".manual-devnet.pids"
LOG=".manual-devnet.log"
STORE_RUN=".store-run"

start() {
  # yaci-devkit's wrapper mkdirs $HOME/.yaci-cli non-recursively and
  # dies when the parent is a dangling symlink / missing (cold start
  # on a fresh VM); make sure the home exists first.
  mkdir -p "$YACI_HOME" 2>/dev/null || true
  if [ ! -f "$CLUSTER/cluster-info.json" ]; then
    echo "Creating devnet cluster (yaci-devkit create-node) ..."
    timeout 240 yaci-devkit create-node -o </dev/null >>"$LOG" 2>&1 || true
  fi
  if [ ! -f "$CLUSTER/cluster-info.json" ]; then
    echo "✗ No devnet cluster at $CLUSTER — create one with: yaci-devkit create-node -o" >&2
    exit 1
  fi
  if [ ! -x "$CLI" ]; then
    echo "✗ cardano-cli not found at $CLI — run: yaci-devkit download -c node" >&2
    exit 1
  fi

  # Fresh chain: genesis template times go stale (KES), so rewrite to now.
  python3 - "$CLUSTER" <<'PY'
import datetime, json, pathlib, sys, time
g = pathlib.Path(sys.argv[1]) / "node" / "genesis"
now = int(time.time())
b = json.loads((g / "byron-genesis.json").read_text()); b["startTime"] = now
(g / "byron-genesis.json").write_text(json.dumps(b))
s = json.loads((g / "shelley-genesis.json").read_text())
s["systemStart"] = datetime.datetime.utcfromtimestamp(now).strftime("%Y-%m-%dT%H:%M:%SZ")
(g / "shelley-genesis.json").write_text(json.dumps(s))
PY
  rm -rf "$CLUSTER/node/db" "$CLUSTER/node/node.sock"
  : >"$PIDS_FILE"

  echo "Starting cardano-node ..."
  (cd "$CLUSTER/node" && nohup ./node.sh >>"$OLDPWD/$LOG" 2>&1 & echo $! >>"$OLDPWD/$PIDS_FILE")
  i=0
  while [ ! -S "$CLUSTER/node/node.sock" ] && [ "$i" -lt 60 ]; do sleep 2; i=$((i + 1)); done
  [ -S "$CLUSTER/node/node.sock" ] || { echo "✗ node socket did not appear" >&2; exit 1; }

  echo "Starting submit-api + ogmios ..."
  (cd "$CLUSTER" && nohup ./submit-api.sh >>"$OLDPWD/$LOG" 2>&1 & echo $! >>"$OLDPWD/$PIDS_FILE")
  (cd "$CLUSTER" && nohup ./ogmios.sh >>"$OLDPWD/$LOG" 2>&1 & echo $! >>"$OLDPWD/$PIDS_FILE")

  echo "Starting yaci-store (n2c) ..."
  if [ ! -x "$STORE_RUN/app/yaci-store" ]; then
    mkdir -p "$STORE_RUN/app"
    # yaci-cli extracts the store download to a bare binary; a fresh
    # download may instead sit there as the zip. Accept both.
    if [ -x "$YACI_HOME/components/store/yaci-store-n2c" ]; then
      cp "$YACI_HOME/components/store/yaci-store-n2c" "$STORE_RUN/app/yaci-store"
    elif [ -f "$YACI_HOME/components/store/yaci-store-n2c.zip" ]; then
      unzip -q -o "$YACI_HOME/components/store/yaci-store-n2c.zip" -d "$STORE_RUN/app"
      inner=$(find "$STORE_RUN/app" -maxdepth 2 -name yaci-store -type f | head -n 1)
      [ -n "$inner" ] && [ "$inner" != "$STORE_RUN/app/yaci-store" ] && cp "$inner" "$STORE_RUN/app/yaci-store" || true
    else
      echo "✗ yaci-store not found under $YACI_HOME/components/store — run: yaci-devkit download -c store" >&2
      exit 1
    fi
    chmod +x "$STORE_RUN/app/yaci-store"
  fi
  mkdir -p "$STORE_RUN/config"
  cat >"$STORE_RUN/config/application.properties" <<EOF
store.cardano.host=localhost
store.cardano.port=3001
store.cardano.protocol-magic=42
store.cardano.n2c-node-socket-path=$CLUSTER/node/node.sock
store.cardano.byron-genesis-file=$CLUSTER/node/genesis/byron-genesis.json
store.cardano.shelley-genesis-file=$CLUSTER/node/genesis/shelley-genesis.json
store.cardano.alonzo-genesis-file=$CLUSTER/node/genesis/alonzo-genesis.json
store.cardano.conway-genesis-file=$CLUSTER/node/genesis/conway-genesis.json
store.cardano.submit-api-url=http://localhost:8090/api/submit/tx
store.cardano.ogmios-url=http://localhost:1337
spring.datasource.url=jdbc:h2:mem:mydb
spring.datasource.username=sa
spring.datasource.password=sa
spring.h2.console.enabled=true
store.epoch-aggr.enabled=false
store.epoch-aggr.api-enabled=true
store.epoch-aggr.epoch-calculation-interval=14400
store.epoch-aggr.epoch-calculation-enabled=false
store.account.enabled=true
store.account.api-enabled=true
store.account.balance-aggregation-enabled=true
store.executor.enable-parallel-processing=true
store.executor.blocks-batch-size=100
store.executor.blocks-partition-size=10
store.executor.use-virtual-thread-for-batch-processing=true
store.executor.use-virtual-thread-for-event-processing=true
store.auto-index-management=true
management.endpoints.web.exposure.include=health,info,prometheus
management.endpoint.health.show-details=always
logging.file.name=./logs/yaci-store.log
server.port=8080
spring.threads.virtual.enabled=true
EOF
  # -Djava.net.preferIPv4Stack=true: without it the store's Netty client
  # connects via an IPv6-mapped address on some VMs and the channel
  # closes immediately (node never sees the connection).
  (cd "$STORE_RUN" && STORE_CARDANO_N2C_ERA=Conway STORE_CARDANO_PROTOCOL_MAGIC=42 \
    nohup ./app/yaci-store -Djava.net.preferIPv4Stack=true >>"$OLDPWD/$LOG" 2>&1 & echo $! >>"$OLDPWD/$PIDS_FILE")

  echo "Starting admin shim (:10000) ..."
  YACI_CLUSTER="$CLUSTER" CARDANO_CLI="$CLI" \
    nohup node scripts/admin-shim.mjs >>"$LOG" 2>&1 &
  echo $! >>"$PIDS_FILE"
  echo "Manual devnet components started (pids in $PIDS_FILE)."
}

stop() {
  [ -f "$PIDS_FILE" ] || return 0
  # Kill children first (node.sh wraps cardano-node), then the wrappers.
  for pid in $(cat "$PIDS_FILE"); do
    pkill -TERM -P "$pid" 2>/dev/null || true
  done
  for pid in $(cat "$PIDS_FILE"); do
    kill -TERM "$pid" 2>/dev/null || true
  done
  sleep 3
  for pid in $(cat "$PIDS_FILE"); do
    pkill -KILL -P "$pid" 2>/dev/null || true
    kill -KILL "$pid" 2>/dev/null || true
  done
  rm -f "$PIDS_FILE"
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  *) echo "usage: sh scripts/manual-devnet.sh start|stop" >&2; exit 2 ;;
esac
