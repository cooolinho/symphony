#!/usr/bin/env bash
# Deterministic quality gate for a Laravel app in the current workspace.
# Exit codes: 0 pass, 1 the code must be fixed (output goes to the agent), 2 an environment problem (also: no comparison
# with the base branch), 75 (only the fast gate) another fast gate held the lock, 78 (only with --full) no Laravel app, so
# the check does not apply.
# The app directory is $SYMPHONY_LARAVEL_APP_PATH; without it, the current directory,
# or the single first-level subdirectory that holds an app (like Symphony's detection).
# "Changed" means: against origin/<base>, the base branch being SYMPHONY_BASE_BRANCH, else origin/HEAD.
#
#   laravel.sh          fast gate: Pint on the changed files, static analysis and only the tests the branch touches:
#                       .symphony/checks/quick.sh of the base branch if the repository has one, else every new or changed
#                       *Test.php of the test suites in phpunit.xml, one "php artisan test <file>" call each (several paths
#                       in one call fail with --parallel, and PHPUnit 9 silently reads only the first). The full suite does
#                       not run here, not even after a change to composer.lock or phpunit.xml: it runs in the ci check.
#                       One fast gate runs at a time (lock "quick", see check_lock in lib.sh).
#   laravel.sh --full   the project's CI: Pint on every file, static analysis, migrations and all tests; with
#                       SYMPHONY_CI_DB=mysql against a MySQL database of its own (SYMPHONY_MYSQL_*), dropped afterwards;
#                       with SYMPHONY_CI_PARALLEL=<n> in n processes (php artisan test --parallel, needs paratest).
#                       A composer "test" script gets the parallel arguments only when it ends in "@php artisan test"
#                       (see test_script_plan); else it runs unchanged and the output says why the variable is ignored.
#                       Takes no lock: it runs under the one of repo.sh --lock ci.
#
# quick.sh replaces only the test step. It runs from the repository root with SYMPHONY_BASE_BRANCH,
# SYMPHONY_LARAVEL_APP_PATH (absolute) and SYMPHONY_QUICK_CHECK=1; SYMPHONY_TEST_PARALLEL=<n> is a process count for it
# (this script does not read it). Its exit codes: 0 pass, 78 nothing to test (pass), 2 and 75 as above, else the tests failed.
# shellcheck disable=SC2317 # finish, the run_* functions and drop_ci_databases are called through trap, run and declare -F
set -u
# shellcheck source=checks/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

full=false
[ "${1:-}" = --full ] && full=true
# Only the script that takes the lock reports it. The fast gate closes the descriptor once it has the lock (below), so
# the project's code never gets it.
$full && close_lock_report

# The failed tests of PHPUnit/Pest output, one per line with the first line of its message: PHPUnit's "1) Class::method"
# (also in parallel runs) and Collision's "FAILED  Class > method". The tail of the output is mostly stack traces.
failed_tests() {
  sed -E 's/\x1b\[[0-9;]*[A-Za-z]//g' | awk '
    /^[0-9]+\) [A-Za-z_\\]/ { name = $0; want = 1; next }
    want && NF { sub(/^[ \t]+/, ""); print name " — " substr($0, 1, 200); want = 0; next }
    /^ *(FAILED|ERROR) +[A-Za-z_\\]/ { sub(/^ +/, ""); print substr($0, 1, 300) }
  ' | head -n 30
}

# One line per step (name, duration, result) and the host load, printed last by the EXIT trap, so they survive when the guard
# shortens the output from the front, also after a failing step and on a timeout (SIGTERM). Only once the steps began.
report=false
terminated=false
steps=()
step_name=""
step_start=0

duration() {
  if [ "$1" -ge 60 ]; then printf '%dm %ds' "$(($1 / 60))" "$(($1 % 60))"; else printf '%ds' "$1"; fi
}

load_line() {
  local load cpus
  load=$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null) || load=""
  cpus=$(nproc 2>/dev/null) || cpus=""
  echo "host load $1 (1/5/15 min): ${load:-unknown}, ${cpus:-unknown} CPUs"
}

step_begin() { step_name=$1; step_start=$SECONDS; }
step_end() {
  steps+=("  $step_name  $(duration $((SECONDS - step_start)))  $1")
  step_name=""
}

