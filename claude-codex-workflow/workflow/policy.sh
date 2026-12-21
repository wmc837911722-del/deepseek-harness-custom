# Sourced by the entrypoints after command-line parsing. Use only the helper
# distributed with this workflow. Never select an executable from the project PATH.
WORKFLOW_ENGINE="$SCRIPT_DIR/dsh-tools"
case "${OSTYPE:-}" in
  msys*|cygwin*|win32*)
    WORKFLOW_ENGINE="$SCRIPT_DIR/dsh-tools.exe"
    # Native jq on Windows otherwise appends CR to every gate decision.
    jq() { command jq -b "$@"; }
    ;;
esac
[[ -x "$WORKFLOW_ENGINE" ]] || die 'workflow/dsh-tools missing. Build the Rust tools before copying the workflow.'
WORKFLOW_ENGINE_ID="$(git hash-object -- "$WORKFLOW_ENGINE")"

workflow_decide() {
  local operation="$1"
  [[ "$(git hash-object -- "$WORKFLOW_ENGINE")" == "$WORKFLOW_ENGINE_ID" ]] || die 'workflow engine changed'
  jq -c --arg op "tools.workflow.$operation" '{op:$op,args:.}' |
    "$WORKFLOW_ENGINE" |
    jq -er 'if .ok then .value else error(.error) end'
}

workflow_report() {
  # Return one JSON value even for a missing, malformed or multi-document file.
  if [[ -f "$1" && ! -L "$1" ]]; then
    jq -cs 'if length == 1 then .[0] else null end' "$1" 2>/dev/null || printf 'null\n'
  else
    printf 'null\n'
  fi
}

workflow_evidence() {
  # Read only the current attempt's known paths. The summary is an assertion
  # to verify, never a source of file names for the host to open.
  local dir="$1" scope="$2" log
  {
    workflow_report "$dir/checks.json"
    workflow_report "$dir/test-audit.json"
    workflow_report "$dir/code-audit.json"
    if [[ "${3:-}" == verify ]]; then
      workflow_report "$dir/summary.json"
    else
      printf 'null\n'
    fi
    if [[ ! -L "$dir/checks" ]]; then
      for log in "$dir"/checks/{test,lint,build,integrity}.log "$dir/status-after.txt"; do
        if [[ -f "$log" && ! -L "$log" ]]; then
          jq -cn --arg log "$log" '$log'
        fi
      done
    fi
  } | jq -cs --rawfile taskContract "$TASK_PATH" --arg gateDir "$dir" --arg repository "$REPO" --arg task "$TASK_PATH" --arg scope "$scope" \
    '$ARGS.named + {manifest:.[0],test:.[1],code:.[2],summary:.[3],logs:.[4:]}'
}
