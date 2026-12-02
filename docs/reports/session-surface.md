# 会话界面与单端口协同（2026-11-12）

> 对应需求（m03670）：端到端证明组件/插件高效协同、高内聚低耦合、没有重复实现、不再端口混乱；
> 每个会话一个界面，地址与会话 id 绑定；关掉再打开能找到之前的修改状态。

## 结论

| 需求 | 落地 | 证据 |
| --- | --- | --- |
| 不再各自实现重复模块 | `@capyclaw/plugin-kit/util/http` 成为 MIME 表 / HTML 转义 / 回环判定 / 定长比较的唯一实现，16 个包改成 import | `npm run check:duplicates`（570 文件，0 违规，1 处登记豁免）+ L8 的函数身份断言 |
| 不再端口混乱 | `os.web@1` + own-server 内嵌，插件把自己的面挂到宿主端口前缀；新增 `check:ports` | `npm run check:ports`（477 文件，0 违规，14 处登记豁免）+ L8 的监听句柄基线断言 |
| 组件之间真的协同 | foundation 内核 / service-host / own-server / tool-provider / gateway 同端口跑通 | `node scripts/e2e-all.mjs --layer l8`（24 项） |
| 每个会话一个界面 | `/s/<会话id>/` 页面：地址、label、工作区、最近更新、会话状态、产物、应用 | `layers/l1-drivers/capyclaw-gateway/test/routes.test.mjs`（18 项）+ L8 |
| 地址与会话 id 绑定 | 地址只由 sid 决定，链接与页面里都不出现端口（`http://<host>:<port>` 只在页面正文里作为「当前地址」提示一次） | L8「地址里没有端口」「会话 id ↔ 地址是绑定关系」 |
| 关掉再打开能接着走 | 会话状态写进 `$DSH_HOME/gateway.json` 的会话条目；换进程重新读盘仍然在 | L8「换一个进程重新打开」两项 + 单测里的跨进程用例 |

## 一、去重：一份实现，多处复用

新增 `layers/l0-foundation/capyclaw-plugin-kit/src/util/http.mjs`，只依赖 node 内置：

- `MIME_TYPES` / `DEFAULT_MIME` / `mimeFor(file)` / `isHtmlMime(mime)`
- `escapeHtml(value)`
- `isLoopbackAddress(address)` / `isLoopbackRequest(req)` / `isLoopbackOrigin(origin, { strict })`
- `timingSafeEqualText(actual, expected)`

出口是 `@capyclaw/plugin-kit/util/http`。**故意不进 `src/index.mjs` 的 `export *`**：那里已经有 `service/http` 的 `send/readBody/listen`，同名合并会污染命名空间。

改用的包（16 处）：gateway（paths / http / index / upstream）、service-host、editor-host、service-broker、launch-engine、plugin-sync、launchpad、my-works、scrapling、guizang-design、ddr0-account、ppt（包内收口到 `core/text.js`）、plugin-kit 自己的 workspace/manager。

守卫 `scripts/checks/check-duplicate-helpers.mjs` 认四类「重新发明」：MIME 表字面量、`escapeHtml` 定义、从 `node:crypto` 直接拿 `timingSafeEqual`、`function isLoopback*` 定义。别名（`const isLoopback = isLoopbackRequest`）不算违规——它正是复用的形态。豁免只有 `layers/l3-suites/ppt/src/core/text.js`：ppt 是独立发包（依赖只有 pptxgenjs），不能反向依赖 capyclaw 基建。

## 二、单端口：谁都不许自己 listen

`foundation` 的 `os.net` 优先走 `sharedHost.listen({ webServer, basePath })`：宿主有 `web()`（dsh 的 `ctx.webServer`）就挂前缀，拿不到才独立监听。`own-server@1` 同样先算 `canEmbed`，再决定是挂前缀还是 `listen({ port })`，并把 `{ embedded, mount }` 交给 handler 与 start/stop 钩子。`check-ports` 守着这条线（`createServer(` / `.listen(` 双向校验）。

