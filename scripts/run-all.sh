#!/usr/bin/env bash
# Round-the-clock test runner: server unit + integration (e2e) tests, frontend
# unit tests + typecheck, and a smoke test of the running panel.
# Writes a JSON status (shown to admins in the panel), appends to the audit
# log and mails on failure.
#
# Env: VM_SRC (repo, default: this checkout), PROD (running panel URL),
#      STATUS_FILE, AUDIT_FILE, TESTS_MAIL_TO (+ SMTP_* for the mail),
#      KISAVM_BIN (binary used to send the mail), CARGO_BIN, BUN_BIN,
#      SUITE_TIMEOUT (seconds, default 300).
set -uo pipefail

VM_SRC="${VM_SRC:-$(cd "$(dirname "$0")/.." && pwd)}"
PROD="${PROD:-http://127.0.0.1:13501}"
STATUS_FILE="${STATUS_FILE:-/var/lib/kisavm/test-status.json}"
AUDIT_FILE="${AUDIT_FILE:-/var/lib/kisavm/audit.log}"
MAIL_TO="${TESTS_MAIL_TO:-}"
CARGO_BIN="${CARGO_BIN:-cargo}"
BUN_BIN="${BUN_BIN:-bun}"
KISAVM_BIN="${KISAVM_BIN:-kisavm}"
SUITE_TIMEOUT="${SUITE_TIMEOUT:-300}"

json_str() { # JSON string literal of $1
  local s=${1//\\/\\\\}; s=${s//\"/\\\"}; s=${s//$'\n'/\\n}; s=${s//$'\r'/}; s=${s//$'\t'/\\t}
  printf '"%s"' "$(printf '%s' "$s" | tr -d '\000-\010\013\014\016-\037')"
}

SUITES=() FAILED=() DETAIL=""
run_suite() { # name cmd...
  local name=$1; shift
  local t0 out code ms
  t0=$(date +%s%3N)
  # Hermetic suites: no production setting leaks into them (SMTP, and the
  # paths of this runner: unit tests calling route handlers used to append
  # ~160 fake entries a night to the production audit log and rotate it),
  # and a throwaway HOME (never the panel's state directory).
  local home; home=$(mktemp -d "${TMPDIR:-/tmp}/kisavm-tests-home.XXXXXX")
  out=$(cd "$VM_SRC" && env -u SMTP_HOST -u SMTP_PORT -u SMTP_USER -u SMTP_PASS -u SMTP_FROM -u SMTP_TLS \
        -u AUDIT_FILE -u STATUS_FILE -u TEST_STATUS_FILE -u PROD -u TESTS_MAIL_TO -u KISAVM_BIN \
        -u USERS_DB_FILE -u STATS_DB_FILE -u AVATAR_DIR -u BACKUP_DIR -u SSH_KEY_FILE -u SSH_KNOWN_HOSTS_FILE \
        -u LIBVIRT_URI -u REMOTE_SSH HOME="$home" \
        timeout "$SUITE_TIMEOUT" "$@" 2>&1); code=$?
  rm -rf "$home"
  ms=$(( $(date +%s%3N) - t0 ))
  local tail; tail=$(printf '%s' "$out" | tail -c 2000)
  local ok=true; [[ $code -eq 0 ]] || ok=false
  SUITES+=("{\"name\":$(json_str "$name"),\"ok\":$ok,\"ms\":$ms,\"tail\":$(json_str "$tail")}")
  if [[ $ok == true ]]; then echo "ok  - $name (${ms}ms)"; else
    echo "FAIL- $name (${ms}ms)"; FAILED+=("$name"); DETAIL+="- $name (${ms}ms)"$'\n'"$tail"$'\n'
  fi
}

run_suite "server:unit" "$CARGO_BIN" test --quiet --manifest-path server/Cargo.toml --bins
run_suite "server:e2e" "$CARGO_BIN" test --quiet --manifest-path server/Cargo.toml --test '*' # integration tests only (--tests re-ran the unit tests)
if command -v "$BUN_BIN" >/dev/null; then
  run_suite "front:unit" "$BUN_BIN" run test:front
  run_suite "front:typecheck" "$BUN_BIN" run typecheck
fi
run_suite "edge:helper" sh edge/tests/run.sh
run_suite "smoke:onboarding" sh -c "curl -fsS '$PROD/api/onboarding' | grep -q '\"ok\":true'"

T=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
OK=true; [[ ${#FAILED[@]} -eq 0 ]] || OK=false
STATUS="{\"t\":\"$T\",\"host\":$(json_str "$(hostname)"),\"vm_src\":$(json_str "$VM_SRC"),\"prod\":$(json_str "$PROD"),\"ok\":$OK,\"suites\":[$(IFS=,; echo "${SUITES[*]}")]}"
printf '%s\n' "$STATUS" > "$STATUS_FILE" 2>/dev/null || echo "cannot write $STATUS_FILE" >&2

if [[ $OK == true ]]; then echo "all round-the-clock tests pass"; exit 0; fi

LIST=$(IFS=,; echo "${FAILED[*]}")
printf '%s\n' "{\"t\":\"$T\",\"action\":\"tests\",\"target\":\"h24\",\"detail\":$(json_str "${#FAILED[@]} failing suite(s): $LIST")}" >> "$AUDIT_FILE" 2>/dev/null || true
if [[ -n $MAIL_TO ]]; then
  printf 'Failure on %s at %s:\n\n%s\n' "$(hostname)" "$T" "$DETAIL" \
    | "$KISAVM_BIN" send-mail "$MAIL_TO" "[kisavm] round-the-clock tests failing (${#FAILED[@]})" \
    || echo "alert mail not sent" >&2
fi
echo "${#FAILED[@]} failing suite(s)"
exit 1
