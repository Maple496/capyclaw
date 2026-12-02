# @capyclaw/chat-slot

让会话面板（「标题 + 页签 + 正文 + 输入框 + 输入框底下那排统计」那一整块）**出现在侧栏列的位置上**。

## 原生优先（2026-11-30 重写）

面板的 DOM **一个节点都不搬**：React 在哪儿渲染它、它就在哪儿，本包只给它加一个属性
（`data-capyclaw-chat-panel`），用 `position:fixed` + `:root` 上的 CSS 变量把它「投影」到侧栏列上。

于是这些能力天然保持原生，本包一行都不用碰：

- 输入框（Lexical）：不复绑、不接管，打字/输入法/粘贴全是原生那条路径；
- 输入框底下那排数值（吐字速度 / 上下文 / 缓存命中率）：原样保留，不藏不改写；
- 页签（对话 / 轨迹 / 上下文）：原样保留，塞不下时交给宿主的 `visibleViewLimit` 处理；
- 内部滚动与「输入框粘底」：座位还是宿主自己的 `position:sticky`，一个字没改。

宽度跟着侧栏列走，高度在标题栏形态下占满整列、其余形态夹在 220–520px 并贴列底。
停用插件即还原：摘属性、清变量、撤样式。

窄栏适配只加了一条：会话头部允许换行。原生 header 是 `grid` 两列，右列
`headerUtilities`（附件 / 工作区 / 分组那排芯片）是 `flex:none`，侧栏列只有 ~408px 时
整排向右溢出、盖到主区上（2026-11-30 用户报的「顶栏和别的窗口重叠」）。
停靠态让它换行即可，主区形态一个字不动。

## 图层：和主区同层，不是浮层（2026-11-30 用户要求）

停靠面板与占位卡都用 `z-index:10`（源码里的 `PANEL_LAYER`）。**不要抬到 20 以上。**

宿主 `dsh-client-ui-layout` 的 AppFrame 层叠刻度（读宿主源码确认）：

| 层 | 宿主元素 | z-index |
| --- | --- | --- |
| 列内内容 | 正文交互 / 回到底部 / 输入框底座 / 工作区行 | 0–10 |
| 列边框拖拽条 | `.handle` | 11 |
| 标题栏吸附控件 | `.leadingSeat` | 15 |
| **shell 浮层** | `shell.overlay` 槽位（`.overlayLayer`） | **20** |
| sidebar drawer | 抽屉列 / 遮罩 | 70 / 71 |

关键：`shell.overlay` 是**自带层叠上下文**的绝对定位层（`position:absolute;z-index:20`）。
插件弹窗写多大的 z-index 都被封顶在这一层——CapyClaw 环境管理的 `.cenv-root` 写
`z-index:1200`，有效层级仍然只是 20。

聊天窗原来写 30，比 20 高，于是压在主区所有弹窗上面：环境管理弹窗居中打开，左半边
正好落在聊天窗下面被裁掉（2026-11-30 用户报的那张图）。**修法是把聊天窗放回内容层，
不是抬高弹窗**——弹窗在 overlayLayer 里怎么抬都抬不过 20。

10 同时保证：列边框拖拽条（11）与标题栏控件（15）仍在聊天窗之上，可点可拖。
要盖主区就得走宿主的 `shell.overlay`，别靠聊天窗的 z-index。

## 主区被全局面板占用时（插件页 / 市场）

主区是 root 作用域的 **keyed 槽位**：同一时刻只渲染一条注册——会话，或者某个全局面板
（插件页 `plugins` 就是其中之一；`AppFrame` 用 `entryKey: activePanelId ?? 'conversation'` 二选一）。
因此打开插件页时，会话面板会被宿主**整棵卸载**，本包要投影的那个对象暂时不存在。

**这不是故障，不报红条。** 此时左列改放一张占位卡（虚线框 +「插件页已打开」+「返回对话」按钮）：

- 判据优先读宿主布局服务的 `layout.panelInfo.activePanelId`（`selectPanel` 改的真源），
  读不到再退回主区面板上的 `data-global-panel`（`AppFrame` 直接渲染出来的属性）；
- 按钮调 `layout.selectPanel(null)`（`null` = 不选任何面板 = 会话）；拿不到布局服务时
  兜底点侧栏第一个会话行；两条都不行就在卡上写「返回失败：请点侧栏里的会话，或顶部的会话页签」；
- 会话回来（切回对话 / 点会话）时自动撤卡并恢复正常停靠。占位卡只是 `document.body` 下
  一个 `position:fixed` 的兄弟节点，不改宿主任何东西。

`diagnose()` 对应两个字段：`occupied`（主区是否被全局面板占用）与 `placeholder`（占位卡是否在场）。
两者都 `false` 而 `active` 也 `false`，才是真丢了面板。

## 侧栏列的三级定位（2026-11-30 夜补，macOS 反馈）

侧栏列不能只认一个哈希类名——宿主版本一换，`[class*="_footArea"]` 就可能对不上，而对不上时
以前是「安静地不干活」：左侧空白、控制台一行 warn 都没有，用户看到的就是「左侧没有聊天窗口」。

