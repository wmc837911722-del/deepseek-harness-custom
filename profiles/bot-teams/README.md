# Bots 部门模板

## 雇用研发部

1. 按[构建与安装说明](../../README.md#构建与安装)安装从本分支构建的 Bots。之前发布的安装包仍使用原模板。
2. 打开 **Bots → 团队模板 → 研发部**，核对五个岗位，点击「雇用这个团队」。在空名册上，Bots 会沿用原有流程创建一名总调度员，调度员不计入研发部五岗。
3. 按面板提示补齐缺少的技能和应用授权。模板使用下方清单里的 Codex CLI 模型偏好。若本机没有对应模型，请在岗位设置中改选可用模型。

研发部沿用内置模板的 `dev` 标识和顺序。重复雇用只补缺岗，已有同标识成员保留原设置。如果已有同名部门、岗位标识被其他部门占用或当前负责人不匹配，请先核对名册再试。旧名册里有重名部门时，分配成员请使用部门 ID。安装本身不会重新雇用成员。

构建脚本从 [development/team.json](development/team.json) 及其引用的岗位提示词、头像生成原生模板。技能仅使用本机可用的版本。原有 `scm-*` 技能也可由本机对应的 `project-*` 技能提供。禁用项保持关闭。岗位提示词使用中文。

## [研发部](development/team.json)

| 头像 | 岗位 | Handle | 分工 |
| --- | --- | --- | --- |
| <img src="development/avatars/builder.jpg" width="48" alt=""> | [研发经理](development/personas/builder.md) | `@builder` | 部门负责人，统筹交付，兼任后端开发 |
| <img src="development/avatars/architect.jpg" width="48" alt=""> | [软件架构师](development/personas/architect.md) | `@architect` | 定位根因，评估方案和改动边界 |
| <img src="development/avatars/frontend.jpg" width="48" alt=""> | [前端开发工程师](development/personas/frontend.md) | `@frontend` | 实现页面、交互、客户端状态和接口对接 |
| <img src="development/avatars/tester.jpg" width="48" alt=""> | [软件测试工程师](development/personas/tester.md) | `@tester` | 复现问题，验证边界，执行回归测试 |
| <img src="development/avatars/review.jpg" width="48" alt=""> | [代码审查工程师](development/personas/review.md) | `@review` | 独立审查变更，核对需求与验收证据 |

## [董事长办公室](chairman-office/team.json)

| 头像 | 岗位 | Handle | 分工 |
| --- | --- | --- | --- |
| <img src="chairman-office/avatars/secretary-coordinator.jpg" width="48" alt=""> | [董事长办公室主任](chairman-office/personas/secretary-coordinator.md) | `@secretary-coordinator` | 部门负责人，核对对象与授权、协调派工、跟进和转报结果 |

办公室单独提供主任配置，未加入研发部模板。提示词保留通用派工规则，不附带任何助理档案、联系人名单或绑定关系。

## 单独配置办公室主任或手动复用岗位

1. 在 Harness 的 Bots 面板确认已有总调度员。检查同名部门和岗位，避免创建重复成员。按需新建或选择部门。
2. 打开对应的 `team.json`，按 `name`、`handle` 和 `bio` 填写岗位。将 `personaFile` 指向的 Markdown 原文复制到提示词栏，按需上传 `avatarFile` 对应的头像。文件路径均相对于所在的部门目录。
3. 每个部门按 `lead` 指定一位负责人。分工提示词会引用其他成员的 handle，改名时请同步调整引用。
4. 在目标设备上选择可用模型，核对 `tools.deny`，按需安装技能并授权应用。`skills` 和 `apps` 只记录名称、来源或模板及启用偏好，具体配置由目标设备提供。主任的联系人绑定工具需单独配置，详见[本地工具说明](../../dsh-secretary/README.md)。

`team.json` 是本仓库的模板清单，不能直接覆盖运行中的 `bots.json` 或 `settings.json`。模板不携带会话、审批授权、凭据、私有技能正文或项目专用规则。
