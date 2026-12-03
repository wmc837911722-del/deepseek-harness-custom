# ADR-002: Use a bounded Claude-to-Codex repair loop

## Status

Accepted for this reusable template.

## Context

The role-separated gate in ADR-001 still requires a person to copy failed audit evidence back to
Claude Code and restart verification. The handoff should be automatable without allowing either
model to approve its own work, letting an unattended failure loop forever, or letting a repair
silently change the task and audit rules.

The loop must remain local-Git based, work without a repository-hosting integration, preserve
deterministic tests as the first gate, and fail closed when either CLI is unavailable or produces
invalid output.

## Decision

Use `agent-loop.sh` as the only orchestrator. It starts a fresh Claude Code process for each
implementation or repair turn and a fresh Codex gate for each verification attempt. Claude and
Codex do not invoke each other directly.

```mermaid
stateDiagram-v2
    [*] --> Implement
    Implement: Fresh Claude implementation turn
    Implement --> Stop: Claude failure, protected mutation, or HEAD change
    Implement --> Gate
    Gate: Deterministic checks and two Codex audits
    Gate --> Pass: All checks and audits pass
    Gate --> Stop: Codex operational failure
    Gate --> Stop: Maximum attempts reached
    Gate --> Repair: Evidence-backed gate failure
    Repair: Fresh Claude repair turn
    Repair --> Stop: Claude failure, protected mutation, HEAD change, or no progress
    Repair --> Gate
    Pass --> [*]
    Stop --> [*]
```

The gate always reviews `--uncommitted` changes. Audit JSON and relevant command-log tails are
embedded into the next repair prompt; Claude cannot edit the retained report files because they are
outside the repository. The task contract, agent instructions, verification configuration, and
workflow implementation are protected by before-and-after fingerprints. Git `HEAD` is also checked
before and after every Claude turn so an accidental commit cannot leave the audit looking at an
incomplete uncommitted diff.

The default limit is six gate attempts. Neither Claude nor Codex is invoked with a monetary spending
limit. The loop stops early on pass, no working-tree progress, protected-file mutation, Git-history
mutation, Claude failure, or Codex operational failure. It never automatically commits, pushes,
resets, or reverts.

For data-changing tasks, every repair remains subject to the same three-way contract: public result,
committed database state, and matching structured log or event evidence.

## Consequences

### Positive

- Failed deterministic checks and Codex findings reach a fresh Claude repair context automatically.
- Independent implementation and verification roles remain intact.
- Retry count and fail-closed conditions bound unattended call count and loop duration.
- Retained artifacts make each decision and repair input inspectable.

### Negative

- A failing task can invoke both models and deterministic checks several times.
- Embedding audit evidence increases Claude input tokens on later turns.
- `permission-mode auto` and a restricted tool list are not an operating-system sandbox; hard
  network isolation must be supplied by the execution environment.
- A detected unauthorized commit is left for a person to inspect and recover intentionally.

### Neutral

- The loop reviews the whole uncommitted working tree, so it should run on a dedicated branch or
  worktree without unrelated edits.
- Passing the model gate is necessary but does not replace human approval where policy requires it.

## Alternatives considered

**Unbounded retry until pass**

Rejected because persistent specification, infrastructure, or model failures could run indefinitely
and repeatedly mutate the repository without a useful stopping point.

**One long shared Claude session**

Rejected because stale assumptions and accumulated context make repairs less independent and less
reproducible.

**Let Codex repair its own findings**

Rejected because the auditor would become the implementer and then evaluate its own repair.

**Desktop-window automation**

Rejected as the primary mechanism because UI focus and timing are fragile. CLI subprocesses expose
stable exit codes, log capture, and deterministic orchestration while still using the same Claude
Code and Codex engines.

## Failure handling and recovery

- Inspect `loop-summary.json` first, then the latest gate and Claude logs under its `output_dir`.
- Treat `gate_operational_failure` as an infrastructure or output-contract problem, not a code
  finding to repair automatically.
- On `repository_history_changed`, inspect the new commit or history manually; the orchestrator
  deliberately performs no destructive recovery.
- On `no_progress` or `max_iterations`, clarify `TASK.md`, fix the environment, or intervene
  manually before starting a new bounded run.

## Review criteria

Revisit this decision if the CLIs provide a native repository-agnostic handoff protocol with equal
or stronger isolation, structured evidence, bounded retries, and fail-closed behavior.

## References

- [ADR-001: Separate implementation from verification and audit](ADR-001-role-separated-verification.md)
