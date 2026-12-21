#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOOP="$ROOT/workflow/agent-loop.sh"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/agent-loop-test.XXXXXX")"
TMP_ROOT="$(cd "$TMP_ROOT" && pwd)"
trap 'rm -rf "$TMP_ROOT"' EXIT

BIN_DIR="$TMP_ROOT/bin"
mkdir -p "$BIN_DIR"

cat > "$BIN_DIR/fake-claude" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

cat >/dev/null
calls_file="$FAKE_STATE_DIR/claude-calls"
calls=0
[[ ! -f "$calls_file" ]] || calls="$(cat "$calls_file")"
calls=$((calls + 1))
printf '%s\n' "$calls" > "$calls_file"
printf '%s\n' "$@" > "$FAKE_STATE_DIR/claude-args-$calls"

if [[ "${FAKE_CLAUDE_FAIL:-0}" == 1 ]]; then
  exit 7
fi

if [[ "$calls" -eq 1 || "${FAKE_CLAUDE_NO_REPAIR:-0}" != 1 ]]; then
  printf 'claude change %s\n' "$calls" > "$FAKE_REPO/app.txt"
fi
if [[ "${FAKE_CLAUDE_TOUCH_PROTECTED:-0}" == 1 ]]; then
  printf '# Modified task\n' > "$FAKE_REPO/TASK.md"
fi
if [[ -n "${FAKE_CLAUDE_TOUCH_PATH:-}" ]]; then
  printf '# Modified custom control file\n' > "$FAKE_REPO/$FAKE_CLAUDE_TOUCH_PATH"
fi
if [[ "${FAKE_CLAUDE_COMMIT:-0}" == 1 ]]; then
  git -C "$FAKE_REPO" add app.txt
  git -C "$FAKE_REPO" commit -qm 'unauthorized agent commit'
fi

echo 'fake Claude completed'
EOF

cat > "$BIN_DIR/fake-gate" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

output_dir=''
task=''
previous=''
for argument in "$@"; do
  if [[ "$previous" == '--output-dir' ]]; then
    output_dir="$argument"
  elif [[ "$previous" == '--task' ]]; then
    task="$argument"
  fi
  previous="$argument"
done
[[ -n "$output_dir" ]] || exit 18
mkdir -p "$output_dir/checks"

calls_file="$FAKE_STATE_DIR/gate-calls"
calls=0
[[ ! -f "$calls_file" ]] || calls="$(cat "$calls_file")"
calls=$((calls + 1))
printf '%s\n' "$calls" > "$calls_file"

if [[ "${FAKE_GATE_OPERATIONAL:-0}" == 1 ]]; then
  exit 9
fi

gate=fail
if [[ "${FAKE_GATE_MODE:-pass}" == pass ]]; then
  gate=pass
elif [[ "${FAKE_GATE_MODE:-pass}" == fail_then_pass && "$calls" -ge 2 ]]; then
  gate=pass
fi

: > "$output_dir/checks/test.log"
printf '{"checks":[{"name":"test","command":"true","exit_code":0,"log":"%s/checks/test.log"}]}\n' "$output_dir" > "$output_dir/checks.json"
if [[ "$gate" == pass ]]; then
  printf '{"gate":"pass","summary":"tests pass","commands":[{"name":"test","command":"true","exit_code":0,"evidence":"test.log"}],"coverage_gaps":[],"data_integrity":{"applicable":false,"status":"not_applicable","evidence":[],"gaps":[]}}\n' > "$output_dir/test-audit.json"
  printf '{"gate":"pass","summary":"review passes","findings":[]}\n' > "$output_dir/code-audit.json"
else
  printf '{"gate":"fail","summary":"missing regression coverage","commands":[{"name":"test","command":"true","exit_code":0,"evidence":"test.log"}],"coverage_gaps":[{"severity":"P2","description":"missing case","file":"app.txt","line":1,"required_test":"add regression test"}],"data_integrity":{"applicable":false,"status":"not_applicable","evidence":[],"gaps":[]}}\n' > "$output_dir/test-audit.json"
  printf '{"gate":"pass","summary":"review passes","findings":[]}\n' > "$output_dir/code-audit.json"
fi

jq -n \
  --arg gate "$gate" --arg repository "$FAKE_REPO" --arg task "$task" \
  --arg checks "$output_dir/checks.json" \
  --arg test_report "$output_dir/test-audit.json" \
  --arg review_report "$output_dir/code-audit.json" \
  '{gate:$gate,repository:$repository,task:$task,scope:"uncommitted",gates:{deterministic_commands:"pass",test_audit:$gate,code_audit:"pass"},artifacts:{checks:$checks,test_audit:$test_report,code_audit:$review_report}}' \
  > "$output_dir/summary.json"

