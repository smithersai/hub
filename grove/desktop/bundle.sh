#!/bin/bash
# Build a locally signed macOS bundle with the native Zig library linked in.
set -euo pipefail
cd "$(dirname "$0")"
if [[ "$#" == 0 ]]; then
    cargo build --locked --release
    binary="${CARGO_TARGET_DIR:-target}/release/grove-desktop"
elif [[ "$#" == 1 && -x "$1" ]]; then
    binary="$1"
else
    echo "usage: ./bundle.sh [path-to-built-grove-desktop]" >&2
    exit 2
fi
mkdir -p target
staging="$(mktemp -d "$PWD/target/bundle.XXXXXXXX")"
trap 'rm -rf "$staging"' EXIT
app="$staging/Grove.app"
icons="$staging/Grove.iconset"
mkdir -p "$app/Contents/Helpers" "$app/Contents/MacOS" "$app/Contents/Resources" "$icons"
cp -c "$binary" "$app/Contents/MacOS/Grove"
install -m 755 "${GROVE_CLI:-../../zig-out/bin/grove}" "$app/Contents/Helpers/grove"
codesign --force --sign - "$app/Contents/Helpers/grove"
install -m 644 Info.plist "$app/Contents/Info.plist"
install -m 644 assets/Newsreader-OFL.txt "$app/Contents/Resources/Newsreader-OFL.txt"
plutil -lint "$app/Contents/Info.plist"
for size in 16 32 128 256 512; do
    sips -z "$size" "$size" assets/apple-touch-icon.png --out "$icons/icon_${size}x${size}.png" >/dev/null
    sips -z "$((2*size))" "$((2*size))" assets/apple-touch-icon.png --out "$icons/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns -o "$app/Contents/Resources/Grove.icns" "$icons"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
if [[ -e target/Grove.app ]]; then
    mv target/Grove.app "$staging/previous.app"
fi
mv "$app" target/Grove.app
echo "Built $PWD/target/Grove.app"
