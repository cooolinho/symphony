#!/usr/bin/env bash
# Deterministic quality gate for a Laravel app in the current workspace.
# Exit codes: 0 pass, 1 the code must be fixed (output goes to the agent),
# 2 an environment problem, 78 (only with --full) no Laravel app, so the check does not apply.
# The app directory is $SYMPHONY_LARAVEL_APP_PATH; without it, the current directory,
# or the single first-level subdirectory that holds an app (like Symphony's detection).
#
#   laravel.sh          fast gate: Pint on the changed files, static analysis, tests
#   laravel.sh --full   the project's CI: Pint on every file, static analysis, migrations and tests; with
#                       SYMPHONY_CI_DB=mysql against a MySQL database of its own (SYMPHONY_MYSQL_*), dropped afterwards;
#                       with SYMPHONY_CI_PARALLEL=<n> in n processes (php artisan test --parallel, needs paratest)
#                       the fast gate tests in n processes with SYMPHONY_TEST_PARALLEL=<n> (needs paratest, installs nothing)
# A composer "test" script gets the parallel arguments only when it ends in "@php artisan test" (see test_script_plan);
# else it runs unchanged and the output says why the variable is ignored.
set -u
# shellcheck source=checks/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
# Only a script that takes a lock reports it: the project's code never gets the descriptor.
close_lock_report

full=false
[ "${1:-}" = --full ] && full=true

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
  exit "$status"
}
trap finish EXIT
trap 'terminated=true; exit 143' TERM

# Runs a command, shows only the tail of its output when it fails; for tests, the list of failed tests comes last, so
# it survives when the guard shortens the output from the front.
run() {
  local label=$1 out status failed
  shift
  step_begin "$label"
  out=$("$@" 2>&1)
  status=$?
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
load_line "at start"

# 2. Clean tree, 3. everything pushed
require_clean_and_pushed

# 4. PHP syntax of changed files
# base_branch() runs in a subshell, so its environment problem is passed on here.
base=$(base_branch) || { echo "$base"; exit 2; }
git rev-parse -q --verify "refs/remotes/origin/$base^{commit}" >/dev/null 2>&1 ||
  env_problem "the base branch origin/$base does not exist (SYMPHONY_BASE_BRANCH, else origin/HEAD)"
changed=()
while IFS= read -r file; do
  [ -n "$file" ] && changed+=("$file")
done < <(git diff --relative --name-only --diff-filter=ACMR "origin/$base"...HEAD -- '*.php' 2>/dev/null)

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

# 7b. The tests in n processes (php artisan test --parallel, needs paratest): --full with SYMPHONY_CI_PARALLEL=<n>, the
# fast gate with SYMPHONY_TEST_PARALLEL=<n>. Only --full installs a paratest the project requires but the workspace
# lacks (vendor/ installed before it was added), when composer.lock is not tracked, so the tree stays clean. With MySQL
# every process gets a database of its own (<database>_test_<n>), dropped afterwards.
parallel=()
test_plan=""
test_steps=()
if $full; then parallel_var=SYMPHONY_CI_PARALLEL; else parallel_var=SYMPHONY_TEST_PARALLEL; fi
parallel_n=${!parallel_var:-}
if [ -n "$parallel_n" ]; then
  case "$parallel_n" in *[!0-9]* | "") env_problem "$parallel_var must be a number of processes (got '$parallel_n')" ;; esac
  [ "$((10#$parallel_n))" -gt 0 ] || env_problem "$parallel_var must be a number of processes (got '$parallel_n')"
  if $full && [ ! -x vendor/bin/paratest ] && grep -q '"brianium/paratest"' composer.json 2>/dev/null && ! git ls-files --error-unmatch composer.lock >/dev/null 2>&1; then
    run "composer update brianium/paratest" composer update brianium/paratest --no-interaction --no-progress --no-scripts
  fi
  if [ ! -x vendor/bin/paratest ]; then
    echo "$parallel_var is set, but the project has no brianium/paratest: the tests run in one process"
  else
    if has_script test; then
      { IFS= read -r test_plan; while IFS= read -r line; do test_steps+=("$line"); done; } < <(test_script_plan)
    fi
    case "$test_plan" in
      no:*) echo "$parallel_var is ignored: the composer script test ${test_plan#no:}" ;;
      *)
        parallel=(--parallel --processes="$parallel_n")
        $full && parallel+=(--drop-databases)
        parallel_n_used=$((10#$parallel_n))
        echo "tests in $parallel_n parallel processes"
        ;;
    esac
  fi
fi

# 7. Tests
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

echo "all checks passed"
exit 0
