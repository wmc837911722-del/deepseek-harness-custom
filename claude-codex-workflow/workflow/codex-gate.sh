#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEST_PROMPT="$SCRIPT_DIR/prompts/test-audit.md"
REVIEW_PROMPT="$SCRIPT_DIR/prompts/code-audit.md"
TEST_SCHEMA="$SCRIPT_DIR/schemas/test-audit.schema.json"
REVIEW_SCHEMA="$SCRIPT_DIR/schemas/code-audit.schema.json"

REPO="$(pwd)"
TASK_FILE="TASK.md"
CONFIG_FILE=".codex/verification.conf"
OUTPUT_DIR=""
SCOPE_KIND=""
SCOPE_VALUE=""
CODEX_BIN="${CODEX_BIN:-codex}"

usage() {
  cat <<'EOF'
Usage: codex-gate.sh [options]

Review scope, choose exactly one:
  --uncommitted       Review staged, unstaged, and untracked changes.
  --base BRANCH       Review the feature branch against BRANCH.
  --commit SHA        Review one exact commit.

Other options:
  --repo PATH         Git repository. Defaults to the current directory.
  --task PATH         Task contract, relative to the repository unless absolute.
                      Defaults to TASK.md.
  --config PATH       Verification config, relative to the repository unless absolute.
                      Defaults to .codex/verification.conf.
  --output-dir PATH   Report directory. Defaults to a temporary directory outside the repo.
  -h, --help          Show this help.
EOF
}

die() {
  printf 'codex-gate: %s\n' "$*" >&2
  exit 2
}

