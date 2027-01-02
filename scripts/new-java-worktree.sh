#!/usr/bin/env bash

usage() {
  printf '%s\n' \
    'Usage: new-java-worktree.sh [<Twig creation options>] [--] <path> [<commit>]' \
    '       new-java-worktree.sh --notify <checked-out-path>  # after successful creation' >&2
  return 2
}

trace() {
  if [[ "${JAVA_LSP_WORKTREE_TRACE:-}" == 1 ]]; then
    printf '[java-worktree] %s\n' "$1" >&2
  fi
}

twig_supports() {
  local help option pattern
  # Probe before creation. A failed creation may have already changed Git state.
  help=$(LC_ALL=C git twig new --help 2>&1) && [[ "$help" == *"git twig new"* ]] || return 1
  for option in "$@"; do
    case "$option" in
      --track) pattern='--(\[no-\])?track' ;;
      --no-track) pattern='--(\[no-\]|no-)track' ;;
      *) pattern=$option ;;
    esac
    [[ "$help" =~ (^|[[:space:],])${pattern}([[:space:],=]|$) ]] || return 1
  done
}

notify_checkout() {
  [[ "${JAVA_LSP_WORKTREE_PREWARM:-}" != 0 ]] || return 0
  local destination=$1 script_dir absolute_worktree identity
  if [[ "$destination" != /* ]]; then
    destination="./$destination"
  fi
  # Capture the checkout before returning: the path may be reused before the child runs.
  identity=$(stat -L -f '%d:%i' "$destination" 2>/dev/null) ||
    identity=$(stat -L -c '%d:%i' "$destination" 2>/dev/null) || return 0
  if [[ "${JAVA_LSP_WORKTREE_TRACE:-}" == 1 ]]; then
    (
      script_dir=$(CDPATH= cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P) || exit
      # Preserve any trailing newline in the directory name through command substitution.
      absolute_worktree=$(CDPATH= cd -P -- "$destination" && printf '%s.' "$PWD") || exit
      absolute_worktree=${absolute_worktree%.}
      # Keep Node startup and Git probes below an immediate foreground query on macOS.
      # Probe the policy before launching: a sandbox may deny it. Never retry a sent notice.
      if [[ -x /usr/sbin/taskpolicy ]] && /usr/sbin/taskpolicy -c utility /usr/bin/true 2>/dev/null; then
        exec /usr/sbin/taskpolicy -c utility node "$script_dir/notify-java-worktree.mjs" "$absolute_worktree" "$identity"
      fi
      exec node "$script_dir/notify-java-worktree.mjs" "$absolute_worktree" "$identity"
    ) </dev/null >/dev/null &
  else
    (
      script_dir=$(CDPATH= cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P) || exit
      # Preserve any trailing newline in the directory name through command substitution.
      absolute_worktree=$(CDPATH= cd -P -- "$destination" && printf '%s.' "$PWD") || exit
      absolute_worktree=${absolute_worktree%.}
      # Keep Node startup and Git probes below an immediate foreground query on macOS.
      # Probe the policy before launching: a sandbox may deny it. Never retry a sent notice.
      if [[ -x /usr/sbin/taskpolicy ]] && /usr/sbin/taskpolicy -c utility /usr/bin/true; then
        exec /usr/sbin/taskpolicy -c utility node "$script_dir/notify-java-worktree.mjs" "$absolute_worktree" "$identity"
      fi
      exec node "$script_dir/notify-java-worktree.mjs" "$absolute_worktree" "$identity"
    ) </dev/null >/dev/null 2>&1 &
  fi
}

main() {
  if [[ "${1:-}" == --notify ]]; then
    [[ $# -eq 2 && -n "$2" ]] || { usage; return $?; }
    notify_checkout "$2"
    return 0
  fi

  local mode= no_checkout=0 separated=0
  local options=() creation=(worktree add) args=("$@")
  while (( $# > 0 )); do
    case "$1" in
      -b|-B)
        [[ -z "$mode" && -n "${2:-}" && "$2" != -* ]] || { usage; return $?; }
        mode=$1
        options+=("$1")
        shift 2
        ;;
      -d|--detach)
        [[ -z "$mode" ]] || { usage; return $?; }
        mode=$1
        options+=("$1")
        shift
        ;;
      --no-checkout)
        no_checkout=1
        options+=("$1")
        shift
        ;;
      --track|--no-track|-f|--force|--lock|--reason=*)
        options+=("${1%%=*}")
        shift
        ;;
      --reason)
        [[ $# -ge 2 ]] || { usage; return $?; }
        options+=("$1")
        shift 2
        ;;
      --)
        separated=1
        shift
        break
        ;;
      -*) usage; return $? ;;
      *) break ;;
    esac
  done

  if [[ $# -lt 1 || $# -gt 2 || -z "$1" || ( "$separated" -eq 0 && "${2:-}" == -* && "$2" != - ) ]]; then
    usage
    return $?
  fi

  if twig_supports "${options[@]}"; then
    creation=(twig new)
  fi

  local managed outcome code skip_reason=""
  managed="$(dirname -- "${BASH_SOURCE[0]}")/managed-java-worktree.mjs"
  if [[ "$no_checkout" -ne 0 ]]; then
    skip_reason="no-checkout"
  elif [[ "${JAVA_LSP_WORKTREE_PREWARM:-}" == 0 ]]; then
    skip_reason="prewarm-disabled"
  elif [[ "${JAVA_LSP_WORKTREE_INHERIT:-}" == 0 ]]; then
    skip_reason="inherit-disabled"
  elif [[ ! -f "$managed" ]]; then
    skip_reason="helper-missing"
  elif [[ ! -x /usr/bin/sw_vers && ! ( "${JAVA_LSP_ISOLATED_VALIDATION:-}" == 1 && -n "${JAVA_LSP_TEST_SW_VERS:-}" && -x "${JAVA_LSP_TEST_SW_VERS}" ) ]]; then
    skip_reason="non-macos"
  elif ! command -v node >/dev/null; then
    skip_reason="node-missing"
  elif [[ "${creation[0]}" == twig ]] && ! twig_supports --no-checkout; then
    skip_reason="twig-no-checkout-unsupported"
  fi
  if [[ -z "$skip_reason" ]]; then
    # Only an explicit pre-registration refusal allows a second creator.
    outcome=$(NODE_NO_WARNINGS=1 node "$managed" "${creation[0]}" "${args[@]}")
    code=$?
    [[ "$outcome" == fallback ]] || return "$code"
    trace "fallback: using git ${creation[*]}"
  else
    trace "managed-skipped: $skip_reason"
  fi
  # This wrapper owns the handoff, including when Twig can also prewarm.
  JAVA_LSP_WORKTREE_PREWARM=0 git "${creation[@]}" "${args[@]}" || return $?
  if [[ "$no_checkout" -eq 0 ]]; then
    notify_checkout "$1"
  fi
  return 0
}

main "$@"
