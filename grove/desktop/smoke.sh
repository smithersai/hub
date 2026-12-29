#!/bin/bash
# Test the GUI on this Hub checkout without touching the default Grove home.
set -euo pipefail
cd "$(dirname "$0")"
repo="$(cd ../.. && pwd -P)"
cli="${GROVE_CLI:-$repo/zig-out/bin/grove}"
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
unset GROVE_SMOKE GROVE_PICK GROVE_METER GROVE_COMPACT GROVE_MOUSE_PICK GROVE_GALLERY_SMOKE GROVE_PAGE GROVE_RECOVERY
GROVE_CAPTURE="$GROVE_HOME/gallery.png" GROVE_HOME="$GROVE_HOME/unused" GROVE_GALLERY_SMOKE=1 "$app" --components
test -s "$GROVE_HOME/gallery.png"
test ! -e "$GROVE_HOME/unused"
"$cli" branch --repo "$repo" --branch main >/dev/null
GROVE_CAPTURE="$GROVE_HOME/start.png" "$app"
GROVE_CAPTURE="$GROVE_HOME/compact.png" GROVE_COMPACT=1 "$app"
GROVE_CAPTURE="$GROVE_HOME/mouse.png" GROVE_MOUSE_PICK=1 GROVE_PICK="$repo" "$app"
GROVE_CAPTURE="$GROVE_HOME/summary.png" GROVE_COMPACT=1 GROVE_PICK="$repo" GROVE_RECOVERY=1 GROVE_METER=1 "$app"
for shot in start compact mouse summary; do test -s "$GROVE_HOME/$shot.png"; done
"$cli" state --repo "$repo" | python3 -c '
import json, sys
view = json.load(sys.stdin)["data"]
assert view["dialog"] == "storage"
assert view["storage"]["status"] in ("ready", "unavailable")
assert view["storage"]["disk_bytes"] is None
'
"$cli" dialog --repo "$repo" --dialog '' >/dev/null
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