L8 用 `process._getActiveHandles()` 里正在 listen 的 server 数量做断言：挂完 own-server 之后仍然是 1（宿主自己那个），内核关闭后回到基线。这比读代码更硬——它测的是「进程真的没有多开一个口」。

## 三、会话界面

`/s/<sid>/` 从「产物清单」升级成「这个会话的界面」：

- 顶部：完整地址（`http://<host>/s/<sid>/`）、label、工作区、最近更新时间
- **会话状态**：键值列表（对象值 JSON 化并截断到 240 字符）
- 产物 / 应用两组条目

`/s/` 入口页列的是**所有会话**（按 `updatedAt` 倒序），每行标出「N 条产物 · M 项状态 · 时间」：只有状态、没有产物的会话也在里面，否则「关掉再打开」时根本没有入口点进去。

状态入口有三个，共用 `lib/store.mjs` 的 `patchSession`：

1. 控制面 `PUT|POST /__gateway__/s/<sid>/state`
2. 工具 `gateway_session`（`action: record|show`）
3. 代码里的 `recordSession(sid, patch)` / `describeSession(sid)`

`state` 的形状受限（对象、≤32 键、键名白名单、≤16KB），因为 `gateway.json` 是**所有会话共用的注册表**——不设限就等于允许任意形状写进别人的索引。

地址分两种形态，别混：`url` 是 `/s/<sid>/...`，**落盘的、稳定的那一份**，换端口换机器都不变；`open` 是拿宿主 `webServer.getOrigin()` 拼出的完整地址，只在当前这次运行有效，用来直接给用户点。工具结果里两个都给（`gateway_publish` / `gateway_list` / `gateway_session`），页面顶部显示的完整地址也是同一个来源。

会话条目只有在「产物与状态都空」时才删除（`removeItem` / `pruneStore` 同步改），否则用户关掉 DSH 再回来会发现「页面没了」，而其实只是产物被清过一轮。

## 四、e2e 分层

`node scripts/e2e-all.mjs` 现在八层。新增 L8 `scripts/e2e/l8-session-surface.mjs`：

1. 宿主端口上跑 foundation 内核，`os.web` 可用；
2. 合成插件用 `own-server@1` 挂 `/plugins/l8-demo`、`tool-provider@1` 注册 `l8_echo`——两者都进同一个宿主路由表 / 工具表；
3. gateway 同端口挂 `/s` 与 `/__gateway__`；
4. 两个会话各发布同名 `report.html`，各读各的字节；
5. 会话状态写入、读回、页面可见；
6. 换进程重新打开，状态与产物都还在；
7. 删一个会话，另一个不受影响；
8. gateway 的 `mimeFor` / `escapeHtml` 与 plugin-kit 是**同一个函数**（去重不是文档承诺）；
9. 卸载后路由清零、工具清零、监听句柄回基线。

L7 仍然管「一个套件挂到宿主前缀」；L8 管「几套基建同时在场时只有一个端口，且会话是一级地址」。

## 五、地址只有一种写法

需求和落地对得上，但说明文字里还留着端口——`layers/l3-suites/browser/src/skills/browser/SKILL.md`、`layers/l3-suites/canvas/dsh/AGENTS.md`、`layers/l3-suites/ppt/src/skills/pptist-api/SKILL.md` 三处直接把带端口的回环地址写给模型看。模型照着抄给用户，用户拿到的就是一个换端口、换机器、重启后就打不开的链接。

统一后的模型只有一条 origin 和两种相对路径：

| 呈现什么 | 地址 | 谁给 |
| --- | --- | --- |
| 作品 | `/s/<会话id>/f|app/<名字>` | `gateway_publish` 的 `url`（相对、落盘、稳定）；`open` 仅供当前这次运行点开 |
| 工作台 / 编辑器 | `/capyclaw/<名字>/` | 宿主前缀路由；能力报告给 `editorPath` |

