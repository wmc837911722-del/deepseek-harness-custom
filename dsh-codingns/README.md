# Codingns4DSH 本地适配

上游为 `@jingyi0605/codingns4dsh@0.3.0-rc.3`，许可证为 GPL-3.0-or-later。当前本地构建为 `0.3.0-rc.3+local.harness.4`。构建时校验完整 npm 压缩包的 SHA-512，再按具名函数替换。校验失败或上游不匹配时停止。安装包与对应源码应一并提供。

在仓库根目录运行以下命令。使用已安装的 Python 3.12+、Node 22.19+、稳定版 Rust 和 wasm32-unknown-unknown 目标。

```sh
npm pack @jingyi0605/codingns4dsh@0.3.0-rc.3 --ignore-scripts
python3 -B dsh-codingns/build.py jingyi0605-codingns4dsh-0.3.0-rc.3.tgz dist
mkdir -p dist/codingns-test
tar -xzf dist/jingyi0605-codingns4dsh-0.3.0-rc.3+local.harness.4.tgz -C dist/codingns-test
node dsh-codingns/test/verify.mjs dist/codingns-test/package
```

可给测试传入第二个路径，指向相同版本原始包的解压目录 `package`，额外比较会话、配额、事件和归属规则。两端安装器与其他插件的组合验收参见[发行说明](../docs/releases.md)。

- `rust/src/codingns/` 实现模型与推理档位、角色与模型字段校验、原生授权及子任务继承、指派与追问绑定、子任务交接、会话持久化规则、旧记录归属、上下文压缩、计划解析、配额合并、后台重试和空闲读句柄回收。
- `host.mjs` 和 `adapt.py` 连接宿主目录、句柄、回调及事件流。保留首选模型和实际会话配置。后台结果在等待宿主会话后再次核对来源驱动、供应商会话标识、持久化绑定与归档状态。不能把原生供应商的同名模型当作外部 CLI 的归属证据。
- 客户端沿用原工作台菜单和展示适配。上游的具体供应商驱动、工作流、项目管理以及部分交互与路由判断仍在 JavaScript。桌面安装不会替用户登录、发送消息或启用远程访问。
