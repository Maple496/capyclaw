# capyclaw-suite — CapyClaw 子会话工作台套件（俄罗斯套娃）

在**同一宿主进程**内拉起与主窗口完全相同的 DSH GUI 子窗口，并让 AI 拥有创建/驱动/查询/关闭 DSH 子会话、帮用户完成 DSH 设置的能力。它不是另一个 dsh 实例：没有新进程、没有新端口，只是把「会话控制面」做成了一个可被主区舞台嵌入、可被上层编排器调度的平级套件。

## 双模态（标准 §C.7）

- **独立模式**：直接访问 `/capyclaw/capyclaw/`，完整工作台（左侧子会话/设置面板 + 右侧 DSH GUI 套娃窗口）。
- **嵌入模式**：被 portal-hud 主区或编排器以同源 iframe 嵌入；父窗发 `capyclaw:embed:init`，子窗隐藏 standalone chrome、回 `ready`，并把 progress/result/error 事件经 `capyclaw:embed:event` 转发父窗。
- **控制面不分模式**：无论哪种呈现，AI 都走同一套 `capyclaw_*` 工具 / HTTP / MCP 接口。

## 能力（7 工具，2 能力组）

| 工具 | 描述符 | 说明 |
| --- | --- | --- |
| `capyclaw_open_session` | `capyclaw.session.open` | 同宿主创建子会话（可选立即发启动消息）；产出 `session:subsession` |
| `capyclaw_send_message` | `capyclaw.session.send` | 向子会话发消息，启动一轮 agent 工作 |
| `capyclaw_list_sessions` | `capyclaw.session.list` | 列出会话（附本套件账本标题/来源） |
| `capyclaw_session_transcript` | `capyclaw.session.transcript` | 读取子会话转录 |
| `capyclaw_close_session` | `capyclaw.session.close` | 取消并关闭子会话 |
| `capyclaw_settings_get` | `capyclaw.settings.get` | 读 DSH 设置快照 |
| `capyclaw_settings_set` | `capyclaw.settings.set` | 更新设置（**risk:high，强制确认闸**） |

描述符真源：`workbench/contract/capabilities.json`；启动时注册到公共 `ctx.toolHost` 描述符面（`tools.descriptors` 1.1.0），供 conductor 等编排器**按类型发现**（`produces: session:subsession`），无需任何硬依赖。

## 依赖与降级

- 基础服务：`@capyclaw/tool-host` ≥0.2.0（含描述符面）、`@capyclaw/service-host`。
- DSH 服务：`sessionController` / `sessionQuery` / `settings`（经 `ctx.reflect` 可选注入）。缺失时工具诚实返回 `SESSION_SERVICE_UNAVAILABLE`（HTTP 503），不假装成功。
- GUI 无会话深链（DSH 0.2.2 实测）：套娃窗口展示 GUI 根地址，子会话的创建/定位/转录由本套件控制面板负责；新建会话经 DSH 事件自动出现在 GUI 列表。

## 结构

```
capyclaw/
  dsh-suite.json / cordis.patch.yml / package.json   # bundle 清单（rows 生成 patch）
  workbench/                                          # 成员包 @capyclaw/capyclaw-workbench
    plugin.mjs → lib/host.mjs                         # DSH 插件入口（inject webServer）
    lib/session-port.mjs                              # DSH 会话/设置服务端口（纯注入可 fake）
    lib/tools.mjs / descriptors.mjs                   # 工具面 + 描述符注册
    lib/workbench.mjs                                 # HTTP/MCP/静态 UI（可单测核心）
    contract/capabilities.json                        # 描述符真源
    ui/                                               # 套娃控制台（index.html/app.js/style.css）
    test/                                             # 18 用例（node --test --test-isolation=none）
```

## 测试

```pwsh
cd workbench
node --test --test-isolation=none test/*.test.mjs
```

## 发布

本套件是**直接源码布局**（成员 `./workbench` 就在套件目录旁），不走 ppt/canvas/browser/wall
那条「先 build 到 `artifacts/plugin/<suite>` 再拼装」的流水线，因此用专用拼装脚本：

```pwsh
npm run assemble:capyclaw          # → A/artifacts/suites/capyclaw/package（自包含产物）
npm run check:assemble:capyclaw    # 校验产物是否落后于源码
```

publisher 只发布**拼装产物**：成员进包内 `node_modules/@capyclaw/…`、依赖闭包写进
`bundledDependencies`，安装时不再回 registry 解析。成员一律用版本范围声明
（`"@capyclaw/capyclaw-workbench": "^0.1.3"`），**不要写 `file:./workbench`**——
npm 安装带 `file:` 依赖的 tarball 会以 `ENOENT: symlink` 失败（0.1.0 的真实事故）。

发版顺序：先发成员（workbench）→ 再发套件 → 最后更新 `B/official/capyclaw/manifest.js`
的 pin 并发 `@capyclaw/capyclaw`。

