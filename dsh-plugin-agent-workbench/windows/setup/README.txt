DeepSeek Harness 多助手工作台 1.10.7 · Windows 测试版
====================================================

1.10.7 变化
  短时隐藏可复用有限的聊天视图，长时隐藏再释放。热会话优先读取。
  支持从 1.10.6 升级。

1.10.6 变化
  与 macOS 共用 Rust 业务核心，涵盖会话状态、账户及额度检查、模型目录、
  终端能力和项目预览规则。Windows 桥负责启动进程、作业对象与 ConPTY。
  列目录时按批次检查敏感路径，最多展示 1000 项。变更预览可按路径单独读取。
  大段空闲历史按需解压，隐藏时释放聊天渲染数据，保留草稿与活动终端。
  兼容从 1.10.5 升级，已构建的插件包含 WebAssembly 模块，无需安装 Rust。

安装范围
  适配本机 64 位 Windows 桌面端，采用 Windows 10 1809 或更新版的 ConPTY。
  安装工具面向 DeepSeek Harness Desktop 0.3.0-rc.4。已核对官方 x64 安装包。
  压缩包同时含 x64、ARM64 两个辅助程序，按宿主进程架构选择。
  ARM64 辅助程序不代表存在原生 ARM64 版 Harness。未完成 Windows 实机验证。
  此包不含主程序、其他助手、macOS 数据、账号或密钥。辅助程序未做 Windows 代码签名。

安装
  1. 从 https://www.deepseek.com/download/ 获取官方 Windows 桌面版。
     启动一次，保存任务，从托盘退出 Harness。请勿结束其他仍在运行的任务。
  2. 将 ZIP 完整解压到本机用户目录。双击 setup.cmd，按 1 安装或更新。
     使用普通用户权限，脚本会调用 Harness 自带的 Node 和插件管理器。
     不需要 Go、Python、npm 或管理员权限。不要禁用系统安全检查。
     若采用自定义安装路径，在命令提示符中进入已解压目录，执行
        set "DSH_DESKTOP_DIR=D:\Apps\DeepSeek Harness"
        setup.cmd
     将示例路径替换为包含 DeepSeek Harness.exe 的真实目录。
  3. 双击 setup.cmd，按 2 验证已安装版本，观察各行结果。自检在临时目录
     运行本地测试进程和 PowerShell，核查作业回收、终端输入、尺寸和中文路径。
     不会向模型发消息。若失败，请保留窗口显示的具体错误。
  4. 点击「新会话」，在「标准模式」右侧的 DeepSeek 菜单选择已连接的编程助手。
     原生输入框右下角可查看或切换该 CLI 提供的模型和推理等级。未返回可选模型时沿用 CLI 默认设置。
     切换助手保留同一份草稿。发送文字后进入对应的会话。外部助手暂不接收图片或二进制附件。
     设置 → AI 提供商账户 可刷新状态、查看额度或复制登录指令。
     独立账户只应用于新开的助手会话。各家登录由对应 CLI 完成。
     工作区右键菜单保留「在此使用编程助手」。用标签栏的按钮可上下或左右分屏。

配置助手
  工作台使用 Windows 本机安装的 CLI 和各自登录状态，不复用 Mac 上的账号。
  可检测 Codex、Claude Code、DeepSeek Harness、Gemini CLI、OpenCode 和
  腾讯 CodeBuddy CLI。首次使用请按工具本身的要求登录。DeepSeek 当前开放聊天，
  PowerShell 提供本机终端。WorkBuddy 办公版没有已验证的独立接入，仍标为不可用。
  支持标准安装的 npm 全局包（%APPDATA%\npm\node_modules）、用户 .local\bin
  和 %LOCALAPPDATA%\dsh\agent-workbench\bin 下的标准原生 exe 等位置。
  只放置 .cmd 或 .ps1 快捷脚本无法识别。安装后在「选择编程助手」点击「重新检测」。
  Git 预览使用标准安装位置的 Git for Windows。终端工具按原有权限执行。
  请避免多个助手同时写入同一文件。建议先用测试目录验证助手自身的授权和回复。
  工作台不自动把某个助手的消息传给另一个助手。

维护
  setup.cmd 按 3 移除本版本的工作台，保留会话记录。更新前会备份配置。
  默认工作台记录目录是 %USERPROFILE%\.dsh\agent-workbench，权限继承用户目录。
  如自定义 DSH_HOME，使用个人专用的本机绝对路径或 ~ 下的目录。启动前使用
  Windows PowerShell 只读核对目录权限，普通用户共享可读目录不开放工作台。默认备份目录为 %USERPROFILE%\.dsh\backups。
  安装工具会留存版本化 tgz 供插件管理器后续离线使用，请勿删除该存档。
  使用官方插件面板手动添加时，也可选择压缩包内的 .tgz 文件，保留安装源文件。
  本程序只安装工作台，不会为旧版插件豁免宿主版本限制。
