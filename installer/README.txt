DeepSeek Harness 定制插件  |  Mac 与 Windows

两个平台均包含 Bots、IM、Codex CLI、Git 环境、工作台和 CodingNS。Mac 另含侧栏。
先安装官方 DeepSeek Harness Desktop 0.3.0-rc.4。至少启动一次完成初始化。
等待手头任务结束，从菜单或系统托盘完全退出。解压整个文件夹，请勿只拷贝启动脚本。

Install    安装或升级，已正常安装的同版本插件自动跳过。
Manage     检查已装文件和插件注册，联网查看 GitHub 最新版本。可从菜单安装、修复或回滚。更新时下载新包后运行 Install。
Rollback   恢复上一次安装前的插件和配置。正常安装后又有改动会拒绝覆盖。中断恢复会替换插件和配置，请先另存中断后的手动修改。

Mac 双击 .command，Windows 双击 .cmd。首次安装可能需要联网获取 npm 依赖。
不需要管理员权限或 Rust 编译器。安装后重新打开 Harness。
Codex 和其他外部助手按需单独安装并登录。微信等消息渠道须自行配置授权。
插件管理不会重置模型、员工或聊天记录。备份位于 DSH_HOME/custom-installer，请勿公开。
自定义路径可将 DSH_DESKTOP_DIR 指向 .app 或含 DeepSeek Harness.exe 的目录。
本项目为第三方定制。未签名，若系统阻止运行请核实来源并按系统提示操作，不要关闭系统安全保护。
https://github.com/wmc837911722-del/deepseek-harness-custom/releases/latest
