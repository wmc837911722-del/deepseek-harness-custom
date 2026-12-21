# DeepSeek Harness 定制插件与 Bots 增强

[English](README.en.md)

一个面向 DeepSeek Harness Desktop 的第三方定制仓库。用 Codex CLI 作为模型供应方，并扩展 Bots 的聊天进度、结果直达、多 Bot 协作、任务完成触发和本机工作现场。仓库包括源码、补丁、离线测试和构建步骤，本地组合验收使用 macOS 上的 DeepSeek Harness `0.3.0-rc.4`。

## 一键安装 DeepSeek Harness 定制插件

[v1.1.3 正式版](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/tag/v1.1.3) 新增 CodingNS。Mac 包含 7 个插件，Windows 包含 6 个。首次安装和从 v1.1.0 升级都用下方安装包。

| 平台 | 下载安装包 | 解压后双击 |
| --- | --- | --- |
| Mac（Apple 芯片或 Intel） | [DeepSeek-Harness-Mac.zip](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/latest/download/DeepSeek-Harness-Mac.zip) | `Install.command` |
| Windows 64 位 | [DeepSeek-Harness-Windows.zip](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/latest/download/DeepSeek-Harness-Windows.zip) | `Install.cmd` |

安装官方 DeepSeek Harness Desktop **0.3.0-rc.4** 并至少启动一次，等任务结束后完全退出。解压整个 ZIP 后运行 Install。首次使用可能联网获取依赖，无需 Rust 编译器。启动 Harness 后按需配置模型 CLI、登录和渠道授权。[查看自检、升级、回滚与平台限制](docs/one-click.md)。

打开 **Bots → 团队模板 → 研发部** 即可雇用五人团队。[岗位清单](profiles/bot-teams)还提供单独的董事长办公室主任配置。

## 仓库里的两套 Harness

- **DeepSeek Harness 定制**包括下表的 10 个模块，使用者自行安装官方 DeepSeek Harness 客户端。
- **Claude Code + Codex 验证工作流**可以单独接入 Git 项目，由 Claude Code 实现，由 Codex 审核测试证据和代码变更。包含限次修复循环、Shell 脚本、JSON Schema 和离线测试。 [工作流文档](claude-codex-workflow/README.md)

## DeepSeek Harness 定制模块

| 目录 | 内容 |
| --- | --- |
| [dsh-bot-skill-catalog](dsh-bot-skill-catalog) | Bots `0.21.0` 的累计定制。含角色技能、委派、协作、事件触发、工作现场、应用目录和需求看板 |
| [dsh-codingns](dsh-codingns) | Codingns4DSH 的会话恢复、模型选择、授权、配额和后台投递适配 |
| [dsh-plugin-agent-workbench](dsh-plugin-agent-workbench) | 多助手、项目、账号、会话和终端，含 Windows 桥接工具 |
| [dsh-plugin-codex-cli](dsh-plugin-codex-cli) | Codex CLI 模型适配器、模型目录和推理档位选择 |
| [dsh-plugin-git-env](dsh-plugin-git-env) | 跨终端和子进程保留 Git 配置 |
| [dsh-plugin-macos-sidebar-rail](dsh-plugin-macos-sidebar-rail) | macOS 收起主侧边栏时保留图标导航 |
| [dsh-weixin-ticket-replies](dsh-weixin-ticket-replies) | `@xmanrui/dsh-im` 的任务回报和多媒体衔接补丁 |
| [dsh-secretary](dsh-secretary) | 在本地使用自有连接器的秘书辅助脚本和媒体处理 |
| [dsh-meegle-scm](dsh-meegle-scm) | 使用自有项目配置的 Meegle 工作项辅助脚本 |
| [dsh-bot-avatars](dsh-bot-avatars) | 自定义 Bot 头像素材 |

## Rust 内核

[Cargo.toml](Cargo.toml) 和 [rust/src](rust/src) 管理业务规则。桌面插件通过自带的 WebAssembly 调用 Rust。脚本工具通过本机 `dsh-tools` 的标准输入和输出交换 JSON。Rust 源码、依赖版本与构建脚本随仓库维护。打好的桌面插件可以直接加载，无需在目标机器安装 Rust。

| Rust 模块 | 负责的规则 |
| --- | --- |
| `codingns` | 旧会话归属、模型和档位解析、委派绑定、原生授权、配额窗口、投递与句柄回收 |
| `installer` | 两端适配范围、插件列表、升级策略、安装校验与回滚判断 |
| `bots` | 建部与任命、部门可见性、模型继承与授权、协作、调查证据、技能匹配、附件选择和事件触发 |
| `im` | 手机入口的来源校验、文件与图片交接、审批、回执、投递和恢复判断 |
| `codex` | 模型目录、协议投影、命令选项、会话、重试和工具证据 |
| `workbench` | 助手协议、账号、项目、终端、会话状态与 Git 配置 |
| `git-env` | Git 子进程继承配置筛选，工作台共用同一份规则 |
| `tools` | 联系人绑定、只读消息与媒体规则、Meegle 筛选及审查流程 |

