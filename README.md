# DeepSeek Harness 定制插件与 Bots 增强

[English](README.en.md)

一个面向 DeepSeek Harness Desktop 的第三方定制仓库。用 Codex CLI 作为模型供应方，并扩展 Bots 的聊天进度、结果直达、多 Bot 协作、任务完成触发和本机工作现场。仓库包括源码、补丁、离线测试和构建步骤，适用于 macOS 上的 DeepSeek Harness `0.2.2-rc.5`。

从本分支构建 Bots 后，打开 **Bots → 团队模板 → 研发部** 即可雇用五人团队。[岗位清单](profiles/bot-teams)还提供单独的董事长办公室主任配置。

## 仓库里的两套 Harness

- **DeepSeek Harness 定制**包括下表的 8 个模块，使用者自行安装官方 DeepSeek Harness 客户端。
- **Claude Code + Codex 验证工作流**可以单独接入 Git 项目，由 Claude Code 实现，由 Codex 审核测试证据和代码变更。包含限次修复循环、Shell 脚本、JSON Schema 和离线测试。 [工作流文档](claude-codex-workflow/README.md)

## DeepSeek Harness 定制模块

| 目录 | 内容 |
| --- | --- |
| [dsh-bot-skill-catalog](dsh-bot-skill-catalog) | Bots `0.21.0` 的累计定制。含角色技能、委派、协作、事件触发、工作现场、应用目录和需求看板 |
| [dsh-plugin-codex-cli](dsh-plugin-codex-cli) | Codex CLI 模型适配器、模型目录和推理档位选择 |
| [dsh-plugin-git-env](dsh-plugin-git-env) | 跨终端和子进程保留 Git 配置 |
| [dsh-plugin-macos-sidebar-rail](dsh-plugin-macos-sidebar-rail) | macOS 收起主侧边栏时保留图标导航 |
| [dsh-weixin-ticket-replies](dsh-weixin-ticket-replies) | `@xmanrui/dsh-im` 的任务回报和多媒体衔接补丁 |
| [dsh-secretary](dsh-secretary) | 在本地使用自有连接器的秘书辅助脚本和媒体处理 |
| [dsh-meegle-scm](dsh-meegle-scm) | 使用自有项目配置的 Meegle 工作项辅助脚本 |
| [dsh-bot-avatars](dsh-bot-avatars) | 自定义 Bot 头像素材 |

## 安装发布版

本仓库的 [GitHub Releases](https://github.com/wmc837911722-del/deepseek-harness-custom/releases) 提供 Bots、IM 定制版、Codex CLI、Git 环境和 macOS 侧栏的安装包，以及独立的配套工具源码包。下载所需版本，在 Harness 插件面板用本地路径安装。左下角 Bots 版本号指向对应发布页。 [安装与更新说明](docs/releases.md)

## 构建与安装

在仓库根目录运行，依赖 Node.js、npm、Python 3.12 或更新版本，以及 `patch`。

```sh
build_dir="$(mktemp -d)"
npm pack @kadaliao/dsh-bots@0.21.0 --ignore-scripts --pack-destination "$build_dir"
python3 dsh-bot-skill-catalog/build.py "$build_dir/kadaliao-dsh-bots-0.21.0.tgz" "$build_dir"
for plugin in dsh-plugin-codex-cli dsh-plugin-git-env dsh-plugin-macos-sidebar-rail
do
  (cd "$plugin" && npm pack --ignore-scripts --pack-destination "$build_dir")
done
```

Bots 构建脚本校验上游 tarball 的 SHA-256。脚本最后输出生成的包位置。可以在 Harness 的「插件」面板中按绝对路径安装，或使用 `dsh plugin --profile desktop add /absolute/path/to/plugin.tgz --ignore-scripts`。替换已经运行的桌面插件前先结束手头任务，安装后打开 Harness 核对插件版本。

IM 定制包见 [从上游构建](dsh-weixin-ticket-replies/BUILD_FROM_UPSTREAM.md)。项目专用技能可以通过本机 `DSH_PROJECT_SKILLS_DIR` 指定技能目录。桌面显示偏好见 [配置示例](profiles/desktop.example.patch.yml)。Codex CLI 安装与登录见 [插件说明](dsh-plugin-codex-cli/README.md)；在插件内使用的是当前机器上已经登录的 Codex CLI。

## 常见问题

**需要替换整个 DeepSeek Harness 应用吗？** 在现有 Harness 的插件面板安装需要的插件。Bots 和消息渠道使用基于上游 npm 包重建的定制包。

**Codex CLI 插件怎么使用自己的账号？** 在本机用 Codex CLI 登录，然后在 Harness 的模型选择器中选「Codex CLI」。插件目录包含模型发现、推理档位和工具调用的配置说明。

**工作现场能看哪些画面？** 支持当前任务关联的 Harness 内嵌浏览器，以及计算器已授权操作的快照。外部 Chrome 显示操作请求状态。

**任务可以怎样触发后续工作？** 给指定任务绑定同一 Bot 的启用计划。任务成功完成后触发一次。

## 验证

```sh
(cd dsh-plugin-codex-cli && node --test)
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  dsh-plugin-git-env/test/verify-provider.mjs
```

Bots 目录的 `test/` 包含按客户端文件或解包路径执行的独立测试。原始上游版权和许可证随对应目录的声明保留。