finish() {
  local status=$? line
  trap - EXIT TERM
  if $report; then
    if [ -n "$step_name" ]; then
      if $terminated; then step_end "timed out (aborted)"; else step_end failed; fi
    fi
    load_line "at end"
    echo "steps:"
    for line in ${steps[@]+"${steps[@]}"}; do echo "$line"; done
  fi
  if declare -F drop_ci_databases >/dev/null; then drop_ci_databases; fi
  [ -n "$work" ] && rm -rf "$work"
  exit "$status"
}
work=""
trap finish EXIT
trap 'terminated=true; exit 143' TERM

if ! $full && [ -n "${SYMPHONY_QUICK_CHECK:-}" ]; then
  env_problem ".symphony/checks/quick.sh may call laravel.sh only with --full (the fast gate would call quick.sh again)"
fi

# Runs a command, shows only the tail of its output when it fails; for tests, the list of failed tests comes last, so
# it survives when the guard shortens the output from the front. With check_codes=true the command is a check script of
# the repository: 78 passes as skipped, 2 and 75 end this check with the same code.
check_codes=false
run() {
  local label=$1 out status failed
  shift
  step_begin "$label"
  out=$("$@" 2>&1)
  status=$?
  if $check_codes; then
    case "$status" in
      78) step_end "skipped (exit 78)"; return ;;
      2 | "$BUSY_EXIT") printf '%s\n' "$out" | tail -c 4000; exit "$status" ;;
    esac
  fi
  if [ "$status" -ne 0 ]; then
    echo "$label failed (exit $status):"
    printf '%s\n' "$out" | tail -c 4000
    failed=$(printf '%s\n' "$out" | failed_tests)
    if [ -n "$failed" ]; then
      printf '\nFailed tests:\n%s\n' "$failed"
    fi
    exit 1
  fi
  step_end ok
}

cd "${SYMPHONY_LARAVEL_APP_PATH:-.}" 2>/dev/null || env_problem "cannot enter ${SYMPHONY_LARAVEL_APP_PATH}"

if [ -z "${SYMPHONY_LARAVEL_APP_PATH:-}" ] && [ ! -f artisan ]; then
  apps=()
  for dir in */; do
    case "$dir" in vendor/ | node_modules/) continue ;; esac
    [ -f "${dir}artisan" ] && [ -f "${dir}composer.json" ] && apps+=("${dir%/}")
  done
  if [ "${#apps[@]}" -eq 1 ]; then
    cd "${apps[0]}" || env_problem "cannot enter ${apps[0]}"
  elif [ "${#apps[@]}" -gt 1 ]; then
    env_problem "several Laravel apps (${apps[*]}); set SYMPHONY_LARAVEL_APP_PATH to the one to check"
  fi
fi

if [ ! -f artisan ]; then
  $full && skip "no Laravel app; nothing to check"
  echo "no Laravel app; nothing to check"
  exit 0
fi

command -v php >/dev/null 2>&1 || env_problem "php not found"
[ -f vendor/autoload.php ] || env_problem "vendor/ is missing or broken (run composer install)"

report=true
work=$(mktemp -d) || env_problem "cannot create a temporary directory"
load_line "at start"

# 2. Clean tree, 3. everything pushed; then one fast gate at a time
require_clean_and_pushed
$full || check_lock quick
close_lock_report

# The base branch everything "changed" is compared with. base_branch runs in a subshell: its message is in $base.
base=$(base_branch) || { printf '%s\n' "$base"; exit 2; }
git rev-parse -q --verify "refs/remotes/origin/$base^{commit}" >/dev/null || env_problem "cannot compare with origin/$base: no such branch"

# Writes the names of the files changed against the base branch, relative to the app and NUL-separated, to a file. A
# comparison that fails is an environment problem: an empty list would pass without a test.
changed_files() {
  local list=$1
  shift
  git diff --relative --name-only -z "$@" > "$list" 2> "$work/diff.err" ||
    env_problem "cannot compare with origin/$base: $(head -n 5 "$work/diff.err")"
}

# 4. PHP syntax of changed files
changed=()
changed_files "$work/changed" --diff-filter=ACMR "origin/$base...HEAD" -- '*.php'
while IFS= read -r -d '' file; do changed+=("$file"); done < "$work/changed"

syntax_errors=""
step_begin "php -l"
for file in ${changed[@]+"${changed[@]}"}; do
  out=$(php -l "$file" 2>&1) || syntax_errors+="$out"$'\n'
