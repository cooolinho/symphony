# shellcheck shell=bash
# Shared helpers of the check scripts (sourced, not run). Exit codes: 0 pass, 1 the code must be fixed (output goes to
# the agent), 2 an environment problem, 75 busy (a lock was not free in time; Symphony retries later), 78 the check
# does not apply here (it passes as "skipped").

BUSY_EXIT=75

fix() { echo "$*"; exit 1; }
env_problem() { echo "environment: $*"; exit 2; }
skip() { echo "$*"; exit 78; }

# The entry check guard opens descriptor SYMPHONY_CHECK_LOCK_FD (always 3): the line "locked" on it, once, restarts the
# check's time limit, so waiting for a lock does not shorten the run (check_lock).
report_lock() {
  if [ "${SYMPHONY_CHECK_LOCK_FD:-}" = 3 ]; then { echo locked >&3; } 2>/dev/null || true; fi
}

# Closes the descriptor before anything runs that must not restart the time limit.
close_lock_report() {
  if [ "${SYMPHONY_CHECK_LOCK_FD:-}" = 3 ]; then exec 3>&-; fi
  unset SYMPHONY_CHECK_LOCK_FD SYMPHONY_CHECK_WAIT_BUDGET_MS
}

# The working tree is clean and every commit is pushed: a check judges what the pull request contains.
require_clean_and_pushed() {
  command -v git >/dev/null 2>&1 || env_problem "git not found"
  local status unpushed
  status=$(git status --porcelain 2>&1) || env_problem "git status failed: $status"
  if [ -n "$status" ]; then
    echo "working tree is not clean; commit or remove these changes:"
    printf '%s\n' "$status" | head -n 50
    exit 1
  fi
  git fetch -q origin 2>/dev/null || env_problem "git fetch origin failed"
  if ! git rev-parse -q --verify '@{u}' >/dev/null 2>&1; then
    fix "branch has no upstream; push the branch (git push -u origin HEAD)"
  fi
  unpushed=$(git log --oneline '@{u}..HEAD' 2>&1) || env_problem "git log failed: $unpushed"
  if [ -n "$unpushed" ]; then
    echo "unpushed commits; push the branch:"
    printf '%s\n' "$unpushed" | head -n 20
    exit 1
  fi
}

# The branch pull requests go into: SYMPHONY_BASE_BRANCH, else the remote's default branch (origin/HEAD).
base_branch() {
  if [ -n "${SYMPHONY_BASE_BRANCH:-}" ]; then
    printf '%s\n' "$SYMPHONY_BASE_BRANCH"
    return
  fi
  local head
  head=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null) || {
    git remote set-head origin -a >/dev/null 2>&1
    head=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null) || env_problem "cannot determine the default branch (origin/HEAD)"
  }
  printf '%s\n' "${head#origin/}"
}

# Runs one check of this name at a time: takes the lock and keeps it until the process ends. SYMPHONY_CHECK_LOCK_SCOPE:
# repository (default) one per repository, host one per host, host-all one locked check of any name per host. Waits at
# most SYMPHONY_CHECK_LOCK_WAIT_S seconds (default 900), never more than half of SYMPHONY_CHECK_TIMEOUT_MS and never more
# than what is left of SYMPHONY_CHECK_WAIT_BUDGET_MS (the column's waiting time, set by Symphony); then it exits 75 (busy).
# With the lock it calls report_lock; the caller closes that descriptor afterwards (close_lock_report).
# SYMPHONY_CHECK_LOCK_FILE tells child processes which lock is held, so a check inside a check (host-all) does not wait
# for its own parent.
check_lock() {
  local name=$1 locks repository lockfile wait_s left started waited
  command -v flock >/dev/null 2>&1 || env_problem "flock not found"
  locks="${TMPDIR:-/tmp}/symphony-checks"
  mkdir -p "$locks" || env_problem "cannot create $locks"
  case "${SYMPHONY_CHECK_LOCK_SCOPE:-repository}" in
    repository)
      repository=${SYMPHONY_ISSUE_REPOSITORY:-$(basename "$(git rev-parse --show-toplevel)")}
      lockfile="$locks/${repository//\//_}-$name.lock"
      ;;
    host) lockfile="$locks/host-$name.lock" ;;
    host-all) lockfile="$locks/host-all.lock" ;;
    *) env_problem "SYMPHONY_CHECK_LOCK_SCOPE must be repository, host or host-all, not ${SYMPHONY_CHECK_LOCK_SCOPE}" ;;
  esac
  [ "${SYMPHONY_CHECK_LOCK_FILE:-}" = "$lockfile" ] && return 0
  wait_s=${SYMPHONY_CHECK_LOCK_WAIT_S:-900}
  [[ "$wait_s" =~ ^[0-9]+$ ]] || env_problem "SYMPHONY_CHECK_LOCK_WAIT_S must be whole seconds, not $wait_s"
  if [[ "${SYMPHONY_CHECK_TIMEOUT_MS:-}" =~ ^[0-9]+$ ]] && [ "$wait_s" -gt $((SYMPHONY_CHECK_TIMEOUT_MS / 2000)) ]; then
    wait_s=$((SYMPHONY_CHECK_TIMEOUT_MS / 2000))
  fi
  if [[ "${SYMPHONY_CHECK_WAIT_BUDGET_MS:-}" =~ ^[0-9]+$ ]]; then
    # The time spent so far counts against the budget too; one second for rounding.
    left=$((SYMPHONY_CHECK_WAIT_BUDGET_MS / 1000 - SECONDS - 1))
    [ "$left" -lt 0 ] && left=0
    [ "$wait_s" -gt "$left" ] && wait_s=$left
  fi
  # The lock goes with the process: a check killed at its timeout releases it. The descriptor stays open for the
  # commands of the check, so its children (compose, tests) hold the lock until the check ends.
  exec 9>"$lockfile" || env_problem "cannot open $lockfile"
  started=$SECONDS
  if ! flock -w "$wait_s" 9; then
    echo "busy: another \"$name\" check held $lockfile for ${wait_s}s; not run, Symphony retries later"
    exit "$BUSY_EXIT"
  fi
  report_lock
  export SYMPHONY_CHECK_LOCK_FILE="$lockfile"
  waited=$((SECONDS - started))
  if [ "$waited" -gt 0 ]; then echo "== $name: waited ${waited}s for $lockfile"; fi
}
