# Claude Code + Codex verification workflow

This template separates implementation from verification:

- Claude Code owns planning, implementation, and developer self-checks.
- Deterministic shell commands produce test, lint, build, and integrity evidence.
- Codex audits the evidence and the selected Git diff without editing the repository.
- The gate exits non-zero when commands fail or either Codex audit fails.

The workflow is local-Git based and does not require GitHub or GitLab.

Prerequisites are `git`, `jq`, an authenticated Claude Code CLI, and a working Codex CLI/provider.

The role boundary and its trade-offs are recorded in
[`docs/ADR-001-role-separated-verification.md`](docs/ADR-001-role-separated-verification.md).
The bounded repair state machine is recorded in
[`docs/ADR-002-bounded-agent-loop.md`](docs/ADR-002-bounded-agent-loop.md).

## Install into a repository

Build the native helper from the repository root with `python3 scripts/build_rust.py tools`.
Use Python 3 and the Rust toolchain on the target platform for this step. The build
places `dsh-tools` next to the scripts. Copy the complete workflow directory, including
this executable. The installed copy runs without Cargo or the source checkout.

From this template directory, replace `/path/to/repo` with the target repository.

```bash
repo=/path/to/repo
mkdir -p "$repo/.codex/workflow"
cp -R workflow/. "$repo/.codex/workflow/"
cp templates/CLAUDE.md "$repo/CLAUDE.md"
cp templates/AGENTS.md "$repo/AGENTS.md"
cp templates/TASK.md "$repo/TASK.md"
cp config/verification.conf.example "$repo/.codex/verification.conf"
chmod +x "$repo/.codex/workflow/codex-gate.sh" "$repo/.codex/workflow/agent-loop.sh"
```

Merge the templates with existing repository instructions instead of overwriting established
rules. Keep `TASK.md` for the active task, or pass another task file with `--task`.

## Configure deterministic checks

Edit `.codex/verification.conf`. `VERIFY_TEST_COMMAND` is required. Other commands are optional.
The file is sourced by Bash and must be treated as trusted repository code.

Examples:

```bash
# Maven
VERIFY_TEST_COMMAND='./mvnw test'
VERIFY_LINT_COMMAND='./mvnw spotless:check'
VERIFY_BUILD_COMMAND='./mvnw -DskipTests package'
VERIFY_INTEGRITY_COMMAND='./mvnw -Dtest="*DataIntegrityIT" verify'

# Gradle
VERIFY_TEST_COMMAND='./gradlew test'
VERIFY_LINT_COMMAND='./gradlew check'
VERIFY_BUILD_COMMAND='./gradlew assemble'

# React, Next.js, or Vue
VERIFY_TEST_COMMAND='npm test -- --run'
VERIFY_LINT_COMMAND='npm run lint'
VERIFY_BUILD_COMMAND='npm run build'
```

For a database-changing task, set `Data-changing operation: yes` in `TASK.md` and configure an
integration command that proves the public result, committed database state, and structured logs
agree. Use a disposable production-equivalent database, real migrations, and bounded polling for
asynchronous behavior.

## Daily workflow

### Automated bounded loop

Start from the target repository after filling in `TASK.md` and `.codex/verification.conf`:

```bash
./.codex/workflow/agent-loop.sh --max-iterations 6
```

The orchestrator starts a fresh non-interactive Claude Code implementation turn, runs the Codex
gate over all uncommitted changes, and embeds the gate's JSON evidence and relevant command-log
tails into a fresh Claude repair turn when the gate fails. It repeats until the gate passes or a
safety stop is reached. It does not commit, push, create a branch, or rewrite Git history.

The default maximum is six Codex gate attempts. This permits one initial Claude implementation
turn and at most five Claude repair turns. Each Claude turn defaults to `sonnet` with `high` effort.
Neither Claude nor Codex is invoked with a monetary spending limit:

```bash
./.codex/workflow/agent-loop.sh \
  --max-iterations 3 \
  --model sonnet \
  --effort high
```

In the worst case, `N` iterations can make `N` Claude calls and `2N` Codex audit calls, in addition
to repeatedly running the configured deterministic commands. Model usage and charges are governed
only by the configured Claude and Codex accounts or providers. The iteration limit bounds call count,
but it does not impose a monetary cap on an individual call.

The loop exits zero only for `gate_passed`. It exits non-zero and records one of these stop reasons
in `loop-summary.json`:

- `max_iterations`: the bounded retry limit was reached.
- `no_progress`: Claude returned without changing the reviewed working tree.
- `claude_failed`: the Claude CLI turn failed operationally.
- `gate_operational_failure`: Codex did not produce a valid, usable gate result.
- `protected_files_changed`: Claude changed task, agent, verification, or workflow control files.
- `repository_history_changed`: Claude committed or otherwise changed `HEAD`; the script stops but
  does not undo the history change.

Reports are stored outside the repository in a temporary directory by default. The terminal prints
the exact `loop-summary.json` path. Use `--output-dir /absolute/path/outside/repo` to retain all
Claude logs, deterministic command logs, Codex reports, and per-iteration summaries.

Claude's available built-in tools are limited and its prompt prohibits commits, pushes, branch
creation, and network access. The script detects final protected-file and Git-history mutations,
but a prompt and tool list are not an operating-system network sandbox. Run the loop in a
network-isolated container or host when network denial is a hard requirement. Verification logs and
model prompts may contain repository data, so apply organizational data-handling policy before use.

### Manual handoff

Start Claude Code in plan mode:

```bash
claude --permission-mode plan
```

Ask Claude to implement `TASK.md`. Approve the plan, let Claude implement, and require it to run the
configured checks. Claude should leave a handoff summary but must not declare the independent gate
passed.

Before committing, review all working-tree changes:

```bash
./.codex/workflow/codex-gate.sh --uncommitted
```

After committing on a feature branch, review the complete branch against its base:

```bash
./.codex/workflow/codex-gate.sh --base main
```

Review one exact commit:

```bash
./.codex/workflow/codex-gate.sh --commit HEAD
```

Reports are written outside the repository to a temporary directory by default, so generated
evidence cannot contaminate the diff being reviewed. Pass `--output-dir /absolute/path` to retain
them elsewhere. The script rejects output directories inside the repository.

Command logs are review evidence and may be read by Codex. Verification commands must redact
credentials, tokens, personal data, and other secrets. Do not use this workflow on a repository or
log set that organizational policy does not allow Codex to inspect.

## Gate semantics

The gate passes only when all of the following are true:

1. Every configured deterministic command exits zero.
2. Deterministic commands do not change tracked or untracked review content while running.
3. Codex's test-evidence audit reports no blocking coverage or integrity gap.
4. Codex's dedicated code review reports no P0, P1, or P2 correctness, security, specification, or
   data-integrity finding.

P3 findings are recorded but do not block. Operational failures, invalid JSON, missing task files,
missing configuration, or an incomplete Git review scope block the gate.

Codex runs ephemerally. The test audit uses a read-only sandbox. The code audit uses Codex's
dedicated review mode and a structured response schema. Do not use the dangerous sandbox bypass
flag for this workflow.

## Manual feedback loop

When the gate fails, give Claude only the evidence-backed findings from `summary.json`,
`test-audit.json`, and `code-audit.json`. Claude fixes the implementation and tests, reruns its
self-checks, and hands the same task back to a fresh Codex gate run. Do not ask Codex to fix its own
findings if independent review is required.
