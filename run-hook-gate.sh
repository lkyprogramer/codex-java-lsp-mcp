#!/bin/bash
# input: Stable runtime root with the current immutable release symlink.
# output: Replaces this process with the current release's advisory Codex hook, or fails open with {"continue":true}.
# pos: Stable Codex hook target; the hook follows release changes without pointing at mutable dist/.
set -euo pipefail

fail_open() {
  printf '{"continue":true}'
  exit 0
}

SCRIPT_PATH="${BASH_SOURCE[0]}"
case "$SCRIPT_PATH" in
  */*) SCRIPT_DIR="${SCRIPT_PATH%/*}" ;;
  *) SCRIPT_DIR="." ;;
esac
RUNTIME_DIR="$(cd "${SCRIPT_DIR:-/}" 2>/dev/null && pwd || true)"
if [[ -z "$RUNTIME_DIR" ]]; then
  fail_open
fi

CURRENT_DIR="$RUNTIME_DIR/current"
STATE_FILE="$RUNTIME_DIR/state/daemon.env"
CALLER_NODE_BIN="${NODE_BIN:-}"
CALLER_ILV2_NODE_BIN="${ILV2_NODE_BIN:-}"

if [[ -r "$STATE_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$STATE_FILE" >/dev/null 2>&1 || true
fi

NODE_BIN="${CALLER_NODE_BIN:-${NODE_BIN:-${CALLER_ILV2_NODE_BIN:-${ILV2_NODE_BIN:-}}}}"
if [[ -z "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi

if [[ -z "$NODE_BIN" || "$NODE_BIN" != /* || ! -x "$NODE_BIN" ]]; then
  fail_open
fi

if [[ ! -L "$CURRENT_DIR" || ! -f "$CURRENT_DIR/dist/hooks/hook-gate.js" ]]; then
  fail_open
fi

exec "$NODE_BIN" "$CURRENT_DIR/dist/hooks/hook-gate.js"
