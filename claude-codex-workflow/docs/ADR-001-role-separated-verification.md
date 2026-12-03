# ADR-001: Separate implementation from verification and audit

## Status

Accepted for this reusable template.

## Context

An implementation agent retains the reasoning and assumptions that produced its changes. Asking the
same agent to provide the final approval increases confirmation bias and makes success depend on a
plausible narrative rather than independent evidence. Internal repositories also cannot assume a
GitHub-specific pull-request integration.

The workflow must support Java, React, Next.js, and Vue repositories while remaining small enough to
copy into an existing project. Database-changing work requires stronger evidence than unit tests or
unstructured log messages alone.

## Decision

Use a local-Git, role-separated pipeline:

```mermaid
flowchart LR
    Task["TASK.md acceptance contract"] --> Claude["Claude Code plans and implements"]
    Claude --> Diff["Selected Git change set"]
    Claude --> Checks["Deterministic test, lint, build, and integrity commands"]
    Checks --> Evidence["Exit codes and logs"]
    Evidence --> TestAudit["Codex read-only test audit"]
    Diff --> CodeAudit["Codex dedicated code review"]
    Task --> TestAudit
    Task --> CodeAudit
    TestAudit --> Gate{"All gates pass?"}
    CodeAudit --> Gate
    Checks --> Gate
    Gate -->|Yes| Deliver["Deliverable change"]
    Gate -->|No| Feedback["Evidence-backed findings"]
    Feedback --> Claude
```

Claude Code owns production code and test implementation. Deterministic commands run before model
judgment. Codex receives a fresh verification context, uses a read-only test-audit sandbox, and uses
the dedicated review command for the selected diff. Codex does not repair its own findings.

For data-changing operations, the test contract requires three independent observations: the public
result, committed database state, and matching structured event or log evidence.

## Alternatives considered

- One agent implements and self-approves: lower cost and latency, but weak independence.
- Codex reviews and immediately fixes findings: convenient, but makes the auditor the implementer
  and hides whether the original finding was resolved correctly.
- A GitHub-only PR bot: useful for public GitHub workflows, but unsuitable for internal repositories
  and local pre-commit verification.
- Model-selected tests without configured commands: flexible, but does not provide a deterministic
  minimum test floor or stable exit-code gate.

## Consequences

Positive consequences:

- The implementation and approval contexts are independent.
- The same gate runs locally or in platform-neutral CI.
- Machine-checkable exit codes and JSON reports support automation.
- Database correctness claims require reconcilable evidence.

Negative consequences:

- Each delivery uses at least two Codex calls after Claude implementation.
- A precise task contract and verification configuration are mandatory.
- Global Codex provider or plugin configuration can affect startup latency and availability.
- Findings must be handed back to Claude for another implementation cycle.

## Failure modes and mitigations

- Missing or ambiguous Git scope: require exactly one of base, commit, or uncommitted scope.
- Tests mutate reviewed content: fingerprint the working tree before and after commands and fail.
- Reports contaminate the diff: require the output directory to be outside the repository.
- Codex returns invalid output or is unavailable: fail closed with an operational failure report.
- Logs expose secrets: require verification commands to redact sensitive values.
- Database and log evidence disagree: fail the test audit; never infer one from the other.
- Asynchronous tests become flaky: poll a concrete state or event with a bounded timeout.

## Review criteria

Revisit this decision if the organization adopts a repository-agnostic trusted CI reviewer with the
same structured evidence, independent context, and fail-closed guarantees. Do not collapse the roles
merely to reduce latency without measuring the loss of defect detection.
