#!/usr/bin/env bash
# PocketAgents — cloud (host=node) one-command install.
#
# Builds and starts the Docker container that runs the PocketAgents runtime
# on loopback only (127.0.0.1:5050, zero inbound network exposure).
#
#   ./scripts/cloud-install.sh
#
# Delegates to scripts/install.sh --cloud.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec "$REPO_ROOT/scripts/install.sh" --cloud "$@"
