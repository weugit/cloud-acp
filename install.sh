#!/usr/bin/env bash
# One-line macOS / Linux Installer for cloud-acp
# Run:
#   curl -fsSL https://raw.githubusercontent.com/weugit/cloud-acp/main/install.sh | bash
set -euo pipefail

RELEASE_URL="https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz"

echo "=== Installing cloud-acp from GitHub Releases ==="
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 18.18) is required." >&2
  exit 1
fi

npm install -g "$RELEASE_URL"
echo "=== Installed! Launching Visual Browser Login Dashboard ==="
cloud-acp setup
