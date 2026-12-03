#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMPLEMENT_PROMPT="$SCRIPT_DIR/prompts/claude-implement.md"
REPAIR_PROMPT="$SCRIPT_DIR/prompts/claude-repair.md"

REPO="$(pwd)"
TASK_FILE="TASK.md"
CONFIG_FILE=".codex/verification.conf"
OUTPUT_DIR=""
MAX_ITERATIONS=6
CLAUDE_BIN="${CLAUDE_BIN:-claude}"
CODEX_GATE_BIN="${CODEX_GATE_BIN:-$SCRIPT_DIR/codex-gate.sh}"
CLAUDE_MODEL="${CLAUDE_MODEL:-sonnet}"
CLAUDE_EFFORT="${CLAUDE_EFFORT:-high}"

usage() {
  cat <<'EOF'
Usage: agent-loop.sh [options]

Runs Claude implementation followed by a bounded Codex test-and-audit loop over uncommitted changes.

Options:
  --repo PATH             Git repository. Defaults to the current directory.
  --task PATH             Task contract relative to the repository, or absolute. Defaults to TASK.md.
  --config PATH           Verification config relative to the repository, or absolute.
                          Defaults to .codex/verification.conf.
  --output-dir PATH       Artifact directory outside the repository. Defaults to a temporary directory.
  --max-iterations N      Maximum Codex gate attempts. Defaults to 6.
  --model MODEL           Claude model alias or full model name. Defaults to sonnet.
  --effort LEVEL          Claude effort: low, medium, high, xhigh, or max. Defaults to high.
  -h, --help              Show this help.

Environment overrides:
  CLAUDE_BIN, CODEX_GATE_BIN, CLAUDE_MODEL, CLAUDE_EFFORT
EOF
}

die() {
  printf 'agent-loop: %s\n' "$*" >&2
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
    --max-iterations)
      [[ $# -ge 2 ]] || die '--max-iterations requires a positive integer'
      MAX_ITERATIONS="$2"
      shift 2
      ;;
    --model)
      [[ $# -ge 2 ]] || die '--model requires a value'
      CLAUDE_MODEL="$2"
      shift 2
      ;;
    --effort)
      [[ $# -ge 2 ]] || die '--effort requires a value'
      CLAUDE_EFFORT="$2"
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

[[ "$MAX_ITERATIONS" =~ ^[1-9][0-9]*$ ]] || die '--max-iterations must be a positive integer'
case "$CLAUDE_EFFORT" in
  low|medium|high|xhigh|max) ;;
  *) die '--effort must be low, medium, high, xhigh, or max' ;;
esac

command -v "$CLAUDE_BIN" >/dev/null 2>&1 || die "Claude executable not found: $CLAUDE_BIN"
command -v "$CODEX_GATE_BIN" >/dev/null 2>&1 || die "Codex gate executable not found: $CODEX_GATE_BIN"
command -v git >/dev/null 2>&1 || die 'git is required'
command -v jq >/dev/null 2>&1 || die 'jq is required'

REPO="$(cd "$REPO" && pwd)"
git -C "$REPO" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not a Git repository: $REPO"
git -C "$REPO" rev-parse --verify HEAD >/dev/null 2>&1 || die 'the repository needs an initial commit'

TASK_PATH="$(absolute_from_repo "$TASK_FILE")"
CONFIG_PATH="$(absolute_from_repo "$CONFIG_FILE")"
[[ -f "$TASK_PATH" ]] || die "task contract not found: $TASK_PATH"
[[ -f "$CONFIG_PATH" ]] || die "verification config not found: $CONFIG_PATH"
[[ -f "$IMPLEMENT_PROMPT" && -f "$REPAIR_PROMPT" ]] || die 'Claude loop prompts are missing'

if [[ -z "$OUTPUT_DIR" ]]; then
  OUTPUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/claude-codex-loop.XXXXXX")"
else
  mkdir -p "$OUTPUT_DIR"
  OUTPUT_DIR="$(cd "$OUTPUT_DIR" && pwd)"
fi

case "$OUTPUT_DIR/" in
  "$REPO/"*) die 'the output directory must be outside the repository' ;;
esac

LOOP_SUMMARY="$OUTPUT_DIR/loop-summary.json"
CLAUDE_CALLS=0
GATE_ATTEMPTS=0
LATEST_GATE_SUMMARY=""
CLAUDE_FAILURE_REASON=claude_failed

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

protected_fingerprint() {
  (
    cd "$REPO"
    for path in \
      "$REPO/CLAUDE.md" \
      "$REPO/AGENTS.md" \
      "$REPO/TASK.md" \
      "$REPO/.codex/verification.conf" \
      "$TASK_PATH" \
      "$CONFIG_PATH"; do
      if [[ -f "$path" ]]; then
        printf '%s:' "$path"
        git hash-object -- "$path"
      else
        printf '%s:missing\n' "$path"
      fi
    done
    if [[ -d .codex/workflow ]]; then
      find .codex/workflow -type f -print | LC_ALL=C sort | while IFS= read -r file; do
        printf '%s:' "$file"
        git hash-object -- "$file"
      done
    fi
  ) | git hash-object --stdin
}

write_loop_summary() {
  local status="$1"
  local reason="$2"
  jq -n \
    --arg status "$status" \
    --arg reason "$reason" \
    --arg repository "$REPO" \
    --arg task "$TASK_PATH" \
    --arg output_dir "$OUTPUT_DIR" \
    --arg latest_gate_summary "$LATEST_GATE_SUMMARY" \
    --arg model "$CLAUDE_MODEL" \
    --argjson claude_calls "$CLAUDE_CALLS" \
    --argjson gate_attempts "$GATE_ATTEMPTS" \
    --argjson max_iterations "$MAX_ITERATIONS" \
    '{
      status: $status,
      reason: $reason,
      repository: $repository,
      task: $task,
      model: $model,
      claude_calls: $claude_calls,
      gate_attempts: $gate_attempts,
      max_iterations: $max_iterations,
      output_dir: $output_dir,
      latest_gate_summary: $latest_gate_summary
    }' > "$LOOP_SUMMARY"
}

