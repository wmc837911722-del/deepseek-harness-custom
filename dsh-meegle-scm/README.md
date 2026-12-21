# Harness 工单巡检

巡检使用已登录的 Meegle CLI，根据配置筛选当前账号负责的开发事项，并可在 Harness 中建立独立工作树任务。将 `config.example.json` 复制到本机私有目录，填写项目字段、筛选范围和本地路径，再将 `HARNESS_MEEGLE_CONFIG` 指向该文件。Meegle 登录由 CLI 管理。

授权后可先用 `python3 watch.py --check` 只读核对范围。将 Harness 目标项目绑定到状态目录下的 `worktrees`，再用 `--baseline` 记录当前工单。后续无参数运行只派发基线之后新增的符合事项。代码沿用仓库的 `origin/dev` 作为工作树起点。

下载配套工具包后，保留 `dsh-meegle-scm` 目录中的 `rust_core.py` 和本机可执行文件 `dsh-tools`（Windows 为 `dsh-tools.exe`）。需要 Python 3.12 或更高版本、Node.js、Git、Meegle CLI 和用户自己的授权及项目配置。Windows 使用 Git for Windows 和系统 Windows PowerShell。客户端位于自定义目录时，在配置中将 `harness_executable` 设为实际可执行文件的绝对路径。

巡检会先校验账号、基线记录和既有派单编号。如果基线损坏，需从已核对的备份恢复。巡检不会自动覆盖。锁文件用于防止两个实例同时派单。

从源码构建或修改 Rust 规则后，在仓库根目录执行 `python3 scripts/build_rust.py tools`。脚本会把当前平台的 `dsh-tools` 放在本目录。项目范围、账号校验、缺陷查询、分页检查、基线去重和派单判断由 `rust/src/tools/meegle.rs` 处理。Python 负责读取本机配置、调用 Meegle CLI、访问本地 Harness、管理 Git 工作树和原子写入巡检状态。

在仓库根目录运行 `python3 -B dsh-meegle-scm/test_meegle.py` 可使用模拟数据验证这些规则。测试使用示例配置、临时状态目录和模拟接口，无需登录账号。
