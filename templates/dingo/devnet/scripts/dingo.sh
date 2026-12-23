# Runs `dingo devnet` with the given state directory, in the foreground.
#
#   sh scripts/dingo.sh <state-dir> [extra dingo devnet flags]
#
# Uses the pinned npm release (`npx @blinklabs/dingo`, Node 22+). Set DINGO_BIN
# to a dingo binary to run that instead, e.g. a local build.
set -eu

DINGO_VERSION="0.100.1"

state_dir=$1
shift

if [ -n "${DINGO_BIN:-}" ]; then
  exec "$DINGO_BIN" devnet --data-dir "$state_dir" "$@"
fi
exec npx --yes "@blinklabs/dingo@$DINGO_VERSION" devnet --data-dir "$state_dir" "$@"
