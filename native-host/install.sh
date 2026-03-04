#!/usr/bin/env bash
# Usage: ./install.sh <extension-id>
# Find your extension ID at chrome://extensions (enable Developer mode)

set -e

EXTENSION_ID="${1:-}"
if [ -z "$EXTENSION_ID" ]; then
  echo "Usage: ./install.sh <extension-id>"
  echo ""
  echo "  1. Open chrome://extensions"
  echo "  2. Enable Developer mode (top-right toggle)"
  echo "  3. Load the Octofetch folder with 'Load unpacked'"
  echo "  4. Copy the ID shown under the extension name"
  exit 1
fi

# ── Build ──────────────────────────────────────────────────────────────────────
echo "Building native host..."
go mod tidy
go build -o octofetch-host .

# ── Install binary ─────────────────────────────────────────────────────────────
BIN_DIR="$HOME/.local/bin"
mkdir -p "$BIN_DIR"
cp octofetch-host "$BIN_DIR/octofetch-host"
chmod +x "$BIN_DIR/octofetch-host"
BINARY_PATH="$BIN_DIR/octofetch-host"

# ── Register native messaging manifest ────────────────────────────────────────
if [[ "$OSTYPE" == "darwin"* ]]; then
  MANIFEST_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
else
  MANIFEST_DIR="$HOME/.config/google-chrome/NativeMessagingHosts"
fi
mkdir -p "$MANIFEST_DIR"

cat > "$MANIFEST_DIR/com.octofetch.host.json" << EOF
{
  "name": "com.octofetch.host",
  "description": "Octofetch Native Download Host",
  "path": "$BINARY_PATH",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXTENSION_ID/"
  ]
}
EOF

echo ""
echo "Installed: $BINARY_PATH"
echo "Manifest:  $MANIFEST_DIR/com.octofetch.host.json"
echo ""
echo "Go to chrome://extensions and click the refresh icon on Octofetch."
