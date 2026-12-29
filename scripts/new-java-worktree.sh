#!/usr/bin/env bash

usage() {
  printf '%s\n' 'Usage: new-java-worktree.sh [-b <branch> | --detach] [--no-checkout] [--] <path> [<commit>]' >&2
  return 2
}

main() {
  local mode= no_checkout=0 destination twig_help script_dir absolute_worktree identity
  local options=() creation=(worktree add)
  while (( $# > 0 )); do
    case "$1" in
      -b)
        [[ -z "$mode" && -n "${2:-}" && "$2" != -* ]] || { usage; return $?; }
        mode=-b
        options+=(-b "$2")
        shift 2
        ;;
      --detach)
        [[ -z "$mode" ]] || { usage; return $?; }
        mode=--detach
        options+=(--detach)
        shift
        ;;
      --no-checkout)
        no_checkout=1
        options+=(--no-checkout)
        shift
        ;;
      --)
        shift
        break
        ;;
      -*) usage; return $? ;;
      *) break ;;
    esac
  done

  if [[ $# -lt 1 || $# -gt 2 || -z "$1" || ( "${2:-}" == -* && "$2" != - ) ]]; then
    usage
    return $?
  fi
  destination=$1
  shift
  if [[ "$destination" == -* ]]; then
    destination="./$destination"
  fi

  # Probe before creation. A failed creation may have already changed Git state.
  if twig_help=$(LC_ALL=C git twig new --help 2>&1) && [[ "$twig_help" == *"git twig new"* ]] &&
     { [[ "$mode" != -b ]] || [[ "$twig_help" =~ [[:space:]]-b([[:space:]]|$) ]]; } &&
     { [[ "$mode" != --detach ]] || [[ "$twig_help" =~ [[:space:],]--detach([[:space:]]|$) ]]; } &&
     { [[ "$no_checkout" -eq 0 ]] || [[ "$twig_help" =~ [[:space:]]--no-checkout([[:space:]]|$) ]]; }; then
    creation=(twig new)
  fi

  git "${creation[@]}" "${options[@]}" "$destination" "$@" || return $?

  if [[ "$no_checkout" -eq 0 && "${JAVA_LSP_WORKTREE_PREWARM:-}" != 0 ]]; then
    # Capture the checkout before returning: the path may be reused before the child runs.
    identity=$(stat -f '%d:%i' "$destination" 2>/dev/null) ||
      identity=$(stat -c '%d:%i' "$destination" 2>/dev/null) || return 0
    (
      script_dir=$(CDPATH= cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P) || exit
      absolute_worktree=$(CDPATH= cd -P -- "$destination" && pwd -P) || exit
      # Keep Node startup and Git probes below an immediate foreground query on macOS.
      # Probe the policy before launching: a sandbox may deny it. Never retry a sent notice.
      if [[ -x /usr/sbin/taskpolicy ]] && /usr/sbin/taskpolicy -c utility /usr/bin/true; then
        exec /usr/sbin/taskpolicy -c utility node "$script_dir/notify-java-worktree.mjs" "$absolute_worktree" "$identity"
      fi
      exec node "$script_dir/notify-java-worktree.mjs" "$absolute_worktree" "$identity"
    ) </dev/null >/dev/null 2>&1 &
  fi
}

main "$@"