absolute_from_repo() {
  local path="$1"
  if [[ "$path" = /* ]]; then
    printf '%s\n' "$path"
  else
    printf '%s/%s\n' "$REPO" "$path"
  fi
}

set_scope() {
  local kind="$1"
  local value="${2:-}"
  [[ -z "$SCOPE_KIND" ]] || die 'choose exactly one review scope'
  SCOPE_KIND="$kind"
  SCOPE_VALUE="$value"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      [[ $# -ge 2 ]] || die '--repo requires a path'
      REPO="$2"
      shift 2
      ;;
    --task)
      [[ $# -ge 2 ]] || die '--task requires a path'
      TASK_FILE="$2"
      shift 2
      ;;
    --config)
      [[ $# -ge 2 ]] || die '--config requires a path'
      CONFIG_FILE="$2"
      shift 2
      ;;
    --output-dir)
      [[ $# -ge 2 ]] || die '--output-dir requires a path'
      OUTPUT_DIR="$2"
      shift 2
      ;;
    --uncommitted)
      set_scope uncommitted
      shift
      ;;
    --base)
      [[ $# -ge 2 ]] || die '--base requires a branch'
      set_scope base "$2"
      shift 2
      ;;
    --commit)
      [[ $# -ge 2 ]] || die '--commit requires a SHA'
      set_scope commit "$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

[[ -n "$SCOPE_KIND" ]] || die 'a review scope is required'
command -v "$CODEX_BIN" >/dev/null 2>&1 || die "Codex executable not found: $CODEX_BIN"
command -v git >/dev/null 2>&1 || die 'git is required'
command -v jq >/dev/null 2>&1 || die 'jq is required to validate structured audit reports'

REPO="$(cd "$REPO" && pwd)"
git -C "$REPO" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not a Git repository: $REPO"

TASK_PATH="$(absolute_from_repo "$TASK_FILE")"
CONFIG_PATH="$(absolute_from_repo "$CONFIG_FILE")"
[[ -f "$TASK_PATH" ]] || die "task contract not found: $TASK_PATH"
[[ -f "$CONFIG_PATH" ]] || die "verification config not found: $CONFIG_PATH"
[[ -f "$TEST_PROMPT" && -f "$REVIEW_PROMPT" ]] || die 'workflow prompts are missing'
[[ -f "$TEST_SCHEMA" && -f "$REVIEW_SCHEMA" ]] || die 'workflow schemas are missing'

case "$SCOPE_KIND" in
  base)
    git -C "$REPO" rev-parse --verify "$SCOPE_VALUE^{commit}" >/dev/null 2>&1 || \
      die "base branch or revision not found: $SCOPE_VALUE"
    ;;
  commit)
    git -C "$REPO" rev-parse --verify "$SCOPE_VALUE^{commit}" >/dev/null 2>&1 || \
      die "commit not found: $SCOPE_VALUE"
    ;;
esac

if [[ -z "$OUTPUT_DIR" ]]; then
  OUTPUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/codex-gate.XXXXXX")"
else
  mkdir -p "$OUTPUT_DIR"
  OUTPUT_DIR="$(cd "$OUTPUT_DIR" && pwd)"
fi

case "$OUTPUT_DIR/" in
  "$REPO/"*) die 'the output directory must be outside the reviewed repository' ;;
esac

CHECK_DIR="$OUTPUT_DIR/checks"
mkdir -p "$CHECK_DIR"
CHECK_ITEMS="$OUTPUT_DIR/check-items.jsonl"
CHECK_MANIFEST="$OUTPUT_DIR/checks.json"
TEST_REPORT="$OUTPUT_DIR/test-audit.json"
REVIEW_REPORT="$OUTPUT_DIR/code-audit.json"
SUMMARY_REPORT="$OUTPUT_DIR/summary.json"
: > "$CHECK_ITEMS"

# The config is trusted repository code and intentionally supports normal shell quoting.
# shellcheck disable=SC1090
source "$CONFIG_PATH"

VERIFY_TEST_COMMAND="${VERIFY_TEST_COMMAND:-}"
VERIFY_LINT_COMMAND="${VERIFY_LINT_COMMAND:-}"
VERIFY_BUILD_COMMAND="${VERIFY_BUILD_COMMAND:-}"
VERIFY_INTEGRITY_COMMAND="${VERIFY_INTEGRITY_COMMAND:-}"
[[ -n "$VERIFY_TEST_COMMAND" ]] || die 'VERIFY_TEST_COMMAND must be configured'

COMMAND_GATE=pass

workspace_fingerprint() {
  (
    cd "$REPO"
    git diff --binary HEAD
    while IFS= read -r -d '' file; do
      printf 'untracked:%s:' "$file"
      git hash-object -- "$file"
    done < <(git ls-files --others --exclude-standard -z)
  ) | git hash-object --stdin
}

run_check() {
  local name="$1"
  local command="$2"
  local log_path="$CHECK_DIR/$name.log"
  local exit_code

  [[ -n "$command" ]] || return 0
  printf '\n==> %s: %s\n' "$name" "$command"

  set +e
  (
    cd "$REPO"
    bash -lc "$command"
  ) 2>&1 | tee "$log_path"
  exit_code=${PIPESTATUS[0]}
  set -e

  if [[ $exit_code -ne 0 ]]; then
    COMMAND_GATE=fail
  fi

  jq -cn \
    --arg name "$name" \
    --arg command "$command" \
    --arg log "$log_path" \
    --argjson exit_code "$exit_code" \
    '{name: $name, command: $command, exit_code: $exit_code, log: $log}' >> "$CHECK_ITEMS"
}

FINGERPRINT_BEFORE="$(workspace_fingerprint)"
git -C "$REPO" status --short > "$OUTPUT_DIR/status-before.txt"

run_check test "$VERIFY_TEST_COMMAND"
run_check lint "$VERIFY_LINT_COMMAND"
run_check build "$VERIFY_BUILD_COMMAND"
run_check integrity "$VERIFY_INTEGRITY_COMMAND"

FINGERPRINT_AFTER="$(workspace_fingerprint)"
git -C "$REPO" status --short > "$OUTPUT_DIR/status-after.txt"
if [[ "$FINGERPRINT_BEFORE" != "$FINGERPRINT_AFTER" ]]; then
  COMMAND_GATE=fail
  jq -cn \
    --arg name workspace_stability \
    --arg command 'compare Git content before and after deterministic checks' \
    --arg log "$OUTPUT_DIR/status-after.txt" \
    --argjson exit_code 1 \
    '{name: $name, command: $command, exit_code: $exit_code, log: $log}' >> "$CHECK_ITEMS"
fi
jq -s '{checks: .}' "$CHECK_ITEMS" > "$CHECK_MANIFEST"

scope_description="$SCOPE_KIND"
if [[ -n "$SCOPE_VALUE" ]]; then
  scope_description="$SCOPE_KIND:$SCOPE_VALUE"
fi

run_test_audit() {
  local status
  set +e
  {
    cat "$TEST_PROMPT"
    printf '\n## Runtime inputs\n\n'
    printf -- '- Repository: `%s`\n' "$REPO"
    printf -- '- Task contract: `%s`\n' "$TASK_PATH"
    printf -- '- Review scope: `%s`\n' "$scope_description"
    printf -- '- Deterministic check manifest: `%s`\n' "$CHECK_MANIFEST"
    printf -- '- Command logs directory: `%s`\n' "$CHECK_DIR"
  } | "$CODEX_BIN" exec \
    --cd "$REPO" \
    --sandbox read-only \
    --ephemeral \
    --output-schema "$TEST_SCHEMA" \
    --output-last-message "$TEST_REPORT" \
    -
  status=${PIPESTATUS[1]}
  set -e

  if [[ $status -ne 0 ]] || ! jq -e . "$TEST_REPORT" >/dev/null 2>&1; then
    jq -n \
      --arg summary "Codex test audit failed operationally with exit code $status" \
      '{gate: "fail", summary: $summary, commands: [], coverage_gaps: [], data_integrity: {applicable: false, status: "fail", evidence: [], gaps: []}}' \
      > "$TEST_REPORT"
  fi
}

run_code_audit() {
  local -a review_args
  local status

  review_args=(exec review --ephemeral --output-schema "$REVIEW_SCHEMA" --output-last-message "$REVIEW_REPORT")
  case "$SCOPE_KIND" in
    uncommitted) review_args+=(--uncommitted) ;;
    base) review_args+=(--base "$SCOPE_VALUE") ;;
    commit) review_args+=(--commit "$SCOPE_VALUE") ;;
  esac
  review_args+=(-)

  set +e
  {
    cat "$REVIEW_PROMPT"
    printf '\n## Runtime inputs\n\n'
    printf -- '- Task contract: `%s`\n' "$TASK_PATH"
    printf -- '- Deterministic check manifest: `%s`\n' "$CHECK_MANIFEST"
    printf -- '- Test audit report: `%s`\n' "$TEST_REPORT"
    printf -- '- Review scope: `%s`\n' "$scope_description"
    printf '\n## Test audit report\n\n```json\n'
    cat "$TEST_REPORT"
    printf '\n```\n'
  } | (
    cd "$REPO"
    "$CODEX_BIN" "${review_args[@]}"
  )
  status=${PIPESTATUS[1]}
  set -e

  if [[ $status -ne 0 ]] || ! jq -e . "$REVIEW_REPORT" >/dev/null 2>&1; then
    jq -n \
      --arg summary "Codex code audit failed operationally with exit code $status" \
      '{gate: "fail", summary: $summary, findings: []}' > "$REVIEW_REPORT"
  fi
}

run_test_audit
run_code_audit

TEST_GATE="$(jq -r '.gate' "$TEST_REPORT")"
REVIEW_GATE="$(jq -r '.gate' "$REVIEW_REPORT")"
FINAL_GATE=pass
if [[ "$COMMAND_GATE" != pass || "$TEST_GATE" != pass || "$REVIEW_GATE" != pass ]]; then
  FINAL_GATE=fail
fi

jq -n \
  --arg gate "$FINAL_GATE" \
  --arg repository "$REPO" \
  --arg task "$TASK_PATH" \
  --arg scope "$scope_description" \
  --arg command_gate "$COMMAND_GATE" \
  --arg test_audit_gate "$TEST_GATE" \
  --arg code_audit_gate "$REVIEW_GATE" \
  --arg checks "$CHECK_MANIFEST" \
  --arg test_report "$TEST_REPORT" \
  --arg review_report "$REVIEW_REPORT" \
  '{
    gate: $gate,
    repository: $repository,
    task: $task,
    scope: $scope,
    gates: {
      deterministic_commands: $command_gate,
      test_audit: $test_audit_gate,
      code_audit: $code_audit_gate
    },
    artifacts: {
      checks: $checks,
      test_audit: $test_report,
      code_audit: $review_report
    }
  }' > "$SUMMARY_REPORT"

printf '\nCodex gate: %s\n' "$FINAL_GATE"
printf 'Summary: %s\n' "$SUMMARY_REPORT"
jq . "$SUMMARY_REPORT"

[[ "$FINAL_GATE" == pass ]]