- `layers/l1-drivers/capyclaw-tool-host/src/index.mjs` 的 `createCapabilityReport` 新增 `editorPath: sameOriginPath(editorUrl)`：套件的能力报告从此自带同源相对路径，技能里引用 `editorPath` 而不是 `editorUrl`。
- 三处说明改成相对路径；`docs/guides/plugin-ux-standard.md` 新增「原则 0·B：地址只有一种写法」，把这条写进插件体验标准。
- 守卫 `npm run check:address`（`scripts/checks/check-no-port-address.mjs`）：扫全仓说明文字（`.md` + MCP `instructions*.mjs`，跳过 `docs/history/` 归档），认三类写法——带端口的回环地址、端口占位符、「端口 + 数字」这类说法。
- 没有豁免：这个仓的说明只给 agent 读，地址里一次端口都不该出现；本地怎么直连由命令自己打印绑定地址，不写进文档。

## 七、浮标只列「界面」，不列端口

`@capyclaw/portal-hud` 原来读 `portal-ledger.json` 里的历史地址，把「端口 + 调用次数」画成面板：重启后换了号的老地址照旧列着，点开是死的；`count` 是工具调用次数，和界面无关。它回答的问题本来是「这个工作区现在有哪些页面」，不是「哪些端口被用过几次」。

0.1.11 起宿主半只有一个 `GET /__portal_hud__/state`，返回两段：

| 段 | 内容 | 地址怎么来 |
| --- | --- | --- |
| `sessions` | 每个会话一行，按 `updatedAt` 倒序，最新一条 `current: true` | `pageUrl = /s/<会话id>/`，产物 `url = /s/<sid>/f|app/<名字>` |
| `surfaces` | 工作台 | 台账只用来认出「用过哪些工作台」；地址重算成同源相对路径（异源按 id 推 `/capyclaw/<slug>/`），逐条探活 `200–399` 才留下，结果缓存 15s |

- 没有 `/open`、`/close`、`/clear`，不写文件、不开系统窗口、不记次数；除 GET/HEAD 一律 405。
- 响应里不出现主机名或端口（`routes.test.mjs` 断言 `/127\.0\.0\.1|localhost|:\d{2,5}/` 不命中）。
- 客户端文案同步改成「界面」：浮标是「这个工作区现在有哪些页面」，面板按会话分组（组头「<短会话号> · 当前」，首行是「这一页」），末尾是「工作台」组；行副标题只显示相对路径或「短会话号 · 名字」。
- 探不通的候选直接丢掉——这就是「重启换了号就显示不出来」的正解：宁可不显示，也不给一条点开是 404 的行。
- 回归：`npm --prefix layers/l4-shell/capyclaw-portal-hud test`（33 项）；真机口径用 `globalThis.__DSH_PORTAL_HUD__` 直接看 `sessions()` / `surfaces()`。

## 回归命令

```bash
npm run check              # 全量闸（含端口闸 / 重复实现闸 / 输出位置 / 拼装 / 桥标准 / 平价）
npm run test:all           # 全量单测（407 项）
node scripts/e2e-all.mjs   # 八层 e2e（177 项）
npm run check:ports        # 端口闸
npm run check:duplicates   # 重复实现闸
npm run check:address      # 地址闸（说明文字里不许出现端口）
npm run test:scripts       # 三个闸的自测
node scripts/e2e-all.mjs --layer l8    # 单端口会话层（24 项）
npm --prefix layers/l1-drivers/capyclaw-gateway test
```

最后一次全量结果：`check` exit 0；`test:all` 407 项 0 失败；`e2e-all` 八层 177 项 0 失败（L8 24 项）。

## 回滚

- 去重：把 import 换回各自文件里的常量；闸会把这次回滚判成违规（这是有意为之）。
- 会话状态：把 `sessionPage` 的 state 段、`gateway_session` 工具、`recordSession`/`describeSession` 与控制面两条路由删掉即可；`gateway.json` 里多出来的 `state` 字段对旧代码是中性的（旧代码只读 `items`），不需要迁移。
- 单端口：`os.net` / own-server 的 embedded 分支各有独立监听回退路径，宿主没有 `web()` 时行为与旧版一致。
