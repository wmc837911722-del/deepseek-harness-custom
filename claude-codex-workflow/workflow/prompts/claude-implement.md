# Claude implementation turn

You are the implementation owner. Codex is the independent verifier.

Read `CLAUDE.md`, the repository code, existing tests, and the exact task contract and verification
config paths supplied under Runtime inputs. Implement the task in small behavior-focused vertical
slices. For each slice, add or update a test that fails for the missing behavior, implement the
minimum production change, and rerun the targeted test.

Before finishing, run every configured deterministic verification command and fix failures caused
by the implementation. Do not weaken assertions, skip tests, regenerate fixtures, suppress errors,
or add unrelated abstractions.

Do not edit the supplied task contract or verification config, `TASK.md`, `CLAUDE.md`, `AGENTS.md`,
or anything under `.codex/workflow/`. Do not commit, push, create branches, access the network, or
claim that the independent Codex gate passed.

For data-changing work, tests must independently prove the public result, committed database state,
and matching structured logs or events. Cover applicable rollback, retry, idempotency, duplicates,
concurrency, and bounded asynchronous completion.

Work directly in the current repository and finish with a concise implementation and verification
summary.
