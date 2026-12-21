# Harness 联系人助理

这个 MCP 工具为明确绑定的联系人提供只读聊天上下文和草稿。安装并授权 TraceMemo Reader 后，再将本目录的 `secretary.py` 配置为 Harness MCP stdio 工具。协调员使用 `provision` 模式。联系人 Bot 使用 `context <contact-id>` 模式，由绑定工具生成。

## 安装和平台支持

下载配套工具包后，保留 `dsh-secretary` 目录结构。使用 Python 3.12 或更高版本运行。已包含本机版本的 `dsh-tools` 或 `dsh-tools.exe` 和 `rust_core.py` 时，可以跳过源码构建。插件安装不会代为登录、创建联系人或开通读取权限。

- Harness 监听端口按实际进程路径和本机回环地址核对。安装在自定义目录时，用 `HARNESS_SECRETARY_EXECUTABLE` 指定客户端可执行文件的绝对路径。
- 联系人功能需要用户独立授权的 TraceMemo Reader。本机 Reader 的凭据工具应位于 `~/.local/share/tracememo-reader/keychain`，Windows 使用同目录下的 `keychain.exe`。该工具和用户凭据不随仓库分发。没有兼容的 Reader 时，助手会停止读取。
- macOS 可使用下方 Swift 预览组件。Windows 通过系统 Windows PowerShell 和 WPF 在内存中生成图片首帧预览，可用 `DSH_SECRETARY_IMAGE_PREVIEW` 指定兼容的本机预览程序。
- Windows 不会尝试通过拼接缓存路径读取历史视频。当前私有历史视频核验依赖 macOS 的目录描述符和 AVFoundation。在 Windows 收到 `video_source_platform_unsupported` 时，请按未读取视频处理。此限制仅涉及秘书的历史视频功能，IM 手机端实时文件和图片入口独立运行。

## 从源码构建和部署

安装 Rust 和 Cargo 后，在仓库根目录执行以下命令。首次使用、更新 Rust 源码或更换部署平台时都要重新构建。

```sh
python3 scripts/build_rust.py tools
```

构建脚本会在 `dsh-secretary/` 生成 `rust_core.py` 和本机可执行文件 `dsh-tools`。直接从仓库运行时保留这两个文件。部署到独立目录时，使用与目标系统和处理器架构匹配的构建产物，将以下文件一起复制到同一目录。

- 复制 `secretary.py`、`wechat.py`、`media_preview.py`、`video_preview.py` 和 `video_source.py`。
- 复制同一次构建生成的 `rust_core.py` 和 `dsh-tools`，保留 `dsh-tools` 的执行权限。Windows 构建的可执行文件名为 `dsh-tools.exe`。
- 复制 `image-preview.swift` 和 `video-preview.swift`，按下方说明构建原生预览程序。
- 使用默认技能和约定时一并复制 `skills/` 和 `policies/`。私有定制可沿用已有目录或通过下方环境变量指定路径。

## 配置和测试

新建联系人 Bot 默认继承 Harness 的模型设置。复用已有 Bot 时，保留该 Bot 当前的模型和推理档位，环境变量的变化不会覆盖已有配置。

可选环境变量

- `HARNESS_SECRETARY_COORDINATOR` 配置协调员的 Bot handle，默认 `secretary-coordinator`。
- 要为新 Bot 指定模型，请同时设置 `HARNESS_SECRETARY_PROVIDER` 和 `HARNESS_SECRETARY_MODEL`，每项最多 200 个 UTF-16 代码单元。
- `HARNESS_SECRETARY_REASONING` 可选，允许 1 到 32 位小写英文字母、数字、下划线或连字符。留空时使用所选模型的默认推理档位。
- `HARNESS_SECRETARY_GUIDANCE_SKILL_DIR` 和 `HARNESS_SECRETARY_GUIDANCE_SKILL_NAME` 配置回复技能。默认使用随附示例。
- `HARNESS_SECRETARY_POLICY_PATH` 配置本地 Markdown 使用约定。
- `HARNESS_SECRETARY_LOCK_PATH` 配置绑定锁路径，默认为 `~/.dsh/bots/secretary.lock`。

填写任一模型相关变量后，如果缺少供应商或型号，或格式不符合要求，脚本会在新建前提示修正。若 Harness 保存后返回的模型配置与指定值不一致，Bot 可能已经创建，请在 Bots 中核对并调整该 Bot 的配置。

原生媒体预览使用 macOS SDK。在本目录使用 `swiftc image-preview.swift -o image-preview` 和 `swiftc -parse-as-library video-preview.swift -o video-preview` 构建。通过 `DSH_SECRETARY_IMAGE_PREVIEW` 和 `DSH_SECRETARY_VIDEO_PREVIEW` 指定生成的可执行文件绝对路径。TraceMemo 权限由本机 Reader 管理。

完成首次构建后，在仓库的 `dsh-secretary/` 目录中运行 `python3 -m unittest discover -v` 执行合成测试。

## 核对本地定制

先构建仓库中的 Rust 运行文件，再从仓库根目录运行以下命令。版本 2 清单分别记录私有部署和仓库中 9 个文件的文件名及 SHA-256，包含 `rust_core.py` 和 `dsh-tools`。脚本不会启动秘书程序或读取会话、连接参数。清单保存在仓库外，`--record` 只创建新文件。

```sh
python3 scripts/check_secretary.py /path/to/private-secretary --record /private/path/secretary.json
python3 scripts/check_secretary.py /path/to/private-secretary --check /private/path/secretary.json
```

`--check` 将两边的文件分别与各自的基线比较。文件被替换、缺失、改成符号链接，或可执行文件在 macOS、Linux 上失去执行权限时，检查会失败。输出的 `Private variants` 列出私有部署与仓库之间的差异。清单不覆盖技能、策略目录或编译出的原生预览程序。

升级前可以用 `--record` 为旧版私有部署存档。缺少的 Rust 运行文件会标为 `missing` 并显示警告。存在缺失项的部署和只覆盖旧版 7 个文件的清单都无法通过新版检查。补齐文件并核对定制差异后，用新文件名执行 `--record`，再对新清单执行 `--check`，保留历史清单。