done
if [ -n "$syntax_errors" ]; then
  echo "PHP syntax errors:"
  printf '%s' "$syntax_errors" | head -n 30
  exit 1
fi
step_end ok

# Composer scripts are read from `composer run-script --list`: one "  name  description" line per script
# defined in composer.json on stdout (the "scripts:" heading goes to stderr). Composer has no --raw here.
scripts=""
if [ -f composer.json ] && command -v composer >/dev/null 2>&1; then
  listing=$(composer run-script --list --no-ansi 2>/dev/null) || env_problem "composer run-script --list failed"
  scripts=$(printf '%s\n' "$listing" | awk 'NF {print $1}')
fi
has_script() { printf '%s\n' "$scripts" | grep -qx "$1"; }

# 5. Style (--full: every file, like CI)
if has_script lint; then
  run "composer lint" composer run-script lint
elif [ -x vendor/bin/pint ] && $full; then
  run "pint" vendor/bin/pint --test
elif [ -x vendor/bin/pint ] && [ ${#changed[@]} -gt 0 ]; then
  run "pint" vendor/bin/pint --test "${changed[@]}"
fi

# 6. Static analysis
if has_script analyse; then
  run "composer analyse" composer run-script analyse
elif [ -f phpstan.neon ] || [ -f phpstan.neon.dist ]; then
  [ -x vendor/bin/phpstan ] || env_problem "phpstan is configured but vendor/bin/phpstan is missing"
  run "phpstan" vendor/bin/phpstan analyse --no-progress
fi

# 7a. --full with SYMPHONY_CI_DB=mysql: the tests run against a MySQL database of their own, migrated first like in CI.
# The process environment beats both .env and the <env> entries of phpunit.xml (without force="true").
if $full && [ "${SYMPHONY_CI_DB:-}" = mysql ]; then
  command -v mysql >/dev/null 2>&1 || env_problem "SYMPHONY_CI_DB=mysql needs the mysql client"
  [ -n "${SYMPHONY_MYSQL_USER:-}" ] || env_problem "SYMPHONY_CI_DB=mysql needs SYMPHONY_MYSQL_USER"
  ci_db="symphony_$(printf '%s' "${SYMPHONY_WORKSPACE_KEY:-$PWD}" | sha256sum | cut -c1-12)_ci"
  mysql_run() {
    MYSQL_PWD="${SYMPHONY_MYSQL_PASSWORD:-}" mysql --host="${SYMPHONY_MYSQL_HOST:-127.0.0.1}" --port="${SYMPHONY_MYSQL_PORT:-3306}" \
      --user="$SYMPHONY_MYSQL_USER" --execute="$1" 2>&1
  }
  out=$(mysql_run "DROP DATABASE IF EXISTS \`$ci_db\`; CREATE DATABASE \`$ci_db\`") ||
    env_problem "cannot create the MySQL database $ci_db on ${SYMPHONY_MYSQL_HOST:-127.0.0.1}: $out"
  # Drops the database and those of parallel test processes (<database>_test_<n>): --drop-databases skips them when
  # tests fail.
  drop_ci_databases() {
    local db
    for db in "$ci_db" $(mysql_run "SHOW DATABASES LIKE '${ci_db//_/\\_}\\_test\\_%'" | tail -n +2); do
      mysql_run "DROP DATABASE IF EXISTS \`$db\`" >/dev/null || true
    done
  }
  export DB_CONNECTION=mysql DB_HOST="${SYMPHONY_MYSQL_HOST:-127.0.0.1}" DB_PORT="${SYMPHONY_MYSQL_PORT:-3306}" \
    DB_DATABASE="$ci_db" DB_USERNAME="$SYMPHONY_MYSQL_USER" DB_PASSWORD="${SYMPHONY_MYSQL_PASSWORD:-}" DB_URL=
  echo "tests against MySQL database $ci_db"
  run "php artisan config:clear" php artisan config:clear
  run "php artisan migrate" php artisan migrate --force --no-interaction
fi

# How the composer script "test" can get --parallel: "composer" (composer run-script test -- <arguments>), "direct"
# (then one "artisan ..." line per step, run with php here) or "no:<reason>". Composer appends the arguments to every
# step not marked @no_additional_args, so Laravel's default script (config:clear, then artisan test) is run step by step.
test_script_plan() {
  command -v jq >/dev/null 2>&1 || { echo "no:cannot be read without jq"; return; }
  jq -r '
    def marked: test("(^| )@no_additional_args( |$)");
    def unmarked: [splits(" +") | select(. != "" and . != "@no_additional_args" and . != "@additional_args")] | join(" ");
    def plain: ltrimstr("@") | test("^[A-Za-z0-9_=.,:/+ -]*$");
    def artisan($command): unmarked | plain and test("^@?php artisan " + $command + "( |$)");
    def parallel_itself:
      test("(artisan +test|pest|phpunit|paratest)( |$)") and test("(^| )(--parallel|--processes|-p)([= 0-9]|$)");
    (.scripts.test | if type == "string" then [.] elif type == "array" and all(.[]; type == "string") then . else error("test") end)
    | map(select(ltrimstr("\\") != "Composer\\Config::disableProcessTimeout"))
    | if length == 0 then "no:runs no command"
      elif any(.[]; parallel_itself) then "no:sets the parallelism itself"
      else
        .[:-1] as $before | .[-1] as $last | ($last | unmarked) as $command
        | if ($command | test("^@?php artisan test( |$)") | not) then "no:does not end in @php artisan test"
          elif ($last | marked) then "no:takes no additional arguments (@no_additional_args)"
          elif ($command | plain | not) then "no:uses shell syntax, quotes or variables"
          elif ($command | test(" --( |$)")) then "no:passes arguments after --"
          elif all($before[]; marked) then "composer"
          elif all($before[]; artisan("config:clear")) then "direct", (($before + [$last])[] | unmarked | sub("^@?php "; ""))
          else "no:runs other commands before artisan test"
          end
      end
  ' composer.json 2>/dev/null || echo "no:cannot be read from composer.json"
}

# 7b. --full with SYMPHONY_CI_PARALLEL=<n>: the tests in n processes (php artisan test --parallel, needs paratest). A
# paratest the project requires but the workspace lacks (vendor/ installed before it was added) is installed when
# composer.lock is not tracked, so the tree stays clean. With MySQL every process gets a database of its own
# (<database>_test_<n>), dropped afterwards.
parallel=()
test_plan=""
test_steps=()
parallel_n=${SYMPHONY_CI_PARALLEL:-}
if $full && [ -n "$parallel_n" ]; then
  case "$parallel_n" in *[!0-9]*) env_problem "SYMPHONY_CI_PARALLEL must be a number of processes (got '$parallel_n')" ;; esac
  [ "$((10#$parallel_n))" -gt 0 ] || env_problem "SYMPHONY_CI_PARALLEL must be a number of processes (got '$parallel_n')"
  if [ ! -x vendor/bin/paratest ] && grep -q '"brianium/paratest"' composer.json 2>/dev/null && ! git ls-files --error-unmatch composer.lock >/dev/null 2>&1; then
    run "composer update brianium/paratest" composer update brianium/paratest --no-interaction --no-progress --no-scripts
  fi
  if [ ! -x vendor/bin/paratest ]; then
    echo "SYMPHONY_CI_PARALLEL is set, but the project has no brianium/paratest: the tests run in one process"
  else
    if has_script test; then
      { IFS= read -r test_plan; while IFS= read -r line; do test_steps+=("$line"); done; } < <(test_script_plan)
    fi
    case "$test_plan" in
      no:*) echo "SYMPHONY_CI_PARALLEL is ignored: the composer script test ${test_plan#no:}" ;;
      *)
        parallel=(--parallel --processes="$parallel_n" --drop-databases)
        parallel_n_used=$((10#$parallel_n))
        echo "tests in $parallel_n parallel processes"
        ;;
    esac
  fi
fi

# The entries of the test suites in phpunit.xml, one per line: "<suite number> <directory|file|exclude> <path>". Excludes
# count only for their own suite. Comments are dropped, and so is everything outside <testsuite> (e.g. <source>).
suite_entries() {
  awk '
    { sub(/\r$/, ""); gsub(/\t/, " "); xml = xml $0 " " }
    END {
      while ((from = index(xml, "<!--")) > 0) {
        rest = substr(xml, from + 4)
        to = index(rest, "-->")
        xml = substr(xml, 1, from - 1) (to ? substr(rest, to + 3) : "")
      }
      while (match(xml, /<testsuite[ >]/)) {
        xml = substr(xml, RSTART + RLENGTH)
        to = index(xml, "</testsuite>")
        suite = to ? substr(xml, 1, to - 1) : xml
        n++
        while (match(suite, /<(directory|file|exclude)( ([^>"\047]|"[^"]*"|\047[^\047]*\047)*)?>[^<]*</)) {
          entry = substr(suite, RSTART + 1, RLENGTH - 2)
          suite = substr(suite, RSTART + RLENGTH)
          kind = entry
          sub(/[ >].*/, "", kind)
          sub(/^([^>"\047]|"[^"]*"|\047[^\047]*\047)*>/, "", entry)
          gsub(/^ +| +$/, "", entry)
          if (entry == "") continue
          gsub(/\/+/, "/", entry)
          sub(/^(\.\/)+/, "", entry)
          sub(/\/$/, "", entry)
          print n, kind, (entry == "" ? "." : entry)
        }
      }
    }
  ' "$1"
}

# Whether the pattern names the path or a directory above it. Like in PHPUnit, * stays inside one path segment
# (modules/*/tests) and ** stands for any number of them.
covers_path() {
  local pattern=$1 path=$2 segment rest=""
  [ -n "$pattern" ] || return 0
  segment=${pattern%%/*}
  case "$pattern" in */*) rest=${pattern#*/} ;; esac
  if [ "$segment" = '**' ]; then
    while ! covers_path "$rest" "$path"; do
      case "$path" in */*) path=${path#*/} ;; *) return 1 ;; esac
    done
    return 0
  fi
  # shellcheck disable=SC2053 # the segment is a pattern
  [[ -n "$path" && "${path%%/*}" == $segment ]] || return 1
  case "$path" in */*) path=${path#*/} ;; *) path="" ;; esac
  covers_path "$rest" "$path"
}

# Whether a test suite contains the file. Like in PHPUnit, an <exclude> takes files out of the <directory> entries of its
# suite, never one the suite names with <file>, and an <exclude> with a wildcard stands for directories only, not for files.
in_test_suite() {
  local file=$1 path number kind entry in="" out=""
  while read -r number kind entry; do
    path=$file
    if [ "$kind" = exclude ] && [[ "$entry" == *[*?[]* ]]; then
      case "$file" in */*) path=${file%/*} ;; *) continue ;; esac
    fi
    [ "$entry" = . ] || covers_path "$entry" "$path" || continue
    case "$kind" in
      file) return 0 ;;
      exclude) out="$out $number" ;;
      *) in="$in $number" ;;
    esac
  done <<< "$suites"
  for number in $in; do
    case " $out " in *" $number "*) ;; *) return 0 ;; esac
  done
  return 1
}

# Every selected file in a call of its own, all of them, also after a failure; prints only the output of the failed ones.
run_test_files() {
  local file out status failed=()
  for file in "$@"; do
    out=$(php artisan test "$file" 2>&1)
    status=$?
    [ "$status" -eq 0 ] && continue
    failed+=("$file")
    printf '== %s (exit %s)\n%s\n' "$file" "$status" "$out"
  done
  [ "${#failed[@]}" -eq 0 ] && return 0
  printf '%s of %s test file(s) failed:\n' "${#failed[@]}" "$#"
  printf '  %s\n' "${failed[@]}"
  return 1
}

# Whether the class the file is named after is abstract. PHPUnit 9 fails when it is given such a file, though the suite
# passes over it. An abstract helper beside the tests does not count. PHP ignores the case of ASCII letters in class names.
is_abstract_test() {
  LC_ALL=C sed -nE 's/^[[:space:]]*abstract[[:space:]]+class[[:space:]]+([^[:space:]{]+).*/\1/p' "$1" \
    | LC_ALL=C grep -ixF -- "$(basename "$1" .php)" > /dev/null
}

run_quick_script() {
  cd "$(git rev-parse --show-toplevel)" || return 2
  SYMPHONY_BASE_BRANCH="$base" SYMPHONY_LARAVEL_APP_PATH="$app" SYMPHONY_QUICK_CHECK=1 bash "$work/quick.sh"
}

list_files() {
  printf '  %s\n' "${@:1:30}"
  if [ "$#" -gt 30 ]; then echo "  ... and $(($# - 30)) more"; fi
}

# How the tests were chosen, as a step line: it survives in the short output the guard keeps of a passed check.
selection() { step_begin "test selection"; step_end "$1"; }

# 7. Tests
if $full; then
  # A composer script without the arguments decides itself how many processes it uses: name no number.
  tests_run="${parallel_n_used:-1} process(es)"
  if has_script test && [ -z "${parallel_n_used:-}" ]; then tests_run="composer script test"; fi
  echo "tests: $tests_run, database ${DB_CONNECTION:-sqlite}"
  if ! has_script test; then
    run "php artisan test" php artisan test ${parallel[@]+"${parallel[@]}"}
  elif [ "$test_plan" = composer ]; then
    run "composer test" composer run-script test -- "${parallel[@]}"
  elif [ "$test_plan" = direct ]; then
    # Without eval: test_script_plan allows no quotes, variables or globs, so splitting at blanks is what a shell would do.
    last=$((${#test_steps[@]} - 1))
    for i in "${!test_steps[@]}"; do
      read -ra words <<<"${test_steps[$i]}"
      if [ "$i" -lt "$last" ]; then
        run "php ${words[0]} ${words[1]}" php "${words[@]}"
      else
        run "composer test" php "${words[@]}" "${parallel[@]}"
      fi
    done
  else
    run "composer test" composer run-script test
  fi
elif git show "origin/$base:.symphony/checks/quick.sh" > "$work/quick.sh" 2>/dev/null; then
  # The repository's own choice, read from the base branch: a pull request cannot weaken its own gate.
  app=$PWD
  echo "tests: .symphony/checks/quick.sh from origin/$base"
  selection ".symphony/checks/quick.sh from origin/$base"
  check_codes=true
  run ".symphony/checks/quick.sh" run_quick_script
  check_codes=false
else
  suites=""
  # The order in which PHPUnit looks for its configuration.
  for file in phpunit.xml phpunit.dist.xml phpunit.xml.dist; do
    [ -f "$file" ] || continue
    suites=$(suite_entries "$file")
    break
  done
  case "$suites" in *" directory "* | *" file "*) ;; *) suites="1 directory tests" ;; esac
  tests=()
  left_out=()
  for file in ${changed[@]+"${changed[@]}"}; do
    [[ "$file" == *Test.php ]] || continue
    if in_test_suite "$file" && ! is_abstract_test "$file"; then
      tests+=("$file")
    else
      left_out+=("$file")
    fi
  done

  # Files that can affect every test. The full suite is what does not fit into this gate; ci runs it before the merge.
  global=""
  changed_files "$work/global" "origin/$base...HEAD" -- composer.lock phpunit.xml phpunit.dist.xml phpunit.xml.dist tests/TestCase.php tests/Pest.php
  while IFS= read -r -d '' file; do global+="${global:+, }$file"; done < "$work/global"

  if [ "${#tests[@]}" -gt 0 ]; then
    echo "tests: ${#tests[@]} changed test file(s) against origin/$base, one \"php artisan test <file>\" call per file:"
    list_files "${tests[@]}"
    chosen="${#tests[@]} changed test file(s)"
    [ "${#left_out[@]}" -gt 0 ] && chosen+=", ${#left_out[@]} not run"
  elif [ "${#left_out[@]}" -gt 0 ]; then
    echo "tests: none of the ${#left_out[@]} changed test file(s) against origin/$base can run here"
    chosen="none, ${#left_out[@]} changed test file(s) not run"
  else
    echo "tests: none, no test file changed against origin/$base"
    chosen="none (no changed test file)"
  fi
  if [ "${#left_out[@]}" -gt 0 ]; then
    echo "tests: note: ${#left_out[@]} changed *Test.php file(s) not run (outside the test suites of phpunit.xml, or an abstract test class):"
    list_files "${left_out[@]}"
  fi
  if [ -n "$global" ]; then
    echo "tests: note: $global changed against origin/$base: they can affect every test; this gate runs only the selected tests, the full suite runs in the ci check before the merge"
  fi
  selection "$chosen${global:+, global files changed}"
  if [ "${#tests[@]}" -gt 0 ]; then
    run "php artisan config:clear" php artisan config:clear
    run "php artisan test" run_test_files "${tests[@]}"
  fi
fi

echo "all checks passed"
exit 0
