# 「⇄ 互换」：从「关窗 + 铺主区」改成真正的两扇窗换位置（2026-11-14）

> **后记（2026-11-15）**：@capyclaw/surface-suite 已整体并进 @capyclaw/portal-hud 0.2.0 ——
> 一个包、一份客户端文件、一次 pply，跨包的 window.__CAPYCLAW_* 握手全部删掉。
> 本文记的是合并**之前**「两个包各干一半」的状态；现在的结构与取舍见
> [2026-11-15-surface-merge.md](./2026-11-15-surface-merge.md)。

> 后记（同日晚些时候）：用户随后要求**删掉收起 / 展开与最大化这两套实现**（m02198 / m02221 / m02225）。
> 本文第 2 节之后凡是提到「胶囊上有 收起 / 最大化」「flags 还原 folded/max」「48px 标题条」
> 「nativeMaxRect / maxRect」的段落，都是当时的实现记录，**现在这些都不存在了**：
> 胶囊只剩 `⠿ 拖动 / ⇄ 互换 / ✕`，`place()` 只带 `layer`。判据以
> [layers/l4-shell/capyclaw-portal-hud/README.md](../../layers/l4-shell/capyclaw-portal-hud/README.md)
> 的「⇄ 互换」一节和「窗口的单一真源」一节为准。
>
> 第二次后记：用户又发现**「主窗 ppt-workbench」那块中间态画布**还会冒出来（m02838
> 「不是说 这个中间态窗口已经删除了吗 怎么又出现了」）。原因不是互换还在用它，而是那块画布
> **根本没删** —— `promote/demote/current` + `MainSheet` 一直留着，启动时还会从
> localStorage 的 `capyclaw.surface.main.v2` 读回上一次的 `mainId`。现在整套删掉了：
> 覆盖层、`WINDOW_KIT.Z.mainSheet`、`state.mainId`、浮标面板的「主窗」按钮、`sendToMain`
> 全没了，启动时还会主动删一次那个旧键。所以本文里凡提到「铺到主区 / 主区画布 / promote」
> 的段落也都是历史记录。

## 1. 用户要的是什么

界面里只有两扇窗：**聊天窗口**（聊天区那块大的）和 **PPT 外部窗口**（右下角浮窗）。
「⇄ 互换」应该是：

```
按一下 ：聊天窗口 → 小窗口那一块位置          小窗口里的内容 → 聊天窗口那块位置
再按一下：各自回到最初的样子（矩形、折叠/最大化状态都还原）
```

**同一扇窗换个位置**，不是「关掉再开一页」。

## 2. 旧实现为什么不是这个

旧代码把「互换」实现成了两件事：`hud.close(浮窗)` + `promote(这一页铺到主区)`。
于是：

- 主区多出一块带「主窗 / 刷新 / ⇄ 互换」工具条的画布 —— 用户看不懂这个中间态有什么用；
- 工作台 iframe 被重新创建并重新加载（滚动位置、页面里的临时状态全丢），看起来就不是同一扇窗；
- 换回来时只调 `hud.open({ id, rect })`，标题与地址都没带 → `path=''` → `meta.url=''` →
  `<iframe src="">`（浏览器把它当当前页）→ 窗口里塞了一份 dsh 自己，**全黑**；标题退化成 id；
- 换过去时 `promote()` 传的是**窗口键** `ppt-workbench`，而表面目录里这一页叫 `workbench:ppt`，
  主区查不到 → 那块画布上写着「这个表面还没有可打开的地址」；
- 旧顺序是先 `demote()` + `nativeClose()` 再开窗，开窗失败就两边都没了。

## 3. 现在的做法：只换矩形

