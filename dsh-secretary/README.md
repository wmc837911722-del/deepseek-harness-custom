# Harness 联系人助理

这个 MCP 工具为明确绑定的联系人提供只读聊天上下文和草稿。安装并授权 TraceMemo Reader 后，再将本目录的 `secretary.py` 配置为 Harness MCP stdio 工具。协调员使用 `provision` 模式。联系人 Bot 使用 `context <contact-id>` 模式，由绑定工具生成。

可选环境变量

- `HARNESS_SECRETARY_COORDINATOR` 配置协调员的 Bot handle，默认 `secretary-coordinator`。
- `HARNESS_SECRETARY_PROVIDER`、`HARNESS_SECRETARY_MODEL` 和 `HARNESS_SECRETARY_REASONING` 配置联系人 Bot 的模型。
- `HARNESS_SECRETARY_GUIDANCE_SKILL_DIR` 和 `HARNESS_SECRETARY_GUIDANCE_SKILL_NAME` 配置回复技能。默认使用随附示例。
- `HARNESS_SECRETARY_POLICY_PATH` 配置本地 Markdown 使用约定。
- `HARNESS_SECRETARY_LOCK_PATH` 配置绑定锁路径，默认为 `~/.dsh/bots/secretary.lock`。

原生媒体预览使用 macOS SDK。在本目录使用 `swiftc image-preview.swift -o image-preview` 和 `swiftc -parse-as-library video-preview.swift -o video-preview` 构建。通过 `DSH_SECRETARY_IMAGE_PREVIEW` 和 `DSH_SECRETARY_VIDEO_PREVIEW` 指定生成的可执行文件绝对路径。TraceMemo 权限由本机 Reader 管理。

在目录中运行 `python3 -m unittest discover -v` 执行合成测试。
