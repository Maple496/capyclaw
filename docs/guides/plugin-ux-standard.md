# DSH 插件体验标准（Plugin UX Standard）

> **本文件不含"接管"这个词，因为它在我们的产品里已经是历史词汇。**
> 显示的界面，必然已经连接。

**版本**: 1.0 · 2026-10-29  
**状态**: 强制标准 — 所有新插件必须遵循，禁止插件各自重复实现

---

## 原则 0：用户永远不需要理解"连接"

插件面板（侧边栏、编辑器、预览窗口）打开即工作。用户看到的永远是一个
**正常工作的界面**，不存在"未连接 / 待命 / 已接管 / 请点重连"这类状态。

> 反例（禁止）：`已接管` ✅ badge、`另一个编辑器窗口接管了这份 deck，本窗口已暂停同步`、
> `编辑器未接管：请确认窗口已打开`、`点击重连` 按钮。

---

## 原则 0·B：地址只有一种写法（同源相对路径）

所有「需要呈现给用户的地址」都落在 **dsh 自己的 origin** 上，只有两种形状：

| 呈现什么 | 地址 | 谁生成 |
|---|---|---|
| 作品（发布出来的文件/应用） | `/s/<会话id>/f/<名字>`、`/s/<会话id>/app/<名字>` | `gateway_publish` 返回 `url`（相对）与 `open`（当前运行的完整地址） |
| 工作台 / 编辑器面板 | `/capyclaw/<名字>/`（同源前缀，由宿主路由给）；按会话归属的地址是 `/capyclaw/<名字>/s/<会话id>/`，会话段由宿主路由剥掉 | 插件从 `webServer.getOrigin()` 或请求 `Host` 拿 origin，自己只往外给相对路径 |

**规矩**：

- 面向用户的文字里只写相对部分（`/s/<会话id>/f/report.html`、`/capyclaw/ppt/`）。**不写端口**，也不写 `127.0.0.1` / `localhost` 的绝对地址——端口是宿主的内部细节，换个会话、换台机器、重启一次都可能变，写进说明就会变成打不开的链接。
- 能力报告同时给两个字段：`editorUrl`（绝对地址，插件内部用）与 `editorPath`（同源相对路径，给模型和用户看）。工具说明书里引用 `editorPath`。
- 守卫：`npm run check:address` 扫全仓 `.md` 与 MCP `instructions*.mjs`，发现把端口写进说明就失败（唯一例外 `docs/history/`，那是归档）。

**工作台是「当前会话的舞台」，地址带会话段**：挂载点仍是 `/capyclaw/<名字>/`，但每个会话有
自己的子树 `/capyclaw/<名字>/s/<会话id>/`——浮标开窗时就用它。窗口**只有一扇**（键就是工作台 id），
切会话时把它的地址改指新会话（`retargetSurfaces()`：只换 `meta.url` / `meta.sessionId`，键与几何不动，
iframe 重载到新会话的舞台）。别按「一个会话一扇窗」做：每切一次会话就多留一扇旧会话的窗，
越积越多，用户还得自己分辨哪扇是谁的。
会话段由基建剥（`@capyclaw/service-host` 的 `dispatch()`
在挂载前缀之后剥一层 `/s/<会话id>`，把 sid 挂到 `u.sessionId` / `req.sessionId`），
插件不需要自己解析，也不需要改任何相对地址；`<路径>/s/<会话id>` 少尾斜杠时宿主 301 补齐。
工作台页面自己决定会话段要不要用（PPT 读自己的 `pathname`，把它记进编辑会话的 `meta`），
页面数据是否隔离由工作台自己负责——**地址形状只有一种，会话是路径里的一段**。

**内容也按会话分**：地址分了、内容没分等于没分。要分内容的工作台把数据落在会话上的做法是
「请求期解析」——`@capyclaw/service-host` 已经把 sid 挂在 `u.sessionId` / `req.sessionId` 上，
工作台用 `AsyncLocalStorage` 把它带进路由深处，再由 store 门面现场选该会话的那一份
（PPT 的 `src/server/store/sessions.mjs`：`<sessionsHome>/<会话id>/deck.json`，
`sessionsHome` = `PPT_SESSIONS_HOME` → 有 workspace 后端时 `$DSH_HOME/ppt-sessions` → 否则
`<hostDir>/sessions`——一个会话一个目录，目录名就是 DSH 的会话 id，形态与
`~/.dsh/sessions/<workspace>/<会话id>/` 一致）。
**会话里不止一份文件，每一份都要按会话分**：PPT 的稿件（`manuscript.json`）曾经是一个全局文件，
新会话一打开就`ppt_outline` 读到别的会话的稿子、再被整篇写进自己的 deck——这类「副产物也跟着
主状态走」的遗漏，比主状态没分还难查。
不带会话的请求只有两种：**MCP 传输形态的工具调用**（DSH 的 mcp-client 只在建连时带固定
header，每次调用不附会话身份），以及老宿主。这类请求落到「最近聚焦的窗口」——编辑器页在
加载与重新聚焦时 `POST <BASE_PATH>/activate` 报一次归属，于是工具写入的是用户正在看的那份稿子。
原生工具面（同进程 `ctx.tools.register`）**必须**用 `exec.agent.session.id` 取调用者会话：
工具改的永远是「调用它的那个会话」的文档，不跟前台窗口走——`@capyclaw/tool-host` 的
`registerWithDsh` 因此把 `exec` 原样传给实现（`execute: (args, exec) => impl(args, exec)`），
工作台在注册表上再包一层 `bindToolsToCallerSession`，把 sid 落进 `AsyncLocalStorage`。

