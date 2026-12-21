## 一键安装 DeepSeek Harness 定制插件 v1.1.3

**只需下载与你的系统对应的一个 ZIP。** 首次安装与从 v1.1.0 升级使用同一入口。

| 平台 | 下载安装包 | 解压后双击 |
| --- | --- | --- |
| Mac（Apple 芯片或 Intel） | [DeepSeek-Harness-Mac.zip](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/download/v1.1.3/DeepSeek-Harness-Mac.zip) | `Install.command` |
| Windows（64 位） | [DeepSeek-Harness-Windows.zip](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/download/v1.1.3/DeepSeek-Harness-Windows.zip) | `Install.cmd` |

1. 安装官方 **DeepSeek Harness Desktop 0.3.0-rc.4**，至少启动一次完成初始化。安装包只包含定制插件。
2. 等待任务结束，从菜单或系统托盘完全退出 Harness。**完整解压 ZIP**，保留同目录下的所有文件。
3. 双击上表中的安装文件。看到“安装和校验完成”或“全部插件均已安装并通过校验”后，重新打开 Harness。

安装器复用 Desktop 自带的 Node 和插件管理器，无需管理员权限、Rust 或手动编译。首次安装可能联网获取 npm 依赖。安装脚本和 Windows 辅助程序未做商业签名。如果系统弹出安全提示，请先核对下载来源和 [SHA256SUMS](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/download/v1.1.3/SHA256SUMS)，保留系统安全保护。

## 本版变化

- Mac 和 Windows 均包含 Bots、IM、Codex CLI、Git 环境、多助手工作台和新增的 CodingNS。Mac 另含侧栏插件。从 v1.1.0 标准安装升级会更新五个插件并新增 CodingNS。
- 更多任务分派、消息处理、模型选择和会话恢复规则由 Rust/WebAssembly 执行。插件按需加载，实际内存占用会随使用场景变化。Windows 包内的 `Memory` 目录提供内存对比脚本。
- Codex 等外部助手需要单独安装相应 CLI 并登录，微信等消息渠道需要授权。macOS 原生操作需系统授权。Windows 已验证 x64 客户端，随包提供 x64 和 ARM64 辅助程序，原生 ARM64 客户端尚未验证。

[插件版本清单](https://github.com/wmc837911722-del/deepseek-harness-custom/blob/v1.1.3/docs/releases.md) · [本版源码](https://github.com/wmc837911722-del/deepseek-harness-custom/archive/refs/tags/v1.1.3.zip) · [CodingNS 构建说明](https://github.com/wmc837911722-del/deepseek-harness-custom/tree/v1.1.3/dsh-codingns) · [CodingNS 上游源码](https://github.com/jingyi0605/Codingns4DSH/tree/796c59ea257515673cb92adca0af287bbe5c9af6)

## 维护

- **检查**。运行 `Manage.command` 或 `Manage.cmd`，查看本地版本、文件校验、注册情况和 GitHub 最新版本。菜单还可以启动本地安装、修复或回滚。版本查询仅请求公开发布信息，不上传个人配置。
- **更新**。下载新版本后运行 Install。相同版本且文件完整时跳过，遇到未知版本会停止。自定义路径可用 `DSH_DESKTOP_DIR` 指定 .app 或含 DeepSeek Harness.exe 的目录。
- **回滚**。完全退出 Desktop 后运行 `Rollback.command` 或 `Rollback.cmd`。仅恢复最近一次变更前的插件和配置。正常安装后配置又有变动时，工具会拒绝覆盖。若安装或恢复中断，Rollback 会用已校验的备份恢复插件和配置。请先另存中断后的手动修改。
- **备份**。本机 `DSH_HOME/custom-installer` 保存配置副本、插件和用于重装的归档，默认为个人目录下的 `.dsh/custom-installer`。请勿公开或随意删除。安装器不修改既有 Bot、人员、聊天、项目或渠道数据，回滚也不会还原这些数据。

## 可选脚本工具

发布附件 `Harness-Tools-Mac.zip`、`Harness-Tools-Windows-x64.zip` 和 `Harness-Tools-Windows-arm64.zip` 含本机 Rust 程序和脚本。按需解压，依照各目录说明配置 Python 3.12+、Git、Bash、jq、企业项目或已授权的只读连接器。它们不会随桌面插件自动启用。Mac 包中的桌面操作负责人初始化脚本会新增 Bot 和部门，仅在明确需要时单独运行。Windows 上的秘书历史视频没有授权画面来源时保留消息文本并明确提示未读取。普通 IM 图片、文件传递与历史视频读取是两个独立功能。
