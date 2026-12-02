# @capyclaw/window-kit

窗口几何与 dsh DOM 探针的**唯一底座**。纯客户端模块包：没有宿主路由、没有模型面，
factory 只返回一份 `WINDOW_KIT` 对象，本身零副作用。

## 为什么单独成包

0.2.0 之前这套算式在两个包里各写一份，靠 `window.__CAPYCLAW_WINDOW_KIT__` 全局握手对齐，
于是有「谁先装载 / 探不到对方全局就罢工」的运行时分支，以及多重实现漂移
（用户原话「说明存在多重实现」）。现在算式只有这里一份：

- `@capyclaw/portal-hud`（主区页面）与 `@capyclaw/chat-slot`（会话副窗停靠，2026-11-30 从
  `@capyclaw/caption-map` 拆出；更早的 `@capyclaw/chat-dock` 已退役）都在
  `package.json` 里声明 `dsh.client.external: ["@capyclaw/window-kit"]`，factory 里
  `require('@capyclaw/window-kit')` 取用。
- 模块系统（`@deepseek-ai/dsh-client-modules`）保证 provider 先于 consumer 装载，
  且 factory 记忆化 ⇒ 两个消费者拿到**同一份实例**（单一真源）。
- 两功能包**彼此不 require**，它们之间只走 window CustomEvent 契约
  （`capyclaw:stage` 主→副；`capyclaw:dock` 已随 chat-dock 退役，2026-12-03 删除）。

## 内容

| 成员 | 作用 |
|---|---|
| `GUTTER / MIN_WIDTH / MIN_HEIGHT / DEFAULT_WIDTH / DEFAULT_HEIGHT / CASCADE` | 几何常量（唯一一份表） |
| `zBase / Z` | 浮层层序（副窗面板 1151 / 壳 1152；浮层按钮 `Z.overlayButton` = zBase+400，由 zBase 派生，唯一真源） |
| `FALLBACK_CLEARANCE_WINDOWS / _DARWIN` | 宿主没发布顶栏高度时的兜底 |
| `fitRect(rect, area, options)` | **唯一夹算式**：整块收进视口，大过先缩再夹位置 |
| `frameLayout(box, live)` | 账本矩形就是画面矩形（live 恒 null） |
| `largestVisible / mainPanel / conversationRoot / conversationShown` | dsh DOM 探针（唯一判据） |
| `sidebarPanel / sidebarScroller` | 左侧栏探针：`_footArea` 底行找列（折叠轨 / 藏底行 = null）；列里找纵向滚动视口（`data-sidebar-scrollport` / `_scrollArea`） |
| `mountOverlay(ctx, slot, entries)` | 浮层注册样板（等插槽声明、去重、失败只缺席；返回卸载函数） |
| `page()` / `effect(ctx, label, mount)` | **页面改动账本**：登记 own/adopt/put/attr/style/on/global/timer/wrap，卸载倒序回滚（见下） |
| `sameRect / finiteRect` | 矩形去重 / 半残几何校验 |

## 页面改动契约（装填 / 拆卸必须对称）

用户报过：同样「把聊天面板搬到侧栏」，caption-map 取消插件立即复原，chat-dock 取消后界面纹丝不动，
只能重启。宿主对两者都回 `application: "applied"`（live 摘 entry），差别在插件**没有拆卸路径**，
页面上的 `<style>`、侧栏列 `position`、window 全局、舞台监听全留在原地。

规则：**停用插件后页面必须在当下回到装填前的样子**。做页面改动的客户端插件一律用：

```js
const WINDOW_KIT = require('@capyclaw/window-kit')

module.exports = {
  name: 'my-dock',
  inject: ['slots'],
  apply(ctx) {
    return WINDOW_KIT.effect(ctx, 'my-dock: 装填', (page) => {
      const slot = page.own(document.createElement('div'))  // 自造节点：卸载摘掉
      host.insertBefore(slot, foot)
      page.adopt(panel, slot)                                // 搬宿主节点：卸载搬回原位
      page.style('my-dock-style', css)                       // <style>：卸载只摘自己那条
      page.on(window, 'some:event', handler)                 // 监听：卸载摘掉
      page.global('__MY_DOCK__', api)                        // 全局名：卸载还原/删除
      page.put(col, 'position', 'relative')                  // 内联样式：卸载整块还原
      page.attr(el, 'data-mine', '1')                        // 属性：卸载还原/删除
      page.timer(tick, 500)                                  // 定时器：卸载取消
      return () => { /* 语义收尾：搬回面板、放开侧栏预留……在账本回滚之前跑 */ }
    })
  },
}
```

- 账本是装填动作的副产物，记录顺序 = 因果顺序，回滚倒序 ⇒「先建容器再搬进去」还原成「先搬出再删容器」。
- `mount` 的返回值是语义收尾，在回滚之前执行；装填抛错只让这块界面缺席，不把 boot 带崩。
- `seal()` 后晚到的异步回调记账落空（先问 `page.alive()`）。
- 没有 `ctx.effect` 的桩环境退化为同步装填并返回账本，`undo()` = `dispose()`。
- 只回滚自己那份：`global` 遇别人覆盖不动，`style` 遇新实例换过的不摘。
- 底座测试：`test/page-ledger.test.mjs`（自带最小 DOM，15 项）；消费者回归示例：
  `archive/official/capyclaw-chat-dock/test/teardown.test.mjs`。

## 约束

- 单文件自包含 module node（不拆相对 chunk）；它是叶子，不 require 任何消费者（无环）。
- factory 无副作用：不发全局、不碰 DOM。全局 `__CAPYCLAW_WINDOW_KIT__` 由消费者 apply 发布。

## 测试

```
node --test test/*.test.mjs
```

`geometry.test.mjs`（15 项）：常量 / `fitRect`×3 / `frameLayout` / `sameRect`+`finiteRect` /
`mainPanel`+`conversationRoot` / `conversationShown` / `sidebarPanel`+`sidebarScroller`×2 /
稳定性 fuzz×5。

`page-ledger.test.mjs`（15 项）：adopt 搬回（含顺序、原位消失退化到末尾）/ put 整块还原 /
attr 有无两态 / style 只摘自己 / on / global（新老名字、被别人覆盖不动、壳 window 装载也写真宿主）/
timer / wrap / seal / 倒序回滚 / effect 两条路径（`ctx.effect` 有与无）/ 装填抛错不崩。