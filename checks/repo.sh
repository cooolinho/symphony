#!/usr/bin/env bash
# Runs a repository's own check: `.symphony/checks/<name>.sh`, read from the base branch, so a pull request cannot
# weaken the check of its own merge (a changed script applies once it is merged). Without that script it runs the
# fallback command after `--`, without one it is skipped (exit 78).
#
#   repo.sh [--lock] <name> [-- fallback command…]
#
# --lock runs one check of this name per repository at a time (fixed compose projects, ports and networks);
# SYMPHONY_CHECK_LOCK_SCOPE=host makes it one per host, across repositories, and host-all one locked check of any
# name per host (ci and prod-smoke share the lock), for a host whose CPUs one CI run fills. It waits at most
# SYMPHONY_CHECK_LOCK_WAIT_S seconds (default 900), never more than half of the check's SYMPHONY_CHECK_TIMEOUT_MS and
# never more than what is left of SYMPHONY_CHECK_WAIT_BUDGET_MS (the column's waiting time, set by Symphony); when the
# wait ends without the lock it exits 75 (busy: Symphony retries later). Once it holds the lock, it says so to Symphony,
# which then starts the check's time limit anew: the run keeps its full time. Run by hand, neither variable applies.
# With SYMPHONY_CI_DOCKER_HOST (compose profile "ci") it sets DOCKER_HOST, DOCKER_TLS_VERIFY and DOCKER_CERT_PATH for
# the script, plus SYMPHONY_DOCKER_HOST_IP, the address of ports the daemon publishes. Agents never get these.
set -u
# shellcheck source=checks/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

lock=false
if [ "${1:-}" = --lock ]; then
  lock=true
  shift
fi
name=${1:-}
[ -n "$name" ] || env_problem "usage: repo.sh [--lock] <name> [-- fallback command]"
shift
[ "${1:-}" = -- ] && shift

require_clean_and_pushed
base=$(base_branch)
git fetch -q origin "$base" 2>/dev/null || env_problem "git fetch origin $base failed"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if git show "origin/$base:.symphony/checks/$name.sh" > "$work/check.sh" 2>/dev/null; then
  command=(bash "$work/check.sh")
  echo "== $name: .symphony/checks/$name.sh from origin/$base"
elif [ "$#" -gt 0 ]; then
  command=("$@")
else
  skip "$name: no .symphony/checks/$name.sh on origin/$base; skipped"
fi

if [ -n "${SYMPHONY_CI_DOCKER_HOST:-}" ]; then
  export DOCKER_HOST="$SYMPHONY_CI_DOCKER_HOST"
  if [ -n "${SYMPHONY_CI_DOCKER_CERT_PATH:-}" ]; then
    export DOCKER_TLS_VERIFY=1 DOCKER_CERT_PATH="$SYMPHONY_CI_DOCKER_CERT_PATH"
  fi
  case "$DOCKER_HOST" in
    tcp://*)
      daemon=${DOCKER_HOST#tcp://}
      daemon=${daemon%%:*}
      ip=$(getent ahostsv4 "$daemon" 2>/dev/null | awk 'NR == 1 { print $1 }')
      [ -n "$ip" ] || env_problem "cannot resolve the Docker daemon host $daemon"
      export SYMPHONY_DOCKER_HOST_IP="$ip"
      ;;
    *) export SYMPHONY_DOCKER_HOST_IP=127.0.0.1 ;;
  esac
fi

if $lock; then check_lock "$name"; fi
close_lock_report
"${command[@]}"
