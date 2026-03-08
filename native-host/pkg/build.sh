#!/usr/bin/env bash
# Builds a universal macOS .pkg installer for the Octofetch native host.
# Usage: ./build.sh <extension-id> [version]
#
# Requires: Go, Xcode Command Line Tools (pkgbuild / productbuild)

set -e

EXTENSION_ID="${1:-}"
VERSION="${2:-1.0.0}"

if [ -z "$EXTENSION_ID" ]; then
  echo "Usage: ./build.sh <chrome-extension-id> [version]"
  echo ""
  echo "Get your extension ID from the Chrome Web Store URL after publishing:"
  echo "  https://chrome.google.com/webstore/detail/<name>/<ID>"
  exit 1
fi

cd "$(dirname "$0")/.."  # run from native-host/

echo "── Building universal binary ──────────────────────────────────────────"
GOOS=darwin GOARCH=amd64 go build -o octofetch-host-amd64 .
GOOS=darwin GOARCH=arm64 go build -o octofetch-host-arm64 .
lipo -create -output octofetch-host octofetch-host-amd64 octofetch-host-arm64
rm octofetch-host-amd64 octofetch-host-arm64
echo "Built: $(file octofetch-host)"

echo "── Assembling package root ────────────────────────────────────────────"
PKG_ROOT="$(mktemp -d)/pkg-root"
SCRIPTS_DIR="$(mktemp -d)/scripts"

mkdir -p "$PKG_ROOT/usr/local/bin"
cp octofetch-host "$PKG_ROOT/usr/local/bin/octofetch-host"
chmod +x "$PKG_ROOT/usr/local/bin/octofetch-host"

# Write the postinstall script with the real extension ID baked in
mkdir -p "$SCRIPTS_DIR"
cat > "$SCRIPTS_DIR/postinstall" << SCRIPT
#!/usr/bin/env bash
MANIFEST_DIR="/Library/Google/Chrome/NativeMessagingHosts"
mkdir -p "\$MANIFEST_DIR"
cat > "\$MANIFEST_DIR/com.octofetch.host.json" << EOF
{
  "name": "com.octofetch.host",
  "description": "Octofetch Native Download Host",
  "path": "/usr/local/bin/octofetch-host",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://${EXTENSION_ID}/"
  ]
}
EOF
chmod 644 "\$MANIFEST_DIR/com.octofetch.host.json"
SCRIPT
chmod +x "$SCRIPTS_DIR/postinstall"

echo "── Running pkgbuild ───────────────────────────────────────────────────"
OUT="octofetch-host-${VERSION}.pkg"
pkgbuild \
  --root "$PKG_ROOT" \
  --scripts "$SCRIPTS_DIR" \
  --identifier com.octofetch.host \
  --version "$VERSION" \
  --install-location / \
  "$OUT"

echo ""
echo "Package ready: native-host/$OUT"
echo "Upload this file to your GitHub Release."
