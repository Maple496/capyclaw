# 重复实现审计：portal-hud × surface-suite

> **后记（2026-11-15）**：@capyclaw/surface-suite 已整体并进 @capyclaw/portal-hud 0.2.0 ——
> 一个包、一份客户端文件、一次 pply，跨包的 window.__CAPYCLAW_* 握手全部删掉。
> 本文记的是合并**之前**「两个包各干一半」的状态；现在的结构与取舍见
> [2026-11-15-surface-merge.md](./2026-11-15-surface-merge.md)。

用户的原话：

> 「现在效果已经很好了 但是我想让你更进一步 看看这个插件里面有没有重复实现 看看能不能尽可能多的使用 dsh 本身的基础设施」
>
> 「减少重复实现」

这份记录清点的是 `layers/l4-shell/capyclaw-portal-hud` 与 `layers/l4-shell/capyclaw-surface-suite`
两个客户端里「同一件事写了两遍」的地方，以及哪些已经改走 DSH 自己的设施。

## 为什么会有重复

这是被用户撞出来的，不是设计出来的。前面几轮里用户连着说过三次：

- 「还是没有统一」
- 「那个聊天窗口对应的那个子窗口 移动效果就很好, ppt 对应的子窗口就非常卡」
- 「说明存在多重实现, 请统一用 聊天窗口用的那种实现方案」

教训很直接：**同一件事只要有两份算式，两扇窗就会在某个边角上分开**，而且分开的地方
往往要用户点到才发现（比如「点了插件，插件显示不出来」「窗口拉回原处，子窗回不到原位」）。

## 硬约束

客户端插件之间不能 `require` 彼此：`layers/l4-shell/*/client/*.js` 里只有 `require('react')` 与
`require('react-dom')` 两种依赖，共享只能走 `window.__CAPYCLAW_*__` 全局。同时：

- `capyclaw-portal-hud` 是**公开包**（`0.1.12`，`publishConfig.access: public`）；
- `capyclaw-surface-suite` 是**私有包**（`0.1.0`，`private: true`）。

所以「单一真源」只能落在那份私有包里，公开包用 `window.__CAPYCLAW_WINDOW_KIT__` 探测、
拿不到就走自己的降级路径。

## 清点与处置

| # | 重复的东西 | 原来几份 | 现在 | 处置 |
|---|---|---|---|---|
| 1 | 「哪个节点是看得见的那个」`largestVisible` | 2（表面层 `nodesOf`+`largestVisible`、窗口层一段 `for` 循环） | `WINDOW_KIT.largestVisible` | 删掉表面层那两个函数，两包都调 kit |
| 2 | 「会话根是谁」`conversationRoot` / `findConversationRoot` | 2（一处按 `parentElement` 取、一处按尺寸判） | `WINDOW_KIT.conversationRoot` | 同上 |
| 3 | 「会话还在屏幕上吗」`conversationShown` / `conversationOnScreen` | 2 | `WINDOW_KIT.conversationShown` | 同上；这条判据错了会「一扇窗藏了、另一扇还盖着」 |
| 4 | 「主区容器在哪」`mainPanelEl` / `mainPanel` | 2（完全一样） | `WINDOW_KIT.mainPanel` | 删掉表面层那份 |
| 5 | 拖动算式 `frameMove` / `moveRect` | 2 | `WINDOW_KIT.dragRect` | 表面层删函数、窗口层转发 |
| 6 | 缩放算式 `frameResize` / `resizeRect(direction)` | 2（一份只会往右下长大） | `WINDOW_KIT.resizeRect` | 同上；八向手柄与单个角手柄走同一个函数 |
| 7 | 浮层注册样板（`slots.inject` + `register` + disposer） | 2（连注释都一样） | `WINDOW_KIT.mountOverlay` | 两包 `apply` 都调它 |
| 8 | 窗口外壳（胶囊 / 拖拽 / 缩放 / 关闭） | 2（`WindowFrame` 与 `PortalWindow` 自带表头） | 一份 `WindowFrame` | **已搬走**：外壳与 `WINDOW_KIT` 从私有的 surface-suite 挪进公开的 portal-hud，surface-suite 只留取值器（拿不到就整体不出手），本包的降级表头窗（约 250 行）删掉了 —— 见下一节 |
| 9 | 存储与自愈（`readStored/persist` 与 `readRect`） | 2 | 保留 | 粒度不同（整份面板账本 vs 单扇窗矩形），算不上同一件事 |
| 10 | 互换调用链（`swapCarrier` 与 `swapCarriers`） | 2 | 保留 | 一边是浮标入口、一边是实现，都是薄适配 |

## #8 窗口外壳：已经搬完（用户 m03510「同意你的提议 请你进一步优化」）

外壳（`WindowFrame`）与几何（`WINDOW_KIT`）原本在**私有**的 surface-suite 里，公开的 portal-hud
只能运行时探测 `window.__CAPYCLAW_WINDOW_KIT__`；探测不到就退回首版自己画的那套表头窗（约 250 行，
`begin()` + `header` + 八枚 `handles` + `shield`）—— 于是「单独装 HUD」与「HUD + 表面层」是同一种
窗口的两份实现，拖动卡顿与按钮差异的根子都在这里。

