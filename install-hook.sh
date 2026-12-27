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

default_config_path="${CODEX_HOME:-$HOME/.codex}/hooks.json"
config_path="$default_config_path"
mode=""

usage() {
  cat <<EOF
Usage: $(basename "$0") [--print | --check | --write | --uninstall] [--config <path>]
       $(basename "$0") --help

Manage the Codex UserPromptSubmit advisory hook for codex-java-lsp.
With no mode flag, prints the hook JSON snippet to stdout (same as --print).

Flags:
  --print          Print the UserPromptSubmit hook JSON to stdout (default).
  --check          Verify the hook is configured in the target hooks file (exit 0 if present, 1 if missing).
  --write          Idempotently merge the hook into the target hooks file without clobbering other hooks.
  --uninstall      Idempotently remove the hook from the target hooks file without clobbering other hooks.
  --config <path>  Target Codex hooks JSON file (default: \${CODEX_HOME:-\$HOME/.codex}/hooks.json).
  --help, -h       Show this help message and exit 0.

Default target config file:
  $default_config_path

Resolved hook runner:
  $hook
EOF
}

set_mode() {
  local next_mode="$1"
  if [[ -n "$mode" && "$mode" != "$next_mode" ]]; then
    echo "Flags --print, --check, --write, and --uninstall are mutually exclusive." >&2
    usage >&2
    exit 2
  fi
  mode="$next_mode"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h)
      usage
      exit 0
      ;;
    --print)
      set_mode "print"
      shift
      ;;
    --check)
      set_mode "check"
      shift
      ;;
    --write)
      set_mode "write"
      shift
      ;;
    --uninstall)
      set_mode "uninstall"
      shift
      ;;
    --config)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "--config requires a file path." >&2
        usage >&2
        exit 2
      fi
      config_path="$2"
      shift 2
      ;;
    --config=*)
      config_path="${1#--config=}"
      if [[ -z "$config_path" ]]; then
        echo "--config requires a file path." >&2
        usage >&2
        exit 2
      fi
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

config_path="${config_path/#\~/$HOME}"
if [[ -z "$mode" ]]; then
  mode="print"
fi

if [[ "$mode" == "print" ]]; then
  escaped_command="${command//\\/\\\\}"
  escaped_command="${escaped_command//\"/\\\"}"
  cat <<JSON
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "matcher": ".*",
        "hooks": [
          {
            "type": "command",
            "command": "$escaped_command",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
JSON
  exit 0
fi

resolve_node_bin() {
  local state_file="$runtime_dir/state/daemon.env"
  local caller_node="${NODE_BIN:-}"
  local caller_ilv2="${ILV2_NODE_BIN:-}"
  if [[ -r "$state_file" ]]; then
    # shellcheck disable=SC1090
    source "$state_file" >/dev/null 2>&1 || true
  fi
  local resolved="${caller_node:-${NODE_BIN:-${caller_ilv2:-${ILV2_NODE_BIN:-}}}}"
  if [[ -z "$resolved" ]]; then
    resolved="$(command -v node 2>/dev/null || true)"
  fi
  if [[ -z "$resolved" || ! -x "$resolved" ]]; then
    echo "node is required for --$mode." >&2
    exit 1
  fi
  printf '%s' "$resolved"
}

node_bin="$(resolve_node_bin)"

# Installed entrypoints follow current. A checkout can also run before its first build.
atomic_module="$script_dir/current/dist/atomic-file.js"
node_args=(--input-type=module)
if [[ -f "$script_dir/dist/atomic-file.js" ]]; then
  atomic_module="$script_dir/dist/atomic-file.js"
elif [[ -f "$script_dir/src/atomic-file.ts" && "$mode" != "check" ]]; then
  atomic_module="$script_dir/src/atomic-file.ts"
  node_args+=(--experimental-strip-types)
fi

"$node_bin" "${node_args[@]}" -e '
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [mode, configPath, expectedCommand, atomicModule] = process.argv.slice(1);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function readConfig(allowMissing) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      if (allowMissing) return { exists: false, data: {} };
      fail(`MISSING: Codex hooks file does not exist: ${configPath}`);
    }
    fail(`Failed to read ${configPath}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    fail(`Invalid JSON in ${configPath}: ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    fail(`Invalid hooks config in ${configPath}: root must be a JSON object.`);
  }
  if (parsed.hooks !== undefined && !isPlainObject(parsed.hooks)) {
    fail(`Invalid hooks config in ${configPath}: "hooks" must be a JSON object.`);
  }
  if (parsed.hooks && parsed.hooks.UserPromptSubmit !== undefined && !Array.isArray(parsed.hooks.UserPromptSubmit)) {
    fail(`Invalid hooks config in ${configPath}: "hooks.UserPromptSubmit" must be an array.`);
  }
  return { exists: true, data: parsed };
}