finish_failed() {
  local reason="$1"
  write_loop_summary failed "$reason"
  printf '\nClaude-Codex loop: failed (%s)\n' "$reason" >&2
  printf 'Summary: %s\n' "$LOOP_SUMMARY" >&2
  exit 1
}

emit_gate_evidence() {
  local gate_dir="$1"
  local checks="$gate_dir/checks.json"
  local test_report="$gate_dir/test-audit.json"
  local code_report="$gate_dir/code-audit.json"

  printf '\n## Codex gate evidence\n\n'
  for report in "$checks" "$test_report" "$code_report"; do
    if [[ -f "$report" ]]; then
      printf '### %s\n\n```json\n' "$(basename "$report")"
      cat "$report"
      printf '\n```\n\n'
    fi
  done

  if [[ -f "$checks" ]]; then
    while IFS= read -r log_path; do
      [[ -f "$log_path" ]] || continue
      printf '### Tail of %s\n\n```text\n' "$(basename "$log_path")"
      tail -n 400 "$log_path"
      printf '\n```\n\n'
    done < <(jq -r '.checks[]?.log // empty' "$checks")
  fi
}

run_claude() {
  local phase="$1"
  local iteration="$2"
  local gate_dir="${3:-}"
  local prompt_file="$IMPLEMENT_PROMPT"
  local log_path="$OUTPUT_DIR/claude-${iteration}-${phase}.log"
  local protected_before
  local protected_after
  local head_before
  local head_after
  local status

  [[ "$phase" == implement ]] || prompt_file="$REPAIR_PROMPT"
  protected_before="$(protected_fingerprint)"
  head_before="$(git -C "$REPO" rev-parse HEAD)"
  CLAUDE_CALLS=$((CLAUDE_CALLS + 1))

  printf '\n==> Claude %s turn %s\n' "$phase" "$iteration"
  set +e
  {
    cat "$prompt_file"
    printf '\n## Runtime inputs\n\n'
    printf -- '- Repository: `%s`\n' "$REPO"
    printf -- '- Task contract: `%s`\n' "$TASK_PATH"
    printf -- '- Verification config: `%s`\n' "$CONFIG_PATH"
    printf '\nThe exact task contract and verification config paths above are protected inputs; do not edit them.\n'
    [[ -z "$gate_dir" ]] || emit_gate_evidence "$gate_dir"
  } | (
    cd "$REPO"
    "$CLAUDE_BIN" \
      --print \
      --permission-mode auto \
      --model "$CLAUDE_MODEL" \
      --effort "$CLAUDE_EFFORT" \
      --no-session-persistence \
      --no-chrome \
      --tools 'Read,Glob,Grep,Edit,Write,Bash' \
      --output-format text
  ) 2>&1 | tee "$log_path"
  status=${PIPESTATUS[1]}
  set -e

  head_after="$(git -C "$REPO" rev-parse HEAD)"
  protected_after="$(protected_fingerprint)"
  if [[ "$head_before" != "$head_after" ]]; then
    CLAUDE_FAILURE_REASON=repository_history_changed
    return 43
  fi

  if [[ "$protected_before" != "$protected_after" ]]; then
    CLAUDE_FAILURE_REASON=protected_files_changed
    return 42
  fi

  if [[ $status -ne 0 ]]; then
    CLAUDE_FAILURE_REASON=claude_failed
    return "$status"
  fi
}