现在是三级链，认到哪一级都算出同一个几何（`diagnose().columnSource` 会写明是哪一级）：

| 级 | 锚点 | 列 | 底锚 |
| --- | --- | --- | --- |
| 1 `foot` | `[class*="_footArea"]`（侧栏底行） | 底行的父节点 | 底行的顶（最精确） |
| 2 `sessions` | `[data-row-key^="session:"]`（会话行，跨插件契约） | 往上走到宽 120–760、高 ≥320 的祖先 | 整列底部 |
| 3 `name` | `[class*="_sideBar"\|"_sidebar"]`（贴左边的整列） | 该列本身 | 整列底部 |

没有会话行、也没有别名类名时仍然保持原生布局（折叠轨 / 抽屉 / 首装都是正常态，不报错）。
真想知道当下发生了什么，看 `diagnose()` 的 `sawChat` / `sawColumn` / `columnSource` 三个字段：
`sawChat:false` = 会话面板没在；`sawChat:true && sawColumn:false` = 面板在、侧栏列没认出来。

## 边界

只做一件事：**改位置**。没有浮窗外壳、没有「钉住 / 收起 / 召回按钮」、没有主区舞台协议、
没有几何账本、没有拖动——那套是老的 `@capyclaw/chat-dock` 为「能拖能收、跟着舞台换页重钉」
准备的，已退役。

2026-11-30 从 `@capyclaw/caption-map` 拆出：区域映射（标题栏几何）只在 Windows 标题栏下生效，
聊天窗停靠跨平台常驻，本来就是两条独立路径、两套门控；合在一个包里只是打包方便。

## 为什么以前「聊天窗很容易丢」

旧实现把 `[data-conversation-content]` 的父节点**物理搬进**侧栏槽里，于是要一路追着 React 跑：
容错补丁打 swallowed 标记、僵尸面板只摘不复活、两拍断环、同层守卫、热更残留清理、
复绑 Lexical、开局 40 次重试……而且定位全靠 CSS modules 哈希类名（`[class*="_footArea"]` 之类），
宿主一改类名整块失效；失效时只在控制台留一行 warn，界面上什么都没发生。

再加上一度把实现拆成 `client/client.chat.js` 由 `require.async` 取用，改名丢掉 `client.` 前缀后
加载器直接抛 `client-modules: invalid relative chunk request`，`install()` 一次都没跑过——
用户体验就是「左侧聊天窗消失了」，且没有任何提示。

现在的链路是：入口文件 → `apply()` → 加属性 + 写变量。没有第二次网络请求、没有节点搬迁、
没有需要追赶的 React 生命周期。

## 底座

几何探针与页面账本在 `@capyclaw/window-kit`（`dsh.client.external` 声明）。
本文件内联了一份最小面做兜底（macOS 的 boot graph 不含外部模块时仍可工作），
外部模块三个关键面齐全时优先用它。

## 已知前提（实测过，宿主升级要重新确认）

`position:fixed` 不会被祖先的 `overflow:clip/hidden` 裁掉——前提是祖先链上没有
transform / contain / will-change。2026-11-30 实测 11 层祖先全部为 `none`。
宿主将来若给某层加上这些属性，面板会跑偏；届时 `mount()` 的自检会**撤掉停靠并弹可见提示**，
不再静默失效。回归用例见 `test/chat-slot.test.mjs`。

## 排查（出问题先看这里，不要先读代码）

本包对宿主 DOM 的依赖**全部**收在 `client/client.js` 顶部的 `HOST_CONTRACT` 契约表里，
每一项都写着：选择器/属性、它是什么（`what`）、为什么必须有（`why`）、缺了会怎样（`degrade`）。
CSS 里的宿主选择器由这张表拼出来，业务代码里不再出现第二份字符串。

三步定位：

1. 控制台跑 `__capyclawChatSlot.diagnose()`；
2. 看 `anchors`：哪项 `false` 就是宿主那处变了——对照 `CONTRACT[key].degrade` 就知道后果，
   常见的是升级 DSH 后 CSS modules 哈希类名或 `data-*` 变了；
3. 看 `sawChat` / `sawColumn` / `columnSource`：面板在不在、侧栏列认没认出来、靠哪一级认出来的
   （`foot` / `sessions` / `name`）。`sawChat:true` 而 `sawColumn:false` 就是「面板在手边、
   列找不到」，这时左侧会**空着**——三级兜底全落空才可能出现，属于宿主结构大改；
4. 看 `reason`：最近一次失败的命名原因码（`no-panel` / `no-column` / `hijacked` / `no-kit`），
   和左下角红条同源；`geometry` / `mode`（`fill` 占满整列、`dock` 贴列底）说明当前停靠结果。

失败一律**可见**：装不上、面板找不到、定位被祖先 transform 劫持，都会弹红条并写进 `reason`，
不再只往控制台丢一行 warn。

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.js` | 宿主半：`createPlugin` 描述符 + 幂等挂载（重复启用不报 E_DUP_PLUGIN） |
| `client/client.js` | 浏览器半（单文件）：声明让位标记 → 找列 → 标记面板 + 写几何变量 → 盯 React 换节点 → 拆 |
| `cordis.patch.yml` | bundle patch：一行插件本体，无 config |