function isTargetHook(item) {
  return isPlainObject(item) && item.type === "command" && item.command === expectedCommand;
}

function hasTargetHook(data) {
  const entries = data.hooks && Array.isArray(data.hooks.UserPromptSubmit) ? data.hooks.UserPromptSubmit : [];
  for (const entry of entries) {
    if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) continue;
    if (entry.hooks.some(isTargetHook)) return true;
  }
  return false;
}

async function writeConfig(data) {
  try {
    const { writeFileAtomicSync } = await import(pathToFileURL(atomicModule));
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    const permissions = fs.statSync(configPath, { throwIfNoEntry: false })?.mode ?? 0o600;
    writeFileAtomicSync(configPath, `${JSON.stringify(data, null, 2)}\n`, permissions & 0o777);
  } catch (err) {
    fail(`Failed to write ${configPath}: ${err.message}`);
  }
}

if (mode === "check") {
  const { data } = readConfig(false);
  if (hasTargetHook(data)) {
    process.stdout.write(`OK: codex-java-lsp UserPromptSubmit hook is configured in ${configPath}\n`);
    process.exit(0);
  }
  fail(`MISSING: codex-java-lsp UserPromptSubmit hook is not configured in ${configPath}`);
}

if (mode === "write") {
  const { data } = readConfig(true);
  if (hasTargetHook(data)) {
    process.stdout.write(`OK: codex-java-lsp UserPromptSubmit hook is already configured in ${configPath}\n`);
    process.exit(0);
  }
  if (!data.hooks) data.hooks = {};
  if (!data.hooks.UserPromptSubmit) data.hooks.UserPromptSubmit = [];
  data.hooks.UserPromptSubmit.push({
    matcher: ".*",
    hooks: [
      {
        type: "command",
        command: expectedCommand,
        timeout: 5
      }
    ]
  });
  await writeConfig(data);
  process.stdout.write(`WROTE: codex-java-lsp UserPromptSubmit hook to ${configPath}\n`);
  process.exit(0);
}

if (mode === "uninstall") {
  const { exists, data } = readConfig(true);
  if (!exists || !hasTargetHook(data)) {
    process.stdout.write(`OK: codex-java-lsp UserPromptSubmit hook is not present in ${configPath}\n`);
    process.exit(0);
  }
  const nextEntries = [];
  for (const entry of data.hooks.UserPromptSubmit) {
    if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) {
      nextEntries.push(entry);
      continue;
    }
    const filtered = entry.hooks.filter(item => !isTargetHook(item));
    if (filtered.length > 0) {
      nextEntries.push({ ...entry, hooks: filtered });
    }
  }
  if (nextEntries.length > 0) {
    data.hooks.UserPromptSubmit = nextEntries;
  } else {
    delete data.hooks.UserPromptSubmit;
  }
  await writeConfig(data);
  process.stdout.write(`REMOVED: codex-java-lsp UserPromptSubmit hook from ${configPath}\n`);
  process.exit(0);
}

fail(`Unsupported mode: ${mode}`, 2);
' "$mode" "$config_path" "$command" "$atomic_module"