run_gate() {
  local iteration="$1"
  local gate_dir="$OUTPUT_DIR/gate-$iteration"
  local log_path="$OUTPUT_DIR/gate-$iteration.log"
  local status

  mkdir -p "$gate_dir"
  GATE_ATTEMPTS=$((GATE_ATTEMPTS + 1))
  printf '\n==> Codex gate attempt %s of %s\n' "$iteration" "$MAX_ITERATIONS"

  set +e
  "$CODEX_GATE_BIN" \
    --repo "$REPO" \
    --task "$TASK_PATH" \
    --config "$CONFIG_PATH" \
    --uncommitted \
    --output-dir "$gate_dir" 2>&1 | tee "$log_path"
  status=${PIPESTATUS[0]}
  set -e

  LATEST_GATE_SUMMARY="$gate_dir/summary.json"
  if [[ ! -f "$LATEST_GATE_SUMMARY" ]] || ! jq -e . "$LATEST_GATE_SUMMARY" >/dev/null 2>&1; then
    return 2
  fi

  if [[ $status -eq 0 ]] && [[ "$(jq -r '.gate' "$LATEST_GATE_SUMMARY")" == pass ]]; then
    return 0
  fi
  return 1
}

if run_claude implement 0; then
  claude_status=0
else
  claude_status=$?
fi
if [[ $claude_status -ne 0 ]]; then
  finish_failed "$CLAUDE_FAILURE_REASON"
fi

for ((iteration = 1; iteration <= MAX_ITERATIONS; iteration++)); do
  if run_gate "$iteration"; then
    gate_status=0
  else
    gate_status=$?
  fi

  if [[ $gate_status -eq 0 ]]; then
    write_loop_summary passed gate_passed
    printf '\nClaude-Codex loop: passed\n'
    printf 'Summary: %s\n' "$LOOP_SUMMARY"
    exit 0
  fi

  if [[ $gate_status -eq 2 ]]; then
    finish_failed gate_operational_failure
  fi

  test_report="$(jq -r '.artifacts.test_audit // empty' "$LATEST_GATE_SUMMARY")"
  code_report="$(jq -r '.artifacts.code_audit // empty' "$LATEST_GATE_SUMMARY")"
  if { [[ -f "$test_report" ]] && grep -q 'failed operationally' "$test_report"; } || \
     { [[ -f "$code_report" ]] && grep -q 'failed operationally' "$code_report"; }; then
    finish_failed gate_operational_failure
  fi

  if [[ $iteration -ge $MAX_ITERATIONS ]]; then
    finish_failed max_iterations
  fi

  fingerprint_before="$(workspace_fingerprint)"
  gate_dir="$(dirname "$LATEST_GATE_SUMMARY")"
  if run_claude repair "$iteration" "$gate_dir"; then
    claude_status=0
  else
    claude_status=$?
  fi
  if [[ $claude_status -ne 0 ]]; then
    finish_failed "$CLAUDE_FAILURE_REASON"
  fi

  fingerprint_after="$(workspace_fingerprint)"
  if [[ "$fingerprint_before" == "$fingerprint_after" ]]; then
    finish_failed no_progress
  fi
done

finish_failed max_iterations