| 谁 | 做了什么 |
|---|---|
| `portal-hud` | 新增 `place(id, rect, flags)`：把**已经开着**的窗挪到另一个矩形，键/标题/地址/iframe 全不动；`flags` 还原折叠与最大化（最大化同时记 `prev`）；挪过去的那扇提到最上面 |
| `surface-suite` | `swapCarriers()` 改成：先把会话钉到浮窗现在的矩形，再 `hud.place(浮窗, 聊天区矩形)`；换回来时 `hud.place(浮窗, 原矩形, { folded, max })` 再把会话放回聊天区。全程不 `promote`、不 `demote`、不开窗、不关窗 |
| 聊天区矩形 | 钉住会话之前量一次（`mainAreaOf()`，每次都重量，别用上次的旧尺寸），因为会话一旦 `position:fixed`，主区就可能塌成 0 |
| 层次（第一版） | 有窗躺在聊天区时，**整个窗口层的根节点**降层 —— 根节点是 `position:fixed + z-index`，本身就是一个层叠上下文，层内每扇窗的 z 只在层内比较。降到 1149 会盖住 dsh 自己的浮层（HUD 40、弹层），降到 1 又被主区内容盖住：**只要它还是 body 上一块 fixed，就永远在跟别人抢位置** |
| 真嵌入（最终） | 换成 DOM 嵌入：`EmbeddedPanel` 在主区容器里建一个 `position:absolute; inset:0` 的宿主，用 `createPortal` 把那一页渲染进去。它跟主区内容同一套布局/裁剪/层叠 —— dsh 的浮标与弹层天然在上面，窗口缩放/侧栏开合自动跟着，不需要量矩形、跟随计时器或任何 z-index |
| 不是窗就别挂窗的把手 | 同一扇窗在聊天区时 `chrome: false`：胶囊（拖动/互换/收起/最大化/关闭）与右下缩放手柄整个不画 —— 它接替的是主区内容，不是一扇浮窗。要换回来按**小窗**上的「⇄ 互换」 |
| 走不出去的死角 | 关掉小窗 = 结束互换：`nativeClose()` 会把接替聊天区的那一页放回原小窗位置并恢复普通层，否则聊天区被一页没有把手的页面盖死；`Esc` 也不再关掉 `layer: 'main'` 的那一扇 |
| 删掉主区中间那枚提示块 | 以前会话被钉进浮窗时，主区中央会浮一块虚线「会话在浮窗里 · 点这里收回主窗」（`hintTile`）。互换之后它正好压在嵌进来的那一页上，用户直接说「删了」：收回走小窗上的 `✕` / `⇄ 互换`，不再另外放一个入口 |
| 不用跟随 | 既然挂进主区了，「窗口缩放就重铺」那套（`window.resize` + `ResizeObserver` + 逐步重铺）整个删掉：布局由主区负责，少一套会过期的状态 |
| 「跑一阵之后小窗不出现」 | 三个状态陷阱叠在一起：① 互换方向只看 `NATIVE.open`，而会话本来就可能先在浮窗里（浮标面板的「浮窗」开的），于是这一按被当成「换回来」，把它关了；② 会话被收起过（`folded`）时 `nativeOpen` 直接返回 `true` 而不钉；③ 切过会话之后 DOM 里有多份 `[data-conversation-content]`（隐藏的副本尺寸是 0），钉进了错的那份。现在：方向按 `SWAP_SUB`/`state.mainId` 认；`nativeMoveTo()` 在收起或节点脱挂时重新钉；面板一律选「看得见、面积最大」的那份 |
| 会话浮窗常驻胶囊 | 被钉到浮窗位置的会话，胶囊常驻（`pinned`）：「它是一扇窗，不是页面里的一块内容」。只有指针贴上沿才浮出胶囊的话，互换之后看起来就像聊天窗口不见了 |
| 会话浮窗的按钮补齐 | 以前它只有 `⇄ 互换 / ✕`，和 PPT 浮窗不是同一套。现在补上 `收起 / 展开` 与 `最大化 / 还原`：收起 = 把会话面板原样还回文档流（此刻它被工作台那扇大窗盖着）只留 48px 标题条，展开 = 钉回原矩形；最大化让出顶栏、左右下各留 12px |
| 刷新 | 窗要是还躺在聊天区（`layer: 'main'`），读回来先按 `from` 放回挪过去之前的位置：会话浮窗是 DOM 临时定位，刷新就没了，留一扇大窗只会盖住聊天区 |

副产物：

