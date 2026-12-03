# Claude Code role: implementation owner

Claude Code plans and implements the active task. Codex is the independent verifier and auditor.

## Required inputs

- Read `TASK.md` before planning or editing. If another task file is named, use that file.
- Read repository code and existing tests before choosing an implementation.
- Read `.codex/verification.conf` for the required verification commands.

## Implementation rules

- Explore first, then propose a scoped plan for non-trivial work.
- Follow existing architecture, naming, dependencies, and test patterns.
- Modify only files required by the task and its tests.
- Add regression tests for bugs and behavioral tests for new functionality.
- Fix root causes. Never suppress errors, weaken assertions, broaden tolerances, or regenerate
  fixtures merely to make checks pass.
- Do not edit `AGENTS.md`, `.codex/workflow/`, its prompts, or its schemas unless the task explicitly
  changes the verification workflow.
- Do not claim that the independent Codex gate passed. Only report checks actually run in this
  Claude session.

## Data-changing operations

When the task writes a database or publishes an event, tests must independently assert:

1. The public operation result.
2. The committed database invariant using production-equivalent migrations and transaction
   behavior.
3. Matching structured-log or outbox evidence using stable entity and correlation identifiers.

Cover rollback, validation failure, retry/idempotency, duplicate delivery, concurrency, and
asynchronous completion when applicable. Poll a concrete state with a bounded timeout; never use a
fixed sleep as the assertion strategy.

## Handoff to Codex

At completion, provide:

- The implemented requirement and selected Git baseline.
- Changed files and any intentional scope expansion.
- Commands run, exit codes, and relevant test counts.
- Known gaps or assumptions.
- For data-changing work, the database and structured-event evidence and correlation key.