**空文档要空得诚实**：服务端「还没有内容」不能只是一个缺省的键。PPT 的 `deck: {}` 被编辑器
当成「没有文档」跳过加载时，PPTist 会保留它自带的 4 页示例——用户在界面上看到 4 页、工具却报
0 页，两边都「对」，但没人相信对方。两条都做：服务端的空状态里带上文档键（`EMPTY_DOC` 含
`deck: { title: '', slides: [] }`），编辑器把空文档真正加载成 0 页并显示空态提示，
而不是让内置示例冒充内容。

**工具请求也要带会话段**：工具进程里设好 `AsyncLocalStorage` 只解决了一半——工具访问工作台数据
往往走的是**另一个 HTTP 客户端**（PPT 的 `src/mcp/bridge-client.mjs` 向 `PPT_BRIDGE_URL` 发请求），
请求一旦出进程，ALS 就断了，服务端只能回落到「最近聚焦的窗口」。所以基址要按调用者会话拼上会话段：
`<origin><挂载前缀>/s/<会话id><BASE_PATH>`（PPT 的 `sessionScoped()`），拿不到会话时保持原样、
宿主不认会话段（404）时自动退回不带会话的地址。这是「工具只改自己那个会话」的最后一环。

**切会话，窗口跟着走**：当前会话从 A 换成 B 时，归属 A 的工作台窗换键换址到 B（几何保留），
面板里工作台那一组的标题也换成新会话的短号。所以「切会话看不出变化」是不合格的：
至少工作台窗口的地址、标题、面板标题这三处要跟着变。只有拿不到会话 id 时
（宿主没装侧栏服务）才退回全局一扇窗、地址不带会话段。

---

## 原则 0·C：工具返回的就是成品，agent 不需要知道怎么做到的

用工具的那一端（执行 agent）**只该看见结果**：调 `gateway_publish` 拿到 `open`，给用户；调 `ppt_capabilities` 拿到 `editorPath`，打开。地址怎么映射、挂在哪个前缀、走不走反代、端口多少，都是插件的内部实现。

- **工具必须返回可直接使用的东西**：可点开的地址（`open`）、现成的入口（`editorPath`）、现成的状态（`gateway_session` 的 show）。不要让 agent 自己拼地址、算前缀、查端口。
- **说明文字不解释实现**：SKILL.md / instructions 里不写「网关怎么映射」「端口属于谁」「换个机器为什么不变」。这些是给写插件的人看的，写在 `reference/` 与 `ARCHITECTURE.md`；用接口的人看了只会多一层要记住的噪音。
- **两层读者，两层文档**：执行 agent 读 SKILL.md + 工具 schema（做什么、返回什么）；编码 agent 读 `docs/reference/`（怎么实现）。同一份文档不要同时服务两边。

---

## 原则 1：显示即连接（Display Implies Connection）

| 场景 | 行为 |
|------|------|
| 单个面板打开 | 自动成为活动实例，**无任何提示** |
| 多个面板同时打开 | **后打开者自动抢占**（first-claim force），旧面板静默转入待命，不弹提示 |
| 选中的标签页切换回来 | 重新自动抢回，无提示 |
| 心跳中断 | 自动重试 + 自动恢复，无提示 |
| 页面关闭 | 自动释放租约（pagehide/beforeunload），无提示 |

**服务端统一走 `ctx.editorHost`（底层为 `@capyclaw/plugin-kit/editor/lease`）**：

```js
// 宿主/服务端
import { createEditorLease } from '@capyclaw/plugin-kit/editor/lease'
const lease = createEditorLease()
// POST /claim   → lease.claim(body.id, body.force === true)
// POST /release → lease.release(body.id)
// 工具调用前   → await lease.wait({ openHint: '/capyclaw/ppt/', panelHint: '工作台面板' })

// 编辑器页面
import { startAutoAttach } from '@capyclaw/plugin-kit/editor/lease'
startAutoAttach({
  clientId,
  claim: (force) => api('/claim', { method: 'POST', body: JSON.stringify({ id: clientId, force }) }).then(r => !!r.ok),
  release: () => api('/release', { method: 'POST' }),
  onActive: () => { watch(); pump() },
  onStandby: () => {},   // 静默！不要写 UI 提示
})
```

**禁止**：插件自建 claim 循环、自定义"接管"文案、在 UI 上暴露 owner/lease/TTL 概念。

---

## 原则 2：失败的提示必须可操作、且只说"下一步做什么"

如果编辑器确实没开（面板被用户关掉），错误信息应当是下一步动作，而不是内部状态：