现在反过来：

- 真源在 `layers/l4-shell/capyclaw-portal-hud/client/client.js`：`WINDOW_KIT`（几何 / 层号 / 夹取 /
  拖动缩放算式 / 找节点 / 浮层注册 / 按钮表）与 `WindowFrame`（描边、胶囊、虚框拖动、缩放、关闭）。
- 本包的降级表头窗**删掉**了：`PortalWindow` 现在只算矩形、交回调，画出来的永远是同一枚 `WindowFrame`。
- 表面层 `layers/l4-shell/capyclaw-surface-suite/client/client.js` 只留 `windowKit()` / `frameComponent()`
  两个取值器 + 一枚只读 getter 代理（`WINDOW_KIT.fitRect(...)` 这样照写，但实现一份不留）；
  拿不到全局时 `NativeLayer` 直接不渲染、`nativeOpen` / `swapCarriers` 直接返回 `false`。
- 两枚全局由本包的 `apply` 发布：`window.__CAPYCLAW_WINDOW_KIT__`、`window.__CAPYCLAW_WINDOW_FRAME__`。

代价与取舍：surface-suite 少了「自包含」，它现在**必须**与 portal-hud 同时装；换来的是窗壳只有
一份、公开包自给自足。测试里表面层的宿主会先把 portal-hud 的客户端条目装进同一个假 `window`
（`layers/l4-shell/capyclaw-surface-suite/test/client.render.test.mjs` 的 `HUD_CLIENT`），
这也顺带证明了两枚全局真的挂得出来。

**加载顺序兜底**：两个客户端条目都是 `immediately: true`，谁先 `apply` 不保证。表面层先跑时
拿不到全局，它的 `apply()` 里那个 `arm()` 会每 50ms 重试一次（上限 2 秒），等到本包把两枚全局
挂出来就自己补登记浮层；等待期间对外入口照挂、调用返回 `false`，不会报 TypeError、也不画空窗。
`context.__armOverlay` / `context.__mounted` 把这条路露给测试（用例：「公开包晚到一步：先登记不上，
它一出现就自己补上，不用刷新」）。

## 已经在用 DSH 设施的部分

| 设施 | 用在哪 |
|---|---|
| 插槽 `ctx.slots.inject` / `register`（`shell.overlay`，order 90/91/93） | 浮标、窗口层、表面层都是浮层条目，不自己往 body 上挂根节点 |
| `uiSession` 服务（`ctx.get('uiSession').adapter.current`） | 浮标要知道当前会话，才能把工作台窗口挂到会话名下 |
| `sidebarRight.mounted` | 判断右侧栏是否展开（量聊天区之前） |
| CSS 自定义属性 `--dsh-frame-top-clearance` / `--dsh-windows-titlebar-height` / `--dsh-frame-chrome-top` | `frameTopClearance()`：让出 dsh 自己的顶栏，不再写死 48px |
| `fetch(..., { credentials: 'include' })` 到插件服务 | 表面目录 `/list`、`/state` 快照 |
| 主题色（`--dsw-alias-*`） | 胶囊按钮的 danger 色、面板底色 |

## 没有采用 DSH 设施的部分

- **页内浮窗组件**：DSH 没有提供可复用的窗口壳（拖拽/缩放/层叠），`capyclaw-portal` 那套是
  「把服务页面弹成操作系统级小窗（Edge `--app`）」，前提是窗口得由操作系统画，页内这一层
  它管不到。所以窗壳只能自己写一份 —— 这一份放在 surface-suite 里，两扇窗共用。
- **窗口矩形持久化**：没有通用的「视图状态」服务可存这个，仍是各自 `localStorage`。

## 验收

六个测试文件 **105 pass / 0 fail**（`node <文件>` 直接跑；`node --test` 在这个沙箱里会
spawn EPERM）：

- `layers/l4-shell/capyclaw-portal-hud/test/client.render.test.mjs` 52
- `layers/l4-shell/capyclaw-portal-hud/test/routes.test.mjs` 7
- `layers/l4-shell/capyclaw-portal-hud/test/surfaces.test.mjs` 6
- `layers/l4-shell/capyclaw-surface-suite/test/index.test.mjs` 10
- `layers/l4-shell/capyclaw-surface-suite/test/client.render.test.mjs` 27
- `layers/l4-shell/capyclaw-surface-suite/test/swap-contract.test.mjs` 3

两个 `client.js` 的 `node --check` 通过；两包 `client.js` 里已经搜不到
`nodesOf` / `findConversationRoot` / `conversationOnScreen` / `mainPanelEl` / `frameMove` / `frameResize`。

## 下一刀（如果需要）

1. 把 `WindowFrame` + `WINDOW_KIT` 搬进公开包（见 #8），消掉最后这 250 行；
2. 表面目录改吃 DSH 自己的 surface 注册表（如果它对外暴露了列表接口），少一条 `/list`；
3. 两扇窗的矩形改存到一个共享的 profile 级 key，避免「两个包各存一半」。
