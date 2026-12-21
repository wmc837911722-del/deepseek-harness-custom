# 从 GitHub Release 安装和更新 Harness 定制插件

使用已安装的 DeepSeek Harness Desktop。这个仓库的 [Releases](https://github.com/wmc837911722-del/deepseek-harness-custom/releases) 提供下面的定制安装包和配套工具。

## Mac 与 Windows 一键包

[下载和操作说明](one-click.md)。[v1.1.3](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/tag/v1.1.3) 的 Mac 包含七个插件，Windows 包含六个。两端共用下表前六个插件，侧栏仅用于 macOS。两端使用官方 Desktop 的插件管理器和内置运行时。安装前执行来源、架构、版本和文件校验。仅在安装、升级、修复或回滚时写本地插件配置。

## Rust 插件版本

从 v1.1.0 标准安装升级时，安装器会更新五个插件，新增 CodingNS，保留已通过校验的 macOS 侧栏。下表列出 v1.1.3 安装包内的版本。

插件在宿主进程中按需加载各自的 Rust/Wasm 内核。消息通道、会话、任务、模型和权限相关的新规则见各插件说明。此轮仍有部分上游业务在 JavaScript 中运行，例如第三方频道命令、工作流调度和 CodingNS 的各供应商会话编排。用打包后实际执行的路由核对迁移范围，不能仅依据包内存在 Wasm 文件判定全部完成。

| 包 | 版本 | 核对重点 |
| --- | --- | --- |
| Bots | 1.1.3 | 建部、岗位、模型、研发部模板、技能、协作、权限与回传 |
| IM | 5.11.0+local.weixintickets.13 | 文件图片、审批、投递、重试与恢复 |
| Codex CLI | 0.5.4 | 模型目录、工具证据、会话隔离、重试、命令菜单 |
| 多助手工作台 | 1.10.5 | 多助手协议、分屏、账号、项目、终端和 Windows 升级 |
| Git 环境 | 0.2.2 | 子进程与原生终端配置 |
| CodingNS | 0.3.0-rc.3+local.harness.4 | 模型选择、会话归属、授权、配额和后台投递 |
| macOS 侧栏 | 0.1.4 | 窗口拖动、交互元素、收起导航 |

## 从源码构建与验收

先按[根目录构建说明](../README.md#构建与安装)准备 Rust、工作台及 Go 依赖，安装 `jq`、Git 和 Bash，准备 IM 锁定的 npm 依赖与 Harness 安装所需的 pnpm 缓存。验收脚本使用临时 Desktop 配置安装候选包并逐文件核对。输出路径应是新目录。使用固定版本的官方 Codingns4DSH npm 包作为第三份上游输入。真实桌面操作、外部模型和实际消息渠道需要另行验证。

```sh
npm pack @jingyi0605/codingns4dsh@0.3.0-rc.3 --ignore-scripts
python3 -B scripts/verify_release.py /path/to/kadaliao-dsh-bots-0.21.0.tgz /path/to/im.7.tgz /path/to/verified --codingns jingyi0605-codingns4dsh-0.3.0-rc.3.tgz
```

从已通过组合验收的目录生成安装包并检查压缩包内容，使用下面两条命令。

```sh
python3 -B scripts/release.py /path/to/output --verified /path/to/verified
python3 -B scripts/test_archives.py /path/to/output
```

GitHub Actions 在 main 推送、PR 及版本标签上执行构建、插件回归与 Windows 官方 CLI 隔离安装。仅与 Bots VERSION 对应的 v 标签触发发布，两个平台检查通过后才上传附件。发布包不包含账号、个人配置、企业工单和会话记录。

记录清单包含源码提交、工作树是否有改动、上游摘要、构建环境和归档摘要。正式保留的候选包应来自干净提交。Bots 的基础补丁各对应一个上游文件，角色、任务交接、技能与主题的源码单独维护。工具注册及页面接口由对应测试覆盖。

切换前确认无运行中的任务，退出桌面端。切换时保留原始安装包、配置和投递账本。回退时用原始安装包恢复原版本。投递准备记录是增量表，旧版不消费它，不能用旧数据库覆盖新账本。新版只能恢复已经留下可验证关联的工单，不能推测历史工单的接收人。

浏览器的独立 Playwright 配置与原生桌面控制授权分开显示。测试 Bot 的交互模板未在本会话挂载时，面板会注明桌面操作 Bot 是否另有浏览器配置。实际连接状态看负责人自己的应用列表。

### 手机微信附件

手机可以单发图片、文件，也可以随消息附上说明。普通文件按流写入，下载不完整时停止提交。处理中的问题或审批需要单独用文字回答。此时发送附件会收到重发提示，附件和随附文字不会作为答案或批准指令。

优先将文件和用途一起发出。先发附件、后发说明时，同一微信来源、同一 Bot 和会话可明确选择之前的文件名、附件 ID 或图片 ID。文件重名时须指定唯一 ID。后续消息不会自动带上此前的附件。单次派单最多十张图，超过时需要分批。历史选择受本机消息和附件保留范围限制，不能还原已清除的附件。

已保存工单的恢复保留附件引用和回传关联。若手机已发送但桌面尚未完成接收就中断，不能保证文件已落盘。未核实状态前不会自动重放外部操作。

## 历史单插件更新

Codex CLI 适配器 `0.4.4` 在提示中给出多行工具参数的 JSON 写法。参数无效时，适配器把具体原因反馈给模型，重新生成并校验整批调用。按下方方式替换 `dsh-plugin-codex-cli-0.4.4.tgz`，校验文件随发布包提供。 [Codex CLI v0.4.4](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/tag/codex-cli-v0.4.4)

IM 的独立更新见 [IM 定制版 5.11.0+local.weixintickets.8](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/tag/im-v5.11.0-local.8)。微信派给 Bot 的任务在出现支持的工具审批时，原私聊会收到操作说明和一次性编号。可直接回复「批准 #编号」或「拒绝 #编号」。审批与电脑端共用同一次请求。需要查看完整命令、输入内容或其他敏感细节的操作仍由电脑端审批。

Bots `1.0.7` 优化了定时任务卡片。卡片显示可读的重复计划摘要，完整规则可以展开，长规则和指令会在面板内换行。 [Bots v1.0.7](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/tag/v1.0.7)

收到请求的 Bot 根据实际岗位、部门和对话上下文理解职责范围。职责外的工作由该 Bot 调用派单工具创建真实工单，并把原请求中的授权限制带到对应部门。新建 Bot 自动获得同一职责规则。

进行中的 Bots 聊天会在下一可处理的步骤读取用户补充。Bot 根据当前聊天的工单上下文决定更新哪条任务。直接回复工单会把补充送给它的执行者。

在自己的 Harness 配置覆写 `id: bots`，并保留 `config` 里的现有字段。加入 `defaultAutoApprove: true` 后，新建 Bot 默认开启「自动批准工具调用」。可在各 Bot 的「审批」设置中单独关闭。关闭自动批准的 Bot 创建下属时，下属也从关闭状态开始。

同一份 `config` 中的 `defaultFullAccess: true` 会为 Bot 主会话、讨论和任务提供完全文件和 Shell 访问。现有会话在宿主加载或恢复时应用。Bot 的「审批」面板显示生效权限，通用会话菜单沿用原生预设。手动调整单个会话的权限仍然有效，需要用户判断的问题仍由 Harness 提示。

可在同一份 `config` 中加入 `screenshotApps: [com.apple.calculator, com.apple.finder, com.apple.preview, com.apple.textedit]`，为所有 Bot 开启所列原生应用的只读截图。截图时，系统可能在后台打开目标应用。计算器可直接截图。访达、预览和文本编辑可能显示本地文件，分享画面给模型前会请求确认。屏幕录制权限由 macOS 管理。点按和输入仍由指定负责人审批，浏览器画面可在会话的「工作现场」查看。

## 安装包清单

| 插件 | `v1.0.0` 发布页附件 |
| --- | --- |
| Bots | `kadaliao-dsh-bots-1.0.0.tgz` |
| IM 定制版 | `xmanrui-dsh-im-5.11.0+local.weixintickets.7.tgz` |
| Codex CLI 适配器 | `dsh-plugin-codex-cli-0.3.3.tgz` |
| Git 环境 | `dsh-plugin-git-env-0.1.0.tgz` |
| macOS 侧栏 | `dsh-plugin-macos-sidebar-rail-0.1.1.tgz` |

`harness-custom-tools-aa54b98.tar.gz` 包含秘书辅助脚本、Meegle 工具、Bot 头像、Claude Code + Codex 工作流和桌面配置示例。下载后解压，按各目录 README 使用。

## 下载并校验

从 [v1.0.0 发布页](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/tag/v1.0.0) 下载到一个长期保留的本机目录。使用 GitHub CLI 时可以一次下载所有附件。

```sh
download_dir="$PWD/harness-v1.0.0"
mkdir -p "$download_dir"
gh release download v1.0.0 --repo wmc837911722-del/deepseek-harness-custom --dir "$download_dir"
(cd "$download_dir" && shasum -a 256 -c SHA256SUMS)
```

## 安装或更新

在 Harness 的「插件 → 添加插件」中选择下载的 `.tgz`。如果使用终端，先结束手头任务并退出 Harness，用下面的命令替换需要更新的插件，然后再打开 Harness。将参数换成要安装的那个文件。

```sh
dsh plugin --profile desktop add "$download_dir/dsh-plugin-codex-cli-0.3.3.tgz" --ignore-scripts
```

macOS 上如果 `dsh` 尚未加入 PATH，可以使用官方客户端自带的 CLI。

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add "$download_dir/dsh-plugin-codex-cli-0.3.3.tgz" --ignore-scripts
```

插件沿用各自的包名及版本。已有同名插件直接用选中的发布包替换，原有 Bot 会话和本机设置继续沿用。公开 IM 安装包与早期本机 IM 包使用同一个版本号，下载后用 `SHA256SUMS` 确认归档来源。Codex CLI 登录和各渠道账号继续由本机配置管理。

## 复测 Wasm 性能

将可信的两套插件分别解包到两个独立目录，按 npm 包名保留子目录（含作用域）。用同一 Node 运行下列命令。脚本会加载两套本地适配器，输入为合成数据，无需提供真实配置、会话或模型。

```sh
node scripts/benchmark-wasm.mjs /path/to/baseline/node_modules /path/to/candidate/node_modules 9 > comparison.json
node scripts/benchmark-wasm.mjs /path/to/baseline/node_modules /path/to/candidate/node_modules 9 --natural > natural.json
```

每轮交替先后顺序，每项使用新进程。短调用预热 100 次并对比结果摘要，再计时 1000 次。每项取多轮 p50 和 p95 的中位数。大请求场景在预热后投影一条 2 MiB ASCII 消息，1.25 秒后两端均调用 GC，再回放并核对内容。加上 `--natural` 后单独运行大请求，不显式触发 GC，观察相同等待时间后的实际占用。RSS 含 Node 与加载的模块，无法直接推算整个桌面应用的常驻内存或在线模型耗时。
