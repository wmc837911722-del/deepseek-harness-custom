# 从 GitHub Release 安装和更新 Harness 定制插件

使用已安装的 DeepSeek Harness Desktop。这个仓库的 [Releases](https://github.com/wmc837911722-del/deepseek-harness-custom/releases) 提供下面的定制安装包和配套工具。

## 单插件更新

Codex CLI 适配器的独立更新见 [Codex CLI v0.3.5](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/tag/codex-cli-v0.3.5)。下载该发布页的 `dsh-plugin-codex-cli-0.3.5.tgz` 与校验文件，按下方的安装方式替换。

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
