# 原生会话浮窗：改成「就是 dsh 自己的会话窗口」

> **后记（2026-11-15）**：@capyclaw/surface-suite 已整体并进 @capyclaw/portal-hud 0.2.0 ——
> 一个包、一份客户端文件、一次 pply，跨包的 window.__CAPYCLAW_* 握手全部删掉。
> 本文记的是合并**之前**「两个包各干一半」的状态；现在的结构与取舍见
> [2026-11-15-surface-merge.md](./2026-11-15-surface-merge.md)。

日期：2026-11-14　范围：`layers/l4-shell/capyclaw-surface-suite/client/client.js`（NATIVE 段）、`scripts/e2e/native-chat-probe.mjs`

## 用户看到的问题

打开浮窗后，会话区是「黑底黑字」：CapyClaw 标志、`工作区 · <workspace>`、`标准模式` 这些文字几乎看不见，整块像是坏的；顶部还有一条深色标题条飘在窗口外面。

![修复前](assets/native-float-before.png)

## 根因

浮窗并没有另造聊天页，它是把 dsh 自己的会话区（`[data-conversation-content]` 的父节点）用 `position: fixed` 钉到浮窗矩形上。问题出在钉住时顺手覆盖了面板的背景：

```js
el.style.setProperty('background', '#161b22', 'important')   // ← 写死的深色
el.style.setProperty('box-shadow', '0 24px 64px rgba(0,0,0,.55)', 'important')
```

面板本身是**跟随主题**的：浅色主题下底色是白、文字是 `rgb(15,17,21)` 的近黑色；`#161b22` 一盖上去，文字和背景就撞在一起变成黑底黑字。深色主题下反而看起来正常，所以这个 bug 只在浅色下暴露。

标题条的问题独立：它 `position:absolute; top:-36px` 挂在窗口矩形的**上方**，与窗口是两块并不相连的深色块。

## 现在的做法：窗口里只有会话本身

原则：**不重造聊天页**。浮窗钉的就是 dsh 那一棵 React 节点（`[data-conversation-content]` 的父节点），所以标题行、`对话/轨迹/上下文` 页签、消息流、输入框、模型选择、主题全部是原样——不是「照着做」，而是同一份 DOM。

窗口外壳上不再挂任何自己的标题栏，会话面板 = 窗口：

1. **面板铺满窗口**：`top = rect.y`、`height = rect.h`（原来要减掉 34px 的标题条），四角统一 10px 圆角，外壳只留 1px 淡描边 + 投影。
2. **不覆盖背景**：`paintNative()` 不写 `background`，并主动 `removeProperty('background')`；底色由面板自己带（浅色白 / 深色 `rgb(21,21,23)`）。
3. **手柄只在指针贴上沿时浮现**：外壳 `pointerEvents: none`，默认不占位；`pointermove` 落在距上沿 16px 的条带内才渲染 26px 小胶囊（`⠿ 原生会话 | 回主窗 | ×`），`top: -13` 骑在窗口上沿。拖动期间（`NATIVE.dragging`）不收起，避免手「滑脱」。
4. **缩放**：右下角 16px 手柄常驻，透明度 0.35，浮现手柄时变 0.9。
5. **主区落点**：浮窗盖不到的那条主区中央放「会话在浮窗里 · 点这里收回」，点一下回主窗（`hintTile()`，可用宽度不足 140px 时自动隐藏）。
6. 关掉后按保存的原始 `style` 还原。

## 验证

隔离实例（`.tmp/e2e3`，profile `repro`，229 个 junction 镜像）里跑：

- `node scripts/e2e/native-chat-probe.mjs <url>` → **15/15**；`node scripts/e2e/client-boot-probe.mjs <url>` → **13/13**（上面两处改动没碰启动路径）。
  新增/改写的守卫：
  - `会话面板保留自身主题底色`（`background !== rgb(22,27,34)`）—— 就是这次踩的坑；
  - `会话面板铺满整个窗口（没有额外标题栏）`（面板矩形 ≡ `[data-capyclaw-native-shell]` 矩形，`panel=92+562 shell={x:622,y:92,w:538,h:562}`）；
  - `手柄平时不占位` + `指针贴上沿浮现拖动/收回手柄`（`dy=12`）。
- **像素级比对**：把浮窗矩形设成主区会话面板的矩形（`{x:280,y:0,w:1160,h:900}`）后截图，与未开浮窗的主区截图做差：面板区域内只有 **0.78%** 像素不同，且差异全在描边/圆角与文字次像素抗锯齿上（见下图，放大 8 倍）；`close()` 之后整页与打开前 **逐像素完全一致**（差异像素 0）。
- 真实鼠标：拖手柄 720,126 → 790,171 并落盘 `{"x":790,"y":137,"w":600,"h":702}`；拖右下角 600×668 → 660×708；点 `×` → `position: relative`；点「会话在浮窗里 · 点这里收回」→ 关闭。
- 交互：浮窗内输入框（contenteditable）可聚焦并输入「浮窗输入测试」。
- 浮窗开着切会话（未命名 → 新会话）：仍钉在原矩形，`[data-conversation-content]` 仍只有 1 个，控制台无报错。
- 浅色 / 深色两套主题各截图一次。

![浅色主题](assets/native-float-after-light.png)

![深色主题](assets/native-float-after-dark.png)

![贴近上沿时浮现的手柄](assets/native-float-chrome.png)

![近景](assets/native-float-closeup.png)

![与主区逐像素对比的差异图（放大 8 倍，只剩描边与抗锯齿）](assets/native-float-pixel-diff.png)

## 生效方式

代码当时在 `layers/l4-shell/capyclaw-surface-suite/`（真实 profile 的 `node_modules/@capyclaw/surface-suite` 是指向它的 Junction）—— 那个包已于 2026-11-15 整体并入 `@capyclaw/portal-hud`，路径不再存在，见 [2026-11-15-surface-merge.md](./2026-11-15-surface-merge.md)。客户端 bundle 仍是每次加载页面时从磁盘读：**重启桌面端或刷新窗口即生效**，不需要重新安装插件。

同时这个文件里还带着 2026-11-14 早间的崩溃修复（`slots.inject` 等待 `shell.overlay` 声明 + try/catch），见 `docs/reports/2026-11-14-surface-suite-crash-restore.md`。
