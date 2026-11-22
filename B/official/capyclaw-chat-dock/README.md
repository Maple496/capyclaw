# @capyclaw/chat-dock · 会话副窗（已被 caption-map 取代）

把会话面板搬成侧栏底部的内嵌副窗：标题栏、消息、输入框一起，接在侧栏底栏行
之上，随侧栏宽度伸缩。装填/拆卸对称，停用插件即搬回原位。

> **已退役**：同样的搬迁现在由 `@capyclaw/caption-map` 的「聊天窗停靠」半
> （包内分块 `client/client.chat.js`）实现，更轻、和「底栏映射」共用一套门控
> 与 `@capyclaw/window-kit` 账本。**不需要再启用本插件**。
>
> 本包保留两个作用：
> 1. 老 profile 里已经启用它的，不会因为插件消失而报组合错误；
> 2. 兼容：`apply` 见到 `window.__CAPYCLAW_CHAT_DOCK_OWNER__`（由 caption-map
>    的 `client.js` 在 `apply` 首行写入）就整个让位，直接 `return null`。

## 迁移

```text
停用：@capyclaw/chat-dock
启用：@capyclaw/caption-map（会连带需要 @capyclaw/window-kit）
```

两个都启用也不会打架：caption-map 在场时 chat-dock 让位。反过来只有
chat-dock 在场时，它照旧自己搬（这就是兼容路径）。

## 这一版做了什么（历史）

- 真·DOM 搬迁：会话面板 `appendChild` 进侧栏列的 `div[data-capyclaw-dock-slot]`，
  给原父节点打 `removeChild/insertBefore/replaceChild` 容错补丁，避免 React
  切会话时摘一个已被搬走的节点抛错；
- 侧栏底部预留空间、底栏行上移，面板底边贴 `footRect.top - DOCK_GAP`；
- `NativePortal`：面板经 `ReactDOM.createPortal` 渲染进侧栏槽（单实例、单所有权）；
- 常驻：`PERMANENT = true`，`ensurePermanentDock()` 启动时 40 次 × 250ms 重试，
  `nativeClose` 在常驻态是空操作；
- 曾经的坑（现在都写进了 caption-map 那份简化实现）：写死底色会在浅色主题下
  黑底黑字；切会话时被吞掉的 `removeChild` 会导致新旧面板轮流重钉的死循环；
  fixed 浮层会被侧栏「…更多」菜单压住（z-index 1151 也压不过）。

## 结构

- `index.js`：宿主半，无状态。
- `client/client.js`：浏览器半（约 1800 行），见上；`apply` 用
  `WINDOW_KIT.effect(ctx, 'chat-dock: 侧栏内嵌', mount)` 登记，卸载时
  `unmountDock()` 搬回原位、撤监听、摘 `<style>`、清全局。
- `test/`：90 项 `node --test`，覆盖装填/拆卸对称、切会话重钉、soak、freeze、
  缺底座不炸 boot 等。跑：`npm test`（`node --test "test/*.test.mjs"`）。
