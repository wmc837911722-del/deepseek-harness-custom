# Codingns4DSH 本地适配

上游为 `@jingyi0605/codingns4dsh@0.3.0-rc.3`，许可证为 GPL-3.0-or-later。当前本地构建为 `0.3.0-rc.3+local.harness.6`。构建时校验完整 npm 压缩包的 SHA-512，再按具名函数替换。校验失败或上游不匹配时停止。安装包与对应源码应一并提供。

WebRTC、Markdown 和 YAML 依赖延后到对应功能首次调用时加载。完整安装依赖后可运行 `node dsh-codingns/test/verify-lazy.mjs <插件安装目录>` 验证加载时机及离线调用。

在仓库根目录运行以下命令。使用已安装的 Python 3.12+、Node 22.19+、稳定版 Rust 和 wasm32-unknown-unknown 目标。

```sh
npm pack @jingyi0605/codingns4dsh@0.3.0-rc.3 --ignore-scripts
python3 -B dsh-codingns/build.py jingyi0605-codingns4dsh-0.3.0-rc.3.tgz dist
mkdir -p dist/codingns-test
tar -xzf dist/jingyi0605-codingns4dsh-0.3.0-rc.3+local.harness.6.tgz -C dist/codingns-test
node dsh-codingns/test/verify.mjs dist/codingns-test/package
```

可给测试传入第二个路径，指向相同版本原始包的解压目录 `package`，额外比较会话、配额、事件和归属规则。两端安装器与其他插件的组合验收参见[发行说明](../docs/releases.md)。

- `rust/src/codingns/` 实现模型与推理档位、角色与模型字段校验、原生授权及子任务继承、指派与追问绑定、子任务交接、会话持久化规则、旧记录归属、上下文压缩、计划解析、配额合并、后台重试和空闲读句柄回收。
- `host.mjs` 和 `adapt.py` 连接宿主目录、句柄、回调及事件流。保留首选模型和实际会话配置。后台结果在等待宿主会话后再次核对来源驱动、供应商会话标识、持久化绑定与归档状态。不能把原生供应商的同名模型当作外部 CLI 的归属证据。
- 客户端沿用原工作台菜单和展示适配。上游的具体供应商驱动、工作流、项目管理以及部分交互与路由判断仍在 JavaScript。桌面安装不会替用户登录、发送消息或启用远程访问。

### 会话更新和后台恢复

- 同一适配器的简单会话修改只传递标量补丁。Rust 处理归档标记、审批模式和字段规范化。涉及角色、委派、凭据、供应商探测或适配器切换时仍执行完整的 Rust 合并。
- 后台恢复每次重新读取当前事件的类型、身份和文本。宿主用紧凑字符记录事件类型，只向 Rust 传递动作、收件箱位置及插入掩码。前缀和收件箱编辑完全匹配时，Rust 从上次游标继续处理追加动作。剪裁或改写动作时重新计算。身份和文本变更即使没有改变动作，也会在本次结果里体现。
- 每个投递服务只保留一份游标，最多缓存 16,384 个动作和序列化后共 16,384 个字符的收件箱编辑，超过时照常算出结果并放弃缓存。游标不保留消息内容、会话 ID 或宿主会话强引用。45 秒后或服务关闭时释放。测试覆盖可变快照、错误重试、跨会话切换、归档和缓存边界。
