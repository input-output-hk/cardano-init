# Ephemeral Dingo devnet lifecycle for `just test`.
#
# Starts a throwaway single-node chain with `dingo devnet`, waits until its
# Blockfrost-compatible API serves a forged block and the faucet can pay,
# runs the integration test and any off-chain suite against it, then ALWAYS
# tears it down.
#
# Degrades gracefully when Node 22+ is not available, so CI without it stays
# green: the integration test then runs with no devnet and skips itself.
# CARDANO_INIT_REQUIRE_DEVNET=1 turns every graceful skip into a hard failure,
# so a green end-to-end CI run proves the devnet actually came up.
#
# Invoked via `sh scripts/devnet-test.sh` (no exec bit; see the interface
# contract).
set -eu

API_URL="http://127.0.0.1:3000/api/v0/"
LOG=".dingo-devnet.log"

node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if [ "$node_major" -lt 22 ]; then
  if [ -n "${CARDANO_INIT_REQUIRE_DEVNET:-}" ]; then
    echo "✗ Node 22+ is required to run the Dingo devnet, but CARDANO_INIT_REQUIRE_DEVNET is set."
    exit 1
  fi
  echo "• Node 22+ not found — running the test without a devnet (it will skip)."
  exec node integration.test.mjs
fi

# `dingo devnet` binds these fixed loopback ports (Blockfrost, node-to-node,
# faucet, Mesh, UTxO RPC, health). A persistent `just dev` devnet (or anything else) on
# one of them would either answer instead of the throwaway chain or stop it
# from starting.
busy=$(node -e "
const net = require('node:net');
const ports = [3000, 3001, 3010, 8080, 9090, 12799];
Promise.all(ports.map((port) => new Promise((done) => {
  const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); done(port); });
  s.on('error', () => done(null));
  s.setTimeout(2000, () => { s.destroy(); done(null); });
}))).then((r) => console.log(r.filter(Boolean).join(' ')));
")
if [ -n "$busy" ]; then
  echo "✗ Something is already listening on 127.0.0.1 port(s) $busy, which the devnet needs. Stop it (e.g. a running \`just dev\`) and retry."
  exit 1
fi

run_dir=$(mktemp -d)
DEVNET_PID=""

stop_devnet() {
  [ -n "$DEVNET_PID" ] || return 0
  if kill -0 "-$DEVNET_PID" 2>/dev/null; then
    set -- "-$DEVNET_PID"
  else
    set -- "$DEVNET_PID"
  fi
  kill -TERM "$@" 2>/dev/null || true
  waited=0
  while kill -0 "$@" 2>/dev/null && [ "$waited" -lt 30 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  kill -KILL "$@" 2>/dev/null || true
}

# The exit status: the script's own, or the signal's 128+n.
teardown() {
  status=${1:-$?}
  trap - EXIT INT TERM
  if [ "$status" -ne 0 ]; then
    echo "Recent devnet log:"
    tail -n 80 "$LOG" 2>/dev/null || true
  fi
  echo "Tearing down the ephemeral devnet ..."
  stop_devnet
  rm -rf "$run_dir"
  exit "$status"
}
trap teardown EXIT
trap 'teardown 130' INT
trap 'teardown 143' TERM

echo "Starting an ephemeral Dingo devnet (logs: $LOG) ..."
# Its own process group, so teardown stops npx and the node together. `setsid`
# does this on Linux; job control does it elsewhere (macOS).
if command -v setsid >/dev/null 2>&1; then
  setsid sh scripts/dingo.sh "$run_dir/state" >"$LOG" 2>&1 &
else
  set -m 2>/dev/null
  sh scripts/dingo.sh "$run_dir/state" >"$LOG" 2>&1 &
  set +m
fi
DEVNET_PID=$!

export INDEXER_URL="$API_URL"
DEVNET_FUND_SCRIPT="$(pwd)/scripts/fund.mjs"
export DEVNET_FUND_SCRIPT

# The first run downloads Dingo, so allow for that before the chain starts.
echo "Waiting for the devnet to forge a block (up to 300s) ..."
node -e "
const deadline = Date.now() + 300000;
const probe = async () => {
  try {
    process.kill($DEVNET_PID, 0);
  } catch {
    console.error('✗ The devnet exited before it was ready.');
    process.exit(1);
  }
  try {
    const res = await fetch('${API_URL}blocks/latest', { signal: AbortSignal.timeout(5000) });
    if (res.ok && (await res.json()).height >= 1) process.exit(0);
  } catch {}
  if (Date.now() > deadline) process.exit(1);
  setTimeout(probe, 2000);
};
probe();
" || { echo "✗ Devnet did not become ready."; exit 1; }

# An enterprise address with an all-zero key hash: nobody can spend from it,
# so the probe's ADA never shows up in a test wallet.
echo "Checking the faucet ..."
node scripts/fund.mjs addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t 2000000 >/dev/null \
  || { echo "✗ The devnet faucet could not fund an address."; exit 1; }

node integration.test.mjs

# Run any off-chain or fullstack component's suite against this devnet too. Its
# integration tests pick up INDEXER_URL and DEVNET_FUND_SCRIPT and self-skip
# when no devnet is set.
for component in off-chain protocol; do
  if [ -f "../$component/Justfile" ]; then
    echo "Running $component integration tests against the devnet ..."
    just -f "../$component/Justfile" test
  fi
done
