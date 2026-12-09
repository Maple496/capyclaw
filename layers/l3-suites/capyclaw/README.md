# capyclaw-suite — CapyClaw 顶栏会话标签宿主套件

顶栏会话标签的**唯一真源宿主**。2026-11-25 经用户授权剥壳：原子会话控制面（7 个 `capyclaw_*` 工具、俄罗斯套娃控制台 UI、能力描述符/呈现面、`/capyclaw/capyclaw` 前缀挂载）已全部删除，本套件不再作为工作台出现在选择墙，也不向编排器提供子会话能力。保留的是根 `AGENTS.md` 三规则要求的顶栏标签基础设施。

## 保留的能力

- **标签真源**：`workbench/lib/tab-store.mjs`，持久化在宿主 `work_meta` 的 `session-tabs:v1`。
- **只读投影 + 三动作端点**（webServer exact 路由，独立于任何挂载前缀）：`GET /capyclaw/session-tabs/state`、`POST /capyclaw/session-tabs/{admit,close,move}`。来源白名单 `user-open`/`user-create`/`agent`（客户端）+ `running`（宿主内部专用，HTTP 拒客户端提交）。
- **规则三**：`workbench/lib/running-tabs.mjs` 每 5s 把真实 running、live、非子代理的会话纳入顶栏（宿主-only）。
- **工作区补登记**：`workbench/lib/workspace-attach.mjs` + 周期 reconciler，只登记进已存在工作区、不加标签。

## 结构

```
capyclaw/
  dsh-suite.json / cordis.patch.yml / package.json   # bundle 清单（row 无 mountPath ⇒ 激活插件但不注册工作台）
  workbench/                                          # 成员包 @capyclaw/capyclaw-workbench
    plugin.mjs                               # DSH 插件入口（own-server@1 声明，前缀形态挂载；不再 inject webServer）
    lib/host.mjs                             # createWorkbenchHost：标签端点 + reconciler
    lib/tab-store.mjs / running-tabs.mjs     # 标签真源 + 规则三 reconciler
    lib/workspace-attach.mjs                 # 工作区补登记
    test/                                             # node --test --test-isolation=none
```

## 测试

```pwsh
cd workbench
node --test --test-isolation=none test/*.test.mjs
```

## 发布

本套件是**直接源码布局**（成员 `./workbench` 就在套件目录旁），用专用拼装脚本：

```pwsh
npm run assemble:capyclaw          # → artifacts/suites/capyclaw/package（自包含产物）
npm run check:assemble:capyclaw    # 校验产物是否落后于源码
```

发布闸（dsh 内 `@capyclaw/version-sync`）只认**拼装产物**：成员进包内 `node_modules/@capyclaw/…`、依赖闭包写进
`bundledDependencies`。成员用版本范围声明（`"@capyclaw/capyclaw-workbench": "^0.1.6"`），
**不要写 `file:./workbench`**——npm 安装带 `file:` 依赖的 tarball 会以 `ENOENT: symlink` 失败。

发版顺序：先发成员（workbench）→ 再发套件 → 最后更新环境管理器（npm 包 `capyclaw`，
**不在本仓**，`@capyclaw/capyclaw` 已于 2026-11-26 并入并退役）里的 pin 并随它发布。
