# DeepSeek Harness custom plugins and Bots extensions

[简体中文](README.md)

This independent repository contains custom plugins, source patches, and offline tests for DeepSeek Harness Desktop on macOS and Windows. It adds a Codex CLI model provider and extends the Bots panel with task progress, one-click results, multi-Bot collaboration, completion-triggered routines, and a local work preview. The combined local build targets Harness `0.3.0-rc.4` on macOS.

## Download

[Mac installer](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/latest/download/DeepSeek-Harness-Mac.zip) · [Windows installer](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/latest/download/DeepSeek-Harness-Windows.zip)

Install and open the official Desktop 0.3.0-rc.4 once. Finish active tasks and fully exit, including the tray. Extract the complete ZIP. Double-click **Install.command** on Mac or **Install.cmd** on Windows. Reopen Desktop. The initial install may need network access for npm dependencies. The host supplies Node. No Rust compiler is required. Configure upstream CLIs, sign-in and channel access separately.

Use **Manage** to inspect versions and integrity or **Rollback** to restore the last plugin snapshot. Downloads are unsigned. The macOS sidebar and native desktop controls are platform specific. Standalone tools require their own dependencies, credentials and configuration. See [the installation guide](docs/one-click.md).

Open **Bots → Team templates → Engineering** to hire the five-person team. The [role profiles](profiles/bot-teams) include Chinese prompts, avatars, and a separate profile for the director of the chairman’s office.

## Two independent projects

- **DeepSeek Harness customizations** are the ten modules listed below. Install the vendor's Desktop application separately.
- **Claude Code + Codex verification workflow** is a standalone Git workflow. It separates implementation from test and diff review and includes a bounded repair loop, shell scripts, JSON schemas, and offline tests. [Workflow guide](claude-codex-workflow/README.md)

## DeepSeek Harness components

- [Bots extensions](dsh-bot-skill-catalog) patch upstream `@kadaliao/dsh-bots` 0.21.0. They also cover the app directory, the requirements board, role defaults, and chat scrolling.
- [Codingns4DSH](dsh-codingns) uses a Rust core for routing, session ownership, permissions, quotas and background delivery. Some upstream JavaScript business rules remain. Starting with [v1.1.3](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/tag/v1.1.3), both installers include CodingNS. Use the same installer for a fresh install or an upgrade from v1.1.0.
- [Agent workbench](dsh-plugin-agent-workbench) integrates multiple assistants, terminals and projects.
- [Codex CLI provider](dsh-plugin-codex-cli) discovers models and reasoning levels from a signed-in local Codex CLI.
- [Git environment integration](dsh-plugin-git-env) preserves inherited Git settings in Harness subprocesses.
- [macOS sidebar rail](dsh-plugin-macos-sidebar-rail) keeps navigation icons available when the native sidebar is collapsed.
- [Messaging patches](dsh-weixin-ticket-replies) extend task delivery and media handling in the upstream messaging plugin.
- [Secretary helpers](dsh-secretary), [Meegle helpers](dsh-meegle-scm), and [avatar assets](dsh-bot-avatars) are optional.

## Rust build

Install Rust, Python 3.12+, Node.js 22.19+, npm and patch. The Windows terminal bridge also requires Go 1.24+. Run these commands from the checkout root before packing with scripts disabled.

```sh
rustup target add wasm32-unknown-unknown
cargo fetch --locked
python3 scripts/build_rust.py
cargo test --locked
(cd dsh-plugin-agent-workbench && npm ci --include=dev --ignore-scripts && npm run build && npm run build:windows)
```

The Rust modules under [rust/src](rust/src) implement Bot, IM, provider, workbench and local tool policies. The build stages a portable WebAssembly module and loader in each host package that needs them. The sidebar remains a stylesheet. The Python tools require the generated `rust_core.py` and a native `dsh-tools` built for the destination. Copy the verification workflow with its own native binary. See the [combined verification instructions](docs/releases.md) for cache prerequisites and isolated installation.

## Install

Get the five plugin tarballs and the optional companion tools archive from [GitHub Releases](https://github.com/wmc837911722-del/deepseek-harness-custom/releases). The Bots version in the sidebar links to its matching release. See the [release asset list and update commands](docs/releases.md).

Follow the [build and installation commands](README.md#构建与安装) to package the selected plugins. Install a built tarball through Harness Desktop or the `dsh plugin` command. Host, provider, and project configuration belong to your local environment. See the [IM build guide](dsh-weixin-ticket-replies/BUILD_FROM_UPSTREAM.md) and the [desktop profile example](profiles/desktop.example.patch.yml) for optional settings.

## FAQ

### What can the work preview display?

It can show a task-owned embedded Harness browser and a snapshot from an approved Calculator operation. External Chrome has action status.

### How are completion-triggered routines scoped?

A rule binds an explicitly selected task to an enabled routine for the same Bot. A successful completion triggers the routine once.

### Does the Codex CLI provider need a separate API key?

The adapter uses the local Codex CLI login. Follow the [provider guide](dsh-plugin-codex-cli/README.md) for setup, model selection, and offline tests.