Harness 入口、事件订阅、数据落盘、MCP 与外部 CLI 调用、系统窗口和界面仍保留宿主适配。macOS 侧栏为样式插件。Windows 终端桥接使用 Go，macOS 原生媒体预览使用 Swift。上游 Bots、IM 和 CodingNS 按固定校验值重建。部分上游业务仍由 JavaScript 执行，当前源码的迁移范围见[组合验收步骤](docs/releases.md)。Bots 的 `overlays/` 每个补丁直接对应一个上游文件。

## 手动安装与配套脚本

以一键包为主，历史 [GitHub Releases](https://github.com/wmc837911722-del/deepseek-harness-custom/releases) 包含部分独立插件。手动安装单个插件时，在 Harness 插件面板选择对应的本地 .tgz。左下角 Bots 版本号指向对应发布页。 [安装与更新说明](docs/releases.md)

## 构建与安装

在仓库根目录运行。使用稳定版 Rust、Node.js 22.19 或更新版本、npm、Python 3.12 或更新版本和支持 `-F` 的 `patch`。构建工作台还需要 Go 1.24 或更新版本。首次构建先准备工具链和依赖。

```sh
rustup target add wasm32-unknown-unknown
cargo fetch --locked
python3 scripts/build_rust.py
(cd dsh-plugin-agent-workbench && npm ci --include=dev --ignore-scripts && npm run build && npm run build:windows)
build_dir="$(mktemp -d)"
npm pack @kadaliao/dsh-bots@0.21.0 --ignore-scripts --pack-destination "$build_dir"
python3 dsh-bot-skill-catalog/build.py "$build_dir/kadaliao-dsh-bots-0.21.0.tgz" "$build_dir"
for plugin in dsh-plugin-agent-workbench dsh-plugin-codex-cli dsh-plugin-git-env dsh-plugin-macos-sidebar-rail
do
  (cd "$plugin" && npm pack --ignore-scripts --pack-destination "$build_dir")
done
```

仅构建单个领域时，可以给 `scripts/build_rust.py` 传入上表中的领域名。单独构建 Git 环境插件时运行 `python3 scripts/build_rust.py git-env`。使用 `npm pack --ignore-scripts` 之前必须显式生成 Rust 文件。独立部署工具时，连同生成的 `rust_core.py` 和目标平台的 `dsh-tools` 一起复制。工作流只需复制构建后的整个 `workflow/` 目录。

Bots 构建脚本校验上游 tarball 的 SHA-256。脚本最后输出生成的包位置。可以在 Harness 的「插件」面板中按绝对路径安装，或使用 `dsh plugin --profile desktop add /absolute/path/to/plugin.tgz --ignore-scripts`。替换已经运行的桌面插件前先结束手头任务，安装后打开 Harness 核对插件版本。

IM 定制包见 [从上游构建](dsh-weixin-ticket-replies/BUILD_FROM_UPSTREAM.md)。项目专用技能可以通过本机 `DSH_PROJECT_SKILLS_DIR` 指定技能目录。桌面显示偏好见 [配置示例](profiles/desktop.example.patch.yml)。Codex CLI 安装与登录见 [插件说明](dsh-plugin-codex-cli/README.md)；在插件内使用的是当前机器上已经登录的 Codex CLI。

## 常见问题

**需要替换整个 DeepSeek Harness 应用吗？** 在现有 Harness 的插件面板安装需要的插件。Bots 和消息渠道使用基于上游 npm 包重建的定制包。

**Codex CLI 插件怎么使用自己的账号？** 在本机用 Codex CLI 登录，然后在 Harness 的模型选择器中选「Codex CLI」。插件目录包含模型发现、推理档位和工具调用的配置说明。

**工作现场能看哪些画面？** 支持当前任务关联的 Harness 内嵌浏览器，以及计算器已授权操作的快照。外部 Chrome 显示操作请求状态。

**任务可以怎样触发后续工作？** 给指定任务绑定同一 Bot 的启用计划。任务成功完成后触发一次。

## 验证

```sh
cargo fmt --all -- --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
(cd dsh-plugin-codex-cli && npm test)
(cd dsh-plugin-agent-workbench && npm test)
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  dsh-plugin-git-env/test/verify-provider.mjs
```

Bots 目录的 `test/` 包含按客户端文件或解包路径执行的独立测试。原始上游版权和许可证随对应目录的声明保留。

构建七个插件并在临时 Desktop 配置中做离线安装和回归，请参见[组合验收步骤](docs/releases.md)。