- 不再有「主区画布」这个中间态；`__CAPYCLAW_SURFACE_UI__.current()` 全程是空的；
- 存储键升到 `capyclaw.surface.main.v2`：旧版本存下来的 `mainId` 是那个中间态的残留，
  读回来只会让聊天区被一块画布盖住，换键等于把它清掉一次；
- 「铺到主区」这条路仍然保留（浮标面板的「主窗」按钮、以及旧残留的兼容），它需要按地址开窗，
  所以 `open()` 的兜底（只给 id 时用 `/state` 表面行补标题/地址、没有地址就写清「这扇窗没有地址」）
  继续留着 —— 那条路以前会开出全黑的空窗。

## 4. 验收

```bash
node --test --test-isolation=none layers/l4-shell/capyclaw-portal-hud/test/client.render.test.mjs    # 50
node --test --test-isolation=none layers/l4-shell/capyclaw-surface-suite/test/client.render.test.mjs # 22
node --test --test-isolation=none layers/l4-shell/capyclaw-surface-suite/test/swap-contract.test.mjs # 3
```

- `swap-contract.test.mjs` 在同一个假宿主里装两份客户端，真的按两次（三个来回），断言：
  按一下之后工作台窗的矩形等于聊天区、`meta`（标题/地址/会话段）逐字未变、`list()` 还是那一扇；
  再按一下回到 `900/120/560/420`；折叠态的窗换过去会展开、换回来仍是折叠。
- `client.render.test.mjs`（surface-suite）用假窗口层断言「只调 `place()`，绝不 `open`/`close`」，
  并且挪窗需要一个真矩形（没有浮窗或窗口层不支持就返回 `false`，什么都不动）。
- `client.render.test.mjs`（portal-hud）覆盖 `place()`：同键同 meta、提顶、`max/prev`、坏矩形不接。

真机口径（重启 dsh 后）：点两下「⇄ 互换」，两次之后浮窗的矩形与内容应当和开始时**一模一样**。

## 5. 顺带把「看起来相似」的两份实现合成一份

互换做通之后暴露出真正的问题：**同一扇窗的外观、按钮、几何，被两个包各写了一遍**，
所以会话窗比工作台窗少了两颗按钮——这不是漏写，是两份实现必然漂开。

现在只有一份（`@capyclaw/surface-suite` 的 `WINDOW_KIT`）：

| 东西 | 以前 | 现在 |
|---|---|---|
| 胶囊按钮（顺序 / 文案 / 折叠时不出最大化） | 窗口层拼一份、表面层拼一份 | `WINDOW_KIT.actions()`，两扇窗都**只交回调**，按钮由外壳组装 |
| 最大化矩形 | `portal-hud` 的 `fitted` 算式 + 表面层另一条 `nativeMaxRect()` | `WINDOW_KIT.maxRect(vp)` |
| 几何常量（12 / 48 / 360 / 260 / 560 / 420） | `W` 与字面量各一份 | `WINDOW_KIT`；窗口层渲染前 `syncGeometryFromKit()` 同步 |
| 层号（主区画布 1150 / 会话面板 1151 / 窗壳 1152） | 两个包里散落 | `WINDOW_KIT.Z` |
| 外壳 | 已经在 `WindowFrame` 里（这一条本来就对） | 不变 |

剩下唯一一份「第二实现」是 `portal-hud` **没装 surface-suite 时的降级表头**——那是降级路径
（README 写明），不是并行维护的第二套窗。

回归测试直接钉这件事：`client.render.test.mjs` 里「两扇窗的胶囊出自同一份」把会话窗真渲染
出来，断言它有 `⇄ 互换 / 收起 / 最大化 / ✕`，折叠时变「展开」且没有「最大化」；
`portal-hud` 那侧断言外壳收到的是 `onSwap/onFold/onMax` 回调，**不再收到一份按钮表**。

## 6. 备注

`layers/l4-shell/capyclaw-portal-hud` 在 `profiles/desktop/node_modules/@capyclaw/portal-hud`
是指回本仓库的 junction；两份都是客户端半，刷新页面就能生效（刷新会重新取客户端脚本，
宿主半没动就不用重启）。