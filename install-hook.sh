#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ilv2_dir="$HOME/Library/Application Support/codex-java-lsp-ilv2"
legacy_dir="$HOME/Library/Application Support/codex-java-lsp-mcp"
if [[ -n "${CODEX_JAVA_LSP_RUNTIME_DIR:-}" ]]; then
  runtime_dir="$CODEX_JAVA_LSP_RUNTIME_DIR"
elif [[ ! -f "$script_dir/package.json" && ! -f "$script_dir/install-runtime.sh" ]]; then
  runtime_dir="$script_dir"
elif [[ -f "$ilv2_dir/state/daemon.env" || -x "$ilv2_dir/run-hook-gate.sh" ]]; then
  runtime_dir="$ilv2_dir"
elif [[ -f "$legacy_dir/state/daemon.env" || -x "$legacy_dir/run-hook-gate.sh" ]]; then
  runtime_dir="$legacy_dir"
else
  runtime_dir="$ilv2_dir"
fi
runtime_dir="${runtime_dir/#\~/$HOME}"
hook="$runtime_dir/run-hook-gate.sh"
quoted_hook="'${hook//\'/\'\\\'\'}'"
command="$quoted_hook"

cat <<JSON
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "matcher": ".*",
        "hooks": [
          {
            "type": "command",
            "command": "$command",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
JSON
