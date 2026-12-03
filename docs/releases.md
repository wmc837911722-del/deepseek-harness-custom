# 从 GitHub Release 安装和更新 Harness 定制插件

使用已安装的 DeepSeek Harness Desktop。这个仓库的 [Releases](https://github.com/wmc837911722-del/deepseek-harness-custom/releases) 提供下面的定制安装包和配套工具。

## 单插件更新

Codex CLI 适配器的独立更新见 [Codex CLI v0.4.1](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/tag/codex-cli-v0.4.1)。下载该发布页的 `dsh-plugin-codex-cli-0.4.1.tgz` 与校验文件，按下方的安装方式替换。

IM 的独立更新见 [IM 定制版 5.11.0+local.weixintickets.8](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/tag/im-v5.11.0-local.8)。微信派给 Bot 的任务在出现支持的工具审批时，原私聊会收到操作说明和一次性编号。可直接回复「批准 #编号」或「拒绝 #编号」。审批与电脑端共用同一次请求。需要查看完整命令、输入内容或其他敏感细节的操作仍由电脑端审批。

Bots 的独立更新见 [Bots v1.0.5](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/tag/v1.0.5)。新建 Bot 自动获得共同职责规则，标准岗位按职称和现任部门负责人参与派单。在 Bots 聊天中一次写明多个工单编号并要求修复时，每条工单会单独交给研发。

配置了「飞书项目部」后，Bot 派单会核对飞书工作项、研发实施和本机界面操作的职责。直接在 Bots 聊天面板发给其他岗位的明确任务，也会生成转派工单，结果回到原聊天。飞书项目查询由该部门受理。通过调度员办理开发节点流转时，在原请求中写明工单编号和目标开发状态。

进行中的 Bots 聊天会在下一可处理的步骤读取用户补充。同一个聊天里能唯一对应到进行中工单的纠正会送给当前执行者。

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
