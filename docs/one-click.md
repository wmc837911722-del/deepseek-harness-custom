## 一键安装 DeepSeek Harness 定制插件

| 平台 | 下载安装包 | 解压后双击 |
| --- | --- | --- |
| Mac（Apple 芯片或 Intel） | [DeepSeek-Harness-Mac.zip](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/latest/download/DeepSeek-Harness-Mac.zip) | `Install.command` |
| Windows 64 位 | [DeepSeek-Harness-Windows.zip](https://github.com/wmc837911722-del/deepseek-harness-custom/releases/latest/download/DeepSeek-Harness-Windows.zip) | `Install.cmd` |

先安装官方 DeepSeek Harness Desktop **0.3.0-rc.4**，启动一次完成初始化。等待任务结束，从菜单或系统托盘完全退出。解压整个 ZIP，运行上表对应文件。看到安装成功后再打开 Harness。请保留安装目录里的其他文件。

安装器复用 Desktop 自带的 Node 和插件管理器，不需要管理员权限、Rust 或自行编译。首次安装可能联网获取 npm 依赖。若系统弹出安全提示，先核对下载来源及发布页的 `SHA256SUMS`。安装脚本和 Windows 辅助程序未做商业签名，无需关闭系统安全保护。

**当前候选版两端共有** Bots、IM、Codex CLI、Git 环境、多助手工作台和 CodingNS。上方的公开下载链接仍以 GitHub 实际发布的清单为准。Mac 另含侧栏插件。Codex 和其他助手需要各自的 CLI 及登录，微信等消息渠道需单独授权。Windows 包含 x64 和 ARM64 辅助程序，按 Desktop 进程架构选择。已适配的 Windows 官方客户端为 x64，ARM64 辅助程序不代表已验证原生 ARM64 客户端。macOS 窗口及原生操作能力依赖系统授权。

## 维护

- **检查**。运行 `Manage.command` 或 `Manage.cmd`，查看本地版本、文件校验、注册情况和 GitHub 最新版本。菜单还可以启动本地安装、修复或回滚。版本查询仅请求公开发布信息，不上传个人配置。
- **更新**。下载新版本后运行 Install。相同版本且文件完整时跳过，遇到未知版本会停止。自定义路径可用 `DSH_DESKTOP_DIR` 指定 .app 或含 DeepSeek Harness.exe 的目录。
- **回滚**。完全退出 Desktop 后运行 `Rollback.command` 或 `Rollback.cmd`。仅恢复最近一次变更前的插件和配置。正常安装后配置又有变动时，工具会拒绝覆盖。若安装或恢复中断，Rollback 会用已校验的备份恢复插件和配置。请先另存中断后的手动修改。
- **备份**。本机 `DSH_HOME/custom-installer` 保存配置副本、插件和用于重装的归档，默认为个人目录下的 `.dsh/custom-installer`。请勿公开或随意删除。安装器不修改既有 Bot、人员、聊天、项目或渠道数据，回滚也不会还原这些数据。

## 可选脚本工具

发布附件 `Harness-Tools-Mac.zip`、`Harness-Tools-Windows-x64.zip` 和 `Harness-Tools-Windows-arm64.zip` 含本机 Rust 程序和脚本。按需解压，依照各目录说明配置 Python 3.12+、Git、Bash、jq、企业项目或已授权的只读连接器。它们不会随桌面插件自动启用。Mac 包中的桌面操作负责人初始化脚本会新增 Bot 和部门，仅在明确需要时单独运行。Windows 上的秘书历史视频没有授权画面来源时保留消息文本并明确提示未读取。普通 IM 图片、文件传递与历史视频读取是两个独立功能。