case "${FAKE_CORRUPTION:-}" in
  summary) printf '{"gate":"pass"}\n' > "$output_dir/summary.json" ;;
  missing) rm "$output_dir/code-audit.json" ;;
  missing_manifest) rm "$output_dir/checks.json" ;;
  missing_log) rm "$output_dir/checks/test.log" ;;
  invalid) printf '{"gate":"pass"}\n' > "$output_dir/test-audit.json" ;;
  mismatch) printf '{"gate":"fail","summary":"review failed","findings":[]}\n' > "$output_dir/code-audit.json" ;;
  subgate|path)
    if [[ "$FAKE_CORRUPTION" == subgate ]]; then
      jq '.gates.code_audit="fail"' "$output_dir/summary.json" > "$output_dir/temp"
    else
      jq '.artifacts.checks="wrong.json"' "$output_dir/summary.json" > "$output_dir/temp"
    fi
    mv "$output_dir/temp" "$output_dir/summary.json" ;;
  exit_code) exit 7 ;;
esac
[[ "$gate" == pass ]]
EOF
chmod +x "$BIN_DIR/fake-claude" "$BIN_DIR/fake-gate"

if "$LOOP" --help | grep -q -- '--max-budget-usd'; then
  echo 'expected help to omit Claude spending limits' >&2
  exit 1
fi

new_repo() {
  local name="$1"
  local repo="$TMP_ROOT/$name/repo"
  mkdir -p "$repo/.codex"
  git -C "$repo" init -q
  git -C "$repo" config user.email test@example.com
  git -C "$repo" config user.name 'Loop Test'
  printf 'before\n' > "$repo/app.txt"
  printf '# Task\n\nImplement the requested change.\n' > "$repo/TASK.md"
  printf "VERIFY_TEST_COMMAND='true'\n" > "$repo/.codex/verification.conf"
  git -C "$repo" add .
  git -C "$repo" commit -qm initial
  printf '%s\n' "$repo"
}

run_loop() {
  local repo="$1"
  local run_dir="$2"
  shift 2
  mkdir -p "$run_dir/state"
  FAKE_REPO="$repo" \
  FAKE_STATE_DIR="$run_dir/state" \
  CLAUDE_BIN="$BIN_DIR/fake-claude" \
  CODEX_GATE_BIN="$BIN_DIR/fake-gate" \
  "$LOOP" --repo "$repo" --output-dir "$run_dir/output" "$@"
}

PASS_REPO="$(new_repo pass)"
PASS_RUN="$TMP_ROOT/pass/run"
FAKE_GATE_MODE=pass run_loop "$PASS_REPO" "$PASS_RUN" >/dev/null
[[ "$(jq -r '.status' "$PASS_RUN/output/loop-summary.json")" == passed ]]
[[ "$(cat "$PASS_RUN/state/claude-calls")" == 1 ]]
[[ "$(cat "$PASS_RUN/state/gate-calls")" == 1 ]]
if grep -q -- '--max-budget-usd' "$PASS_RUN/state/claude-args-1"; then
  echo 'expected Claude call without a spending limit' >&2
  exit 1
fi

REPAIR_REPO="$(new_repo repair)"
REPAIR_RUN="$TMP_ROOT/repair/run"
FAKE_GATE_MODE=fail_then_pass run_loop "$REPAIR_REPO" "$REPAIR_RUN" --max-iterations 3 >/dev/null
[[ "$(jq -r '.status' "$REPAIR_RUN/output/loop-summary.json")" == passed ]]
[[ "$(cat "$REPAIR_RUN/state/claude-calls")" == 2 ]]
[[ "$(cat "$REPAIR_RUN/state/gate-calls")" == 2 ]]

NO_PROGRESS_REPO="$(new_repo no-progress)"
NO_PROGRESS_RUN="$TMP_ROOT/no-progress/run"
if FAKE_GATE_MODE=fail FAKE_CLAUDE_NO_REPAIR=1 run_loop "$NO_PROGRESS_REPO" "$NO_PROGRESS_RUN" --max-iterations 3 >/dev/null; then
  echo 'expected no-progress failure' >&2
  exit 1
fi
[[ "$(jq -r '.reason' "$NO_PROGRESS_RUN/output/loop-summary.json")" == no_progress ]]
[[ "$(cat "$NO_PROGRESS_RUN/state/gate-calls")" == 1 ]]

