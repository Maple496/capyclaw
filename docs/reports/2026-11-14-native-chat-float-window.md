# 原生会话浮窗：改成「就是 dsh 自己的会话窗口」

日期：2026-11-14　范围：`B/official/capyclaw-surface-suite/client/client.js`（NATIVE 段）、`scripts/e2e/native-chat-probe.mjs`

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

## 现在的做法

原则不变：**不重造聊天页**，钉的还是 dsh 那一棵 React 节点，所以标题行、`对话/轨迹/上下文` 页签、消息流、输入框、模型选择、主题全部是原样。

改动点：

1. **不覆盖背景**：`paintNative()` 不再写 `background`，并主动 `removeProperty('background')`；面板自己带主题底色（浅色白 / 深色 `rgb(21,21,23)`）。
2. **窗口外壳跟随主题**：打开时用 `nativeSurfaceColor()` 沿祖先链取样面板实际底色，标题条的底、窗口的边框/阴影都基于它和 `currentColor`，不再写死 `#11161d` / `#e6edf3` / 白色描边。
3. **标题条搬进窗口**：高度 `NATIVE_BAR = 34px`，`top: 0`，会话面板 `top = rect.y + 34`、`height = rect.h - 34`，圆角上沿给标题条、下沿给会话面板，看起来是一个完整的窗口而不是两块。
4. **会话被搬走后主区留白有落点**：浮窗盖不到的那条主区中央放一句「会话在浮窗里 · 点这里收回」，点一下回主窗（`hintTile()`，宽度不足 140px 时自动不显示）。
5. 拖拽（标题条）、右下角缩放、`回主窗`/`×` 逻辑保持不变；关掉后仍按保存的原始 `style` 还原。

## 验证

隔离实例（`.tmp/e2e3`，profile `repro`，229 个 junction 镜像）里跑：

- `node scripts/e2e/native-chat-probe.mjs <url>` → **14/14**。新增两条守卫：
  - `会话面板保留自身主题底色`（`background !== rgb(22,27,34)`）—— 就是这次踩的坑；
  - `标题条贴在窗口内顶部`（`dx=0, dy=34`）。
- 真实鼠标：拖标题条 720→790 / 126→171 并落盘 `{"x":790,"y":137,"w":600,"h":702}`；拖右下角 600×668 → 660×708；点 `×` → `position: relative`；点「会话在浮窗里 · 点这里收回」→ 关闭。
- 交互：浮窗内输入框（contenteditable）可聚焦并输入「浮窗输入测试」。
- 浮窗开着切会话（未命名 → 新会话）：仍钉在原矩形，`[data-conversation-content]` 仍只有 1 个，控制台无报错。
- 浅色 / 深色两套主题各截图一次，见下。

![浅色主题](assets/native-float-after-light.png)

![深色主题](assets/native-float-after-dark.png)

![近景](assets/native-float-closeup.png)

## 生效方式

代码在 `B/official/capyclaw-surface-suite/`（真实 profile 的 `node_modules/@capyclaw/surface-suite` 是指向它的 Junction），客户端 bundle 每次加载页面时从磁盘读：**重启桌面端或刷新窗口即生效**，不需要重新安装插件。

同时这个文件里还带着 2026-11-14 早间的崩溃修复（`slots.inject` 等待 `shell.overlay` 声明 + try/catch），见 `docs/reports/2026-11-14-surface-suite-crash-restore.md`。
