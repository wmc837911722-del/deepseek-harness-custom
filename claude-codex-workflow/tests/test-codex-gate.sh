#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GATE="$ROOT/workflow/codex-gate.sh"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/codex-gate-test.XXXXXX")"
trap 'rm -rf "$TMP_ROOT"' EXIT

REPO="$TMP_ROOT/repo"
BIN_DIR="$TMP_ROOT/bin"
mkdir -p "$REPO/.codex" "$BIN_DIR"

git -C "$REPO" init -q
git -C "$REPO" config user.email test@example.com
git -C "$REPO" config user.name 'Workflow Test'

cat > "$REPO/app.txt" <<'EOF'
before
EOF
cat > "$REPO/TASK.md" <<'EOF'
# Task

Change before to after.

- Data-changing operation: no
EOF
cat > "$REPO/.codex/verification.conf" <<'EOF'
VERIFY_TEST_COMMAND='true'
VERIFY_LINT_COMMAND=''
VERIFY_BUILD_COMMAND=''
VERIFY_INTEGRITY_COMMAND=''
EOF
git -C "$REPO" add .
git -C "$REPO" commit -qm 'initial'
printf 'after\n' > "$REPO/app.txt"

cat > "$BIN_DIR/fake-codex" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

output=''
review=false
previous=''
for argument in "$@"; do
  if [[ "$previous" == '--output-last-message' ]]; then
    output="$argument"
  fi
  if [[ "$argument" == 'review' ]]; then
    review=true
  fi
  previous="$argument"
done

[[ -n "$output" ]] || exit 19
if [[ "$review" == true ]]; then
  gate="${FAKE_REVIEW_GATE:-pass}"
  printf '{"gate":"%s","summary":"fake review","findings":[]}\n' "$gate" > "$output"
else
  gate="${FAKE_TEST_GATE:-pass}"
  printf '{"gate":"%s","summary":"fake test audit","commands":[],"coverage_gaps":[],"data_integrity":{"applicable":false,"status":"not_applicable","evidence":[],"gaps":[]}}\n' "$gate" > "$output"
fi
EOF
chmod +x "$BIN_DIR/fake-codex"

run_gate() {
  local output_dir="$1"
  shift
  CODEX_BIN="$BIN_DIR/fake-codex" "$GATE" \
    --repo "$REPO" \
    --uncommitted \
    --output-dir "$output_dir" \
    "$@"
}

PASS_DIR="$TMP_ROOT/pass"
run_gate "$PASS_DIR" >/dev/null
[[ "$(jq -r '.gate' "$PASS_DIR/summary.json")" == pass ]]

AUDIT_FAIL_DIR="$TMP_ROOT/audit-fail"
if FAKE_REVIEW_GATE=fail run_gate "$AUDIT_FAIL_DIR" >/dev/null; then
  echo 'expected a failing review gate' >&2
  exit 1
fi
[[ "$(jq -r '.gates.code_audit' "$AUDIT_FAIL_DIR/summary.json")" == fail ]]

cat > "$REPO/.codex/verification.conf" <<'EOF'
VERIFY_TEST_COMMAND='false'
VERIFY_LINT_COMMAND=''
VERIFY_BUILD_COMMAND=''
VERIFY_INTEGRITY_COMMAND=''
EOF

COMMAND_FAIL_DIR="$TMP_ROOT/command-fail"
if run_gate "$COMMAND_FAIL_DIR" >/dev/null; then
  echo 'expected a failing deterministic command gate' >&2
  exit 1
fi
[[ "$(jq -r '.gates.deterministic_commands' "$COMMAND_FAIL_DIR/summary.json")" == fail ]]

cat > "$REPO/.codex/verification.conf" <<'EOF'
VERIFY_TEST_COMMAND='printf changed > app.txt'
VERIFY_LINT_COMMAND=''
VERIFY_BUILD_COMMAND=''
VERIFY_INTEGRITY_COMMAND=''
EOF
printf 'after\n' > "$REPO/app.txt"

MUTATION_FAIL_DIR="$TMP_ROOT/mutation-fail"
if run_gate "$MUTATION_FAIL_DIR" >/dev/null; then
  echo 'expected a failing workspace-stability gate' >&2
  exit 1
fi
[[ "$(jq -r '.gates.deterministic_commands' "$MUTATION_FAIL_DIR/summary.json")" == fail ]]
[[ "$(jq -r '.checks[] | select(.name == "workspace_stability") | .exit_code' "$MUTATION_FAIL_DIR/checks.json")" == 1 ]]

echo 'codex-gate tests passed'
