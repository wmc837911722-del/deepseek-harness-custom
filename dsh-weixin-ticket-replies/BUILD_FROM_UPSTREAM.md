# Rebuild the IM plugin from upstream

Use Python 3.12 or later, Node.js 22.19 or later, npm, a Rust toolchain with the `wasm32-unknown-unknown` target, and a `patch` command supporting `--batch` and `-F`. Run these commands from the repository root.

```sh
build_dir=$(mktemp -d)
gh release download v1.0.0 --repo wmc837911722-del/deepseek-harness-custom \
  --dir "$build_dir" --pattern 'xmanrui-dsh-im-5.11.0+local.weixintickets.7.tgz'
python3 dsh-weixin-ticket-replies/build_from_upstream.py \
  "$build_dir/xmanrui-dsh-im-5.11.0+local.weixintickets.7.tgz" "$build_dir/dist"
```

The builder invokes `python3 scripts/build_rust.py im` and includes the adapter and engine in `lib/rust-core.mjs` and `lib/dsh_core.wasm`. The host bundle and source adapters share this asset. The plugin needs no separate runtime installation.

The builder verifies the archive against the SHA-256 of the original build input or this repository's published `.7` package. It applies the source changes and rebuilds the client and host with the pinned npm dependency lock. It prints the SHA-256 and path of the `5.11.0+local.weixintickets.13` package. Install that file through Harness's local plugin installation flow. Keep generated packages and dependencies outside the repository.

For offline builds, cache the locked Cargo dependencies and Rust target first. You can pass `--node-modules /path/to/prepared/node_modules`. The dependency directory must match `upstream-build-lock.json` for equivalent results.

The source delta is based on [xmanrui/dsh-im](https://github.com/xmanrui/dsh-im) version 5.11.0. Upstream portions are covered by its [MIT license](./LICENSE.upstream).

## Entry points and tests

For the current build, use `build_from_upstream.py`. The host entry point comes from the verified .7 baseline plus the `install.mjs` hunk of `ticket-approval.patch`. The builder applies the mobile inbound and streaming patches, followed by lazy-host.patch and channel-policy.patch, then overlays the current capture, handoff, ledger, approval and delivery adapters. The standalone `install.mjs` in this directory belongs to the historical `build_dispatch.py` path for .4 to .5.

The .13 adapter moves shared access decisions, local command permissions, batch input, approval selection, answer parsing and session navigation into rust/src/im/channel.rs, interaction.rs and conversation.rs. Workspace edits, bot binding uniqueness, per-session model and reasoning selection, and provider acknowledgements use workspace.rs. Approval expiry and failed answer recovery use interaction.rs. The Weixin adapter uses mobile.rs for attachment captions, sequence ordering, retry rules, reply text, outbound history matching, session changes and delivery errors. The host holds opaque credentials, media streams, JS tokens, SDK calls, timers and translated UI. The UI and host still share the access settings schema. Other upstream code, including individual channel commands, directory provisioning, account lifecycle and parts of workspace management, remains JavaScript.

Run tests against unpacked candidates from the repository root. The integration tests require the Bots build containing `lib/delivery-bridge.mjs`. They create isolated fixtures and use a simulated channel. Omitting either candidate path fails the integration suite.

```sh
DSH_IM_PACKAGE=/path/to/unpacked-im/package \
DSH_BOTS_PACKAGE=/path/to/unpacked-bots/package \
node --test dsh-weixin-ticket-replies/test/*.test.mjs
```

## Rust and host responsibilities

The modules in `rust/src/im` handle source attestation, turn transitions, ticket and route validation, approval policy, media selection, report visibility, summary evidence, receipt keys and ledger transitions. The host owns SQLite connections and atomic writes, asynchronous approval and send callbacks, file streams, native cryptography, and Harness event subscriptions. Attachment bytes and media decryption keys stay in the host. JavaScript preserves the existing UTF-16 preview truncation and locale collation for durable summary keys.

Run the core tests with `cargo test --lib --no-default-features --features im`. The integration suite above uses the packed Rust engine and synthetic inputs.

## Recovery

IM records the verified route in its private SQLite ledger before Bots saves the root ticket. Bots persists an opaque dispatch key with that ticket. A successful tool result or a later restart can bind the two records only when the identifiers, scope, parties, panel and creation time agree. A mismatch or expired handoff requires review. A missing snapshot is retried for up to seven days. Unknown transmission outcomes remain blocked for verification.

IM uses version 1 of the `botDeliveryReports` service to query committed tickets, approval chains and public messages. Ticket and reply writes publish `bots/delivery-changed`. A one-minute reconciliation covers missed events. Older Bots packages retain the file reader and result-based binding. Historical tickets without a preparation record are never inferred into a new binding during recovery.

## Windows ledger

On Windows the plugin uses Windows PowerShell to check the owner and access
rules of the ledger directory and existing database files before opening
SQLite. Use a private per-user DSH_HOME on a local volume. Links, aliases of
other files and unverifiable shared permissions are rejected. The check does
not change access rights. The delivery and recovery policies use the same
bundled Rust engine on both platforms.
