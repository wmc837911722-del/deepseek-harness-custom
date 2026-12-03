# Harness 工单巡检

巡检使用已登录的 Meegle CLI，根据配置筛选当前账号负责的开发事项，并可在 Harness 中建立独立工作树任务。将 `config.example.json` 复制到本机私有目录，填写项目字段、筛选范围和本地路径，再将 `HARNESS_MEEGLE_CONFIG` 指向该文件。Meegle 登录由 CLI 管理。

授权后可先用 `python3 watch.py --check` 只读核对范围。将 Harness 目标项目绑定到状态目录下的 `worktrees`，再用 `--baseline` 记录当前工单。后续无参数运行只派发基线之后新增的符合事项。代码沿用仓库的 `origin/dev` 作为工作树起点。
