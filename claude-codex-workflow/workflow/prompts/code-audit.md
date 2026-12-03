# Independent code audit

Review only the selected Git change set against the task contract. Do not modify files.

Find concrete defects in correctness, security, authorization, transaction behavior, concurrency,
error handling, compatibility, specification coverage, and tests. Check for unintended changes
outside scope. Report evidence and a practical repair direction. Do not report pure style opinions.

For data-changing work, verify that implementation and tests keep the public result, committed
database state, and structured logs/events consistent. Flag success logging before commit, missing
correlation fields, duplicate side effects, non-idempotent retries, partial writes, and misleading
rollback/failure events. Strict crash-window consistency requires an atomic handoff such as a
transactional outbox and stable event-ID deduplication.

Set `gate` to `fail` for any P0, P1, or P2 finding. P3 findings are non-blocking. Return only JSON
matching the supplied schema.