> ✅ `PPT 编辑器面板尚未连接（打开 dsh 的 /capyclaw/ppt）。页面加载后会自动连接，无需其他操作。`  
> ❌ `编辑器未接管：请确认窗口已打开（或点重连）`

---

## 原则 3：状态仅用于内部仲裁

owner / lease / TTL / active / standby 只存在于代码内部，用于解决多窗口写入竞争。
它们**不是产品概念**，不得出现在 UI 文案、日志面向用户的部分、MCP 工具错误信息中。

---

## 原则 4：纯内部状态不上屏

面板顶栏只显示真正对用户有意义的信息：文件/文档名、页数、导出按钮等。
连接状态最多用一个不打扰的指示点（绿/灰），且**不漂浮到界面中央**；
推荐完全不显示。

---

## 原则 5：复用，不重复

所有需要"面板 ↔ 宿主"长连接的插件（编辑器、预览器、终端等）：

- 服务端一律使用 `ctx.editorHost`；客户端 lease/auto-attach 来自 `@capyclaw/plugin-kit/editor/lease`
- 面板 HTML 不得自带"重连"按钮或状态横幅
- 心跳、抢占、释放、重试逻辑集中在共享模块里维护

---

## 原则 6：页面改动必须可撤销（装填 / 拆卸对称）

同样是「把聊天面板搬到侧栏」，caption-map 取消后立即复原，chat-dock 取消后界面纹丝不动、只能
刷新 —— 差别不在宿主（两边都是 live applied，`plugin_manager` 对两边都回 `application: "applied"`），
在插件有没有一条对称的拆卸路径。判定标准只有一句：

> **停用插件后，页面必须在当下回到装填前的样子；要刷新或重启才复位，就算不达标。**

所有在客户端改页面（搬节点、注入样式、写 window 全局、挂监听、改内联样式/属性、包方法、留定时器）
的插件，一律走 `@capyclaw/window-kit` 的页面账本，不要手写 cleanup：

```js
const WINDOW_KIT = require('@capyclaw/window-kit')

module.exports = {
  name: 'my-dock',
  inject: ['slots'],
  apply(ctx) {
    return WINDOW_KIT.effect(ctx, 'my-dock: 装填', (page) => {
      const slot = page.own(document.createElement('div'))   // 自造节点：卸载摘掉（含子树）
      host.insertBefore(slot, foot)
      page.adopt(panel, slot)                                 // 搬宿主节点：卸载搬回原位
      page.style('my-dock-style', css)                        // <style>：卸载只摘自己那条
      page.on(window, 'some:event', handler)                  // 监听：卸载摘掉
      page.global('__MY_DOCK__', api)                         // 全局名：卸载还原/删除
      page.put(col, 'position', 'relative')                   // 内联样式：卸载整块还原
      page.attr(el, 'data-mine', '1')                         // 属性：卸载还原/删除
      page.timer(tick, 500)                                   // 定时器：卸载取消
      page.wrap(node, 'removeChild', (prev) => fn)            // 包方法：卸载还原/删除
      return () => { /* 语义收尾：搬回面板、放开侧栏预留…… 在账本回滚之前跑 */ }
    })
  },
}
```

- 账本是**装填动作的副产物**：写了 `page.adopt` 就不可能忘记搬回；记录顺序 = 因果顺序，回滚倒序，
  所以「先建容器、再搬进去」自然还原成「先搬出、再删容器」。
- `mount` 的返回值是语义收尾，在账本回滚**之前**执行；失败只让这块界面缺席，不把 boot 带崩。
- `seal()` 之后晚到的异步回调记账直接落空；异步代码动手前先问 `page.alive()`。
- 没有 `ctx.effect` 的桩环境退化为同步装填并返回账本，`undo()` 等价于 `dispose()`。
- 只碰自己的东西：`global` 只回滚自己那份（被别人覆盖过就不动），`style` 只摘自己那条（同名但已被
  新实例换过的就不摘）。

验收底座：`layers/l2-libraries/capyclaw-window-kit/test/page-ledger.test.mjs`（自带最小 DOM，任何消费者可照抄）；
消费者侧回归示例：`archive/official/capyclaw-chat-dock/test/teardown.test.mjs`。

---

## 检查清单（提交前自查）

- [ ] 打开面板后，界面上没有任何连接状态文字（"已连接/待命/未连接"都不出现）
- [ ] 打开两个面板，后开的那个直接可操作，先开的静默转入后台（无提示）
- [ ] 关闭面板再打开，自动恢复，无需任何点击
- [ ] 工具调用在编辑器未打开时，报错信息只包含"下一步做什么"
- [ ] 所有 claim/心跳/释放代码来自 `ctx.editorHost`（底层 `@capyclaw/plugin-kit/editor/lease`），插件内无重复实现
- [ ] 停用插件后页面立即复原（无 `<style>` 残影、无全局名、无遗留监听/定时器/内联样式），不需要刷新
- [ ] 所有页面改动都登记在 `WINDOW_KIT.effect(...)` 的账本上，没有手写 cleanup 清单

---

**维护**：本标准随共享模块一起演进；修改共享模块即可让所有插件获得同样的行为。
