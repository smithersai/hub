#!/bin/bash
# Test the GUI on this Hub checkout without touching the default Grove home.
set -euo pipefail
cd "$(dirname "$0")"
repo="$(cd ../.. && pwd -P)"
cli="$repo/zig-out/bin/grove"
if [[ $# == 0 ]]; then
    cargo build --locked --features capture
    app="${CARGO_TARGET_DIR:-target}/debug/grove-desktop"
else
    app="$1"
fi
mkdir -p target
export GROVE_HOME="$(mktemp -d "$PWD/target/grove-ui-test.XXXXXXXX")"
trap 'rm -rf "$GROVE_HOME"' EXIT
before="$(shasum -a 256 "$repo/README.md")"
"$cli" branch --repo "$repo" --branch main >/dev/null
GROVE_SMOKE=1 GROVE_CAPTURE="$GROVE_HOME/issue.png" "$app" --repo "$repo"
test -s "$GROVE_HOME/issue.png"
"$cli" tab --repo "$repo" --tab code >/dev/null
"$cli" state --repo "$repo" | python3 -c '
import json, sys
state = json.load(sys.stdin)["data"]
assert state["edited"] and state["content"].startswith("grove\n")
assert state["issues"][0]["title"] == "smoke"
'
test "$(shasum -a 256 "$repo/README.md")" = "$before"
echo "Verified persistence and original README"