MAX_REPO="$(new_repo max)"
MAX_RUN="$TMP_ROOT/max/run"
if FAKE_GATE_MODE=fail run_loop "$MAX_REPO" "$MAX_RUN" --max-iterations 2 >/dev/null; then
  echo 'expected max-iteration failure' >&2
  exit 1
fi
[[ "$(jq -r '.reason' "$MAX_RUN/output/loop-summary.json")" == max_iterations ]]
[[ "$(cat "$MAX_RUN/state/gate-calls")" == 2 ]]

CLAUDE_FAIL_REPO="$(new_repo claude-fail)"
CLAUDE_FAIL_RUN="$TMP_ROOT/claude-fail/run"
if FAKE_CLAUDE_FAIL=1 run_loop "$CLAUDE_FAIL_REPO" "$CLAUDE_FAIL_RUN" >/dev/null; then
  echo 'expected Claude operational failure' >&2
  exit 1
fi
[[ "$(jq -r '.reason' "$CLAUDE_FAIL_RUN/output/loop-summary.json")" == claude_failed ]]
[[ ! -f "$CLAUDE_FAIL_RUN/state/gate-calls" ]]

PROTECTED_REPO="$(new_repo protected)"
PROTECTED_RUN="$TMP_ROOT/protected/run"
if FAKE_CLAUDE_TOUCH_PROTECTED=1 run_loop "$PROTECTED_REPO" "$PROTECTED_RUN" >/dev/null; then
  echo 'expected protected-file failure' >&2
  exit 1
fi
[[ "$(jq -r '.reason' "$PROTECTED_RUN/output/loop-summary.json")" == protected_files_changed ]]
[[ ! -f "$PROTECTED_RUN/state/gate-calls" ]]

CUSTOM_PROTECTED_REPO="$(new_repo custom-protected)"
printf '# Custom task\n' > "$CUSTOM_PROTECTED_REPO/CUSTOM-TASK.md"
git -C "$CUSTOM_PROTECTED_REPO" add CUSTOM-TASK.md
git -C "$CUSTOM_PROTECTED_REPO" commit -qm 'add custom task'
CUSTOM_PROTECTED_RUN="$TMP_ROOT/custom-protected/run"
if FAKE_CLAUDE_TOUCH_PATH=CUSTOM-TASK.md run_loop \
  "$CUSTOM_PROTECTED_REPO" "$CUSTOM_PROTECTED_RUN" --task CUSTOM-TASK.md >/dev/null; then
  echo 'expected custom protected-file failure' >&2
  exit 1
fi
[[ "$(jq -r '.reason' "$CUSTOM_PROTECTED_RUN/output/loop-summary.json")" == protected_files_changed ]]
[[ ! -f "$CUSTOM_PROTECTED_RUN/state/gate-calls" ]]

HISTORY_REPO="$(new_repo history)"
HISTORY_RUN="$TMP_ROOT/history/run"
if FAKE_CLAUDE_COMMIT=1 run_loop "$HISTORY_REPO" "$HISTORY_RUN" >/dev/null; then
  echo 'expected repository-history failure' >&2
  exit 1
fi
[[ "$(jq -r '.reason' "$HISTORY_RUN/output/loop-summary.json")" == repository_history_changed ]]
[[ ! -f "$HISTORY_RUN/state/gate-calls" ]]

GATE_FAIL_REPO="$(new_repo gate-fail)"
GATE_FAIL_RUN="$TMP_ROOT/gate-fail/run"
if FAKE_GATE_OPERATIONAL=1 run_loop "$GATE_FAIL_REPO" "$GATE_FAIL_RUN" >/dev/null; then
  echo 'expected gate operational failure' >&2
  exit 1
fi
[[ "$(jq -r '.reason' "$GATE_FAIL_RUN/output/loop-summary.json")" == gate_operational_failure ]]
[[ "$(cat "$GATE_FAIL_RUN/state/claude-calls")" == 1 ]]
[[ "$(cat "$GATE_FAIL_RUN/state/gate-calls")" == 1 ]]

for corrupt in summary missing missing_manifest missing_log invalid mismatch subgate path exit_code; do
  BAD_REPO="$(new_repo "$corrupt")"
  BAD_RUN="$TMP_ROOT/$corrupt/run"
  if FAKE_CORRUPTION="$corrupt" run_loop "$BAD_REPO" "$BAD_RUN" >/dev/null; then
    echo "unexpected pass for invalid gate output $corrupt" >&2
    exit 1
  fi
  jq -e '.reason=="gate_operational_failure" and .gate_attempts==1 and .claude_calls==1' \
    "$BAD_RUN/output/loop-summary.json" >/dev/null
done

echo 'agent-loop tests passed'
