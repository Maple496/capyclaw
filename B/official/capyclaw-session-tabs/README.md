# @capyclaw/session-tabs

DSH Web shell 的**浏览器式会话标签条**——纯呈现层（薄 UI）。单一职责：只负责"把受管会话画成标签 + 翻译用户意图"，**不做任何会话管理**。

会话的保活、心跳判活、受管集合、标签序真源全部在唯一接口 `ctx.sessionKeeper`（由 [@capyclaw/session-keeper](../capyclaw-session-keeper/README.md) 提供）。本插件不读 `ctx.sessions.list`、不订阅 `api-session/status`、不持久化、不持有 retain 引用。唯一例外：v0.5 新建时读 `ctx.workspaces.list` 快照做工作区导航定位。

## 行为（不变量由 keeper 保证，本插件只呈现与触发）
1. **关闭标签 ⇒ 停止/解除保活**：空闲标签直接 `keeper.unmanage`（历史保留）；运行中标签弹主题化确认，`sessions.using(...).session.cancel()` 成功后才 `unmanage`，失败保留标签并以主题化 toast 提示（4s 自动消失，不用原生 alert）。
2. **运行中 ⇒ 必有标签**：keeper 心跳自动纳入 running 会话，本插件照单渲染。
3. **被打开/查看 ⇒ 有标签**：keeper 自动纳入 mainView 会话；点击标签 additionally `keeper.manage` 显式保活。
4. **「+」紧跟最后一个标签（v0.5 独立新建）**：作为滚动行最后一个子节点，位置随标签数变化（Chrome/Edge 同款，不钉条尾）；溢出时 `position:sticky;right:0` 钉住滚动口右缘保持可见。`sessions.create({workspaceId})` 不传 `sessionId` ⇒ 宿主必新建，绕开 `startSession`「复用首个可复用空白」——旧版已有空白标签时再点「+」只回到同一空白、建不出第二个新标签的根因。工作区定位只读 `workspaces.list` 快照：activeId 所在工作区 → 含最近更新受管会话的工作区 → 首个工作区；无工作区或 create 失败回退 `uiWorkspace.startSession()`。成功后 `keeper.manage`+`open`（paint-first）：新标签立即出现、独立保活，与既有标签互不影响；连点「+」即得多个独立空白标签（Chrome 同款）。

其它：点击切换（`openSession`）；关当前标签跳相邻、关最后一个自动新建；键盘 Enter/Space 切换、Delete 关闭、←/→ 移动焦点；运行中 spinner；**判活态可视化**：待用户应答（`awaiting`）标签以红色 ? 替代 spinner；`stalled` 标签 spinner 转警告色且转速为蓝圈三分之一（2.4s/圈 vs .8s/圈）、`missing` 标签淡化；溢出时等比收缩到 `min-width:56px` 后横向滚动；**浏览器式填满+上限**：标签 `flex:1 1 140px`、单标签上限 `max-width:240px`（Chrome/Edge 同款），均分剩余宽度向条尾铺开、触顶后留白（挂载槽占用态拉伸到标题栏右预留区）；active 滚入视野；浅色/深色全用 `--dsw-alias-*` token；停用对称还原 DOM/样式。

## 切换反馈（v0.3：零附加图层）
宿主 `openSession` 同步换选择，历史拉取+渲染由宿主自己完成。本插件**只补标签层的即时反馈，主区一个像素都不加**：
1. **乐观高亮 + paint-first（v0.4，Chrome 式点击手感）**：高亮在点击任务里进 DOM、由浏览器先画出来；宿主 `openSession`+`manage` 是同步换选择+重建视图的重活，推迟到两帧之后（双 rAF，无 rAF 环境降级 setTimeout）——此前高亮与宿主重活同在点击任务里，高亮要等重活干完才画得出来，就是"点一下卡一下"的根源。连点取消上一次未执行的交换（latest-wins，只最后目标进宿主）；点当前标签＝零操作，不重复触发宿主交换。
2. **主区零图层**：不盖遮罩、不做快照、不挂 MutationObserver/ResizeObserver/resize 监听、不序列化主区 innerHTML。等待期就是宿主默认背景与宿主自己的加载态，内容出现即宿主原生速度；插件侧零开销，不可能拖慢宿主渲染，也不挡主区任何点击。
3. **历史与教训**：v0.2 曾加主区遮罩（骨架扫光/上一屏快照）求"秒显"，实测反而更慢——整树 childList 观察让宿主每批渲染 mutation 触发全页扫描+强制布局（thrash），点击路径同步序列化整屏 innerHTML 阻塞主线程；v0.2.1 修观察器与快照护栏后仍多一层等待感。按用户要求（"不需要图层挡着，什么都不需要有"）v0.3 整套移除，只留乐观高亮。

## 放置（v4：caption-map 预留栏位挂载锚）
标签条**不再自占全宽 fixed 顶栏**，而是注册进 [@capyclaw/caption-map](../capyclaw-caption-map/README.md) 在标题栏「其他」按钮右侧分配的**预留栏位**：经挂载锚服务 `ctx.captionExtra` 的 `acquire()` 声明占用、`getMount()` 取 mount 节点、`subscribe()` 跟随其出现/消失/重建，再用 `react-dom/client` 的 `createRoot` 把视图挂进该节点。条本身 `position:static`、28px 高紧凑排布（无 fixed/无 drag/透明无边框），位置与让位全由 caption-map 编排器负责；确认模态与失败 toast 仍 `position:fixed` 浮于全局。**不读对方 DOM/样式估位置**（空间由锚显式分配），锚缺席（keeper/caption-map 停用、drawer、纯 web）则不渲染、不崩页；锚重建则 unmount 旧根、重挂新节点。停用对称：unmount + `release()` + 退订。

## 架构（单一职责·唯一接口消费）
- **本地 presentation 状态**：仅 `{pendingClose, notice, switchTo}` 三类纯界面状态 + 订阅。不含任何会话事实。
- **意图桥**：open⇒`local.setSwitchTo`（乐观高亮）先于 `uiWorkspace.openSession`+`keeper.manage`；create⇒`sessions.create({workspaceId})` 必新建（`workspaces.list` 仅导航定位；失败回退 `uiWorkspace.startSession`）；close⇒`keeper.unmanage`（运行中先确认+cancel）。停止失败提示走本地 notice。
- **TopBarView**（纯视图）：读 `keeper.getState()`（`phase/ids/activeId/sessions`）渲染，订阅 keeper 与本地状态刷新。
- **挂载**：`ctx.captionExtra.acquire()`（持 **default 租约**，多租约锚下与他消费者共存互不覆盖）+ `subscribe(sync)` + `sync()`；`sync` 比较 `getMount()` 与当前根容器，变化则 unmount 旧根 / `createRoot` 新根。放置与切换均不依赖 window-kit / 宿主 slots（v0.3 起连可选几何探针依赖也移除，`dsh.client.external` 已删）。
- 模块 `inject: ['uiWorkspace','sessions','sessionKeeper','captionExtra','contextMenus','workspaces']`——loader 会等待 keeper、挂载锚、workspaces 等服务就绪后才装配，无需手动轮询。

## 安装 / 回滚
- 前置：`@capyclaw/session-keeper` 与 `@capyclaw/caption-map` 必须 enabled（本插件经 `inject` 等待二者服务；任一停用则标签条缺席，不报错不崩页）。
- 安装：`plugin_manager install_bundle target=link:<本目录绝对路径>`。
- 回滚：`plugin_manager set_plugin target=@capyclaw/session-tabs enabled=false`（live 生效，GUI 刷新后标签条消失，caption-map 预留栏位回到虚线占位态）。
- 标签序持久化在 **keeper** 侧：`localStorage['capyclaw.sessionKeeper.v1']`；本插件零持久化。

## 验证边界
隔离浏览器无法通过宿主鉴权（root 401），故无运行截图；已做 JS 语法/manifest 校验 + 代码级 UI/UX 评审。视觉确认请在已鉴权 GUI 刷新（Ctrl+R）。

逻辑回归：`node test/regression.cjs`（55 条断言全过）。vm 沙箱加载 client.js，mock 唯一接口 `sessionKeeper`（可注入状态/订阅）、挂载锚 `captionExtra`（acquire/release/getMount/subscribe + 测试注入 mount 节点）、`react-dom/client` createRoot（记录 render/unmount 与容器）、`uiWorkspace`、`sessions.using/cancel`，最小 React stub 真实调用视图函数（含卸载 cleanup 模拟）。**单一职责强断言**：`ctx.sessions.list` / `ctx.sessions.retain` / `ctx.remote` / `ctx.slots` 均设为 getter 陷阱——薄 UI 一旦触碰即抛错失败；另断言零 `localStorage` 写入。**放置强断言**：acquire 占用、锚缺席不渲染、挂到锚给的 mount、不再 fixed 全宽、锚消失 unmount、锚重建重挂、卸载 release+订阅清零。**零图层强断言**（第二沙箱：mini DOM + MutationObserver/ResizeObserver 桩 + rAF 桩）：点击任务零同步宿主调用（paint-first）、两帧后才 openSession、body 零附加子节点（样式只进 head）、乐观高亮 cst-switching（切换中不画 spinner）、宿主跟上即清、宿主 settling 期仍零图层、全程零 MutationObserver/零 resize 监听、连点合并到最后目标（未执行交换被取消）、点当前标签零操作、点击路径零 innerHTML 序列化（getter 陷阱计数=0）、dispose 取消在途交换+零残留+订阅解除+锚归还。覆盖：pending/ready 渲染、active/spinner/missing/stalled 态、点击 manage、空闲直关、运行中确认+cancel 成功/失败、toast 与自动消失、active 跳邻居、「+」独立新建（不传 sessionId/连点各新建/最近工作区回退/无工作区/失败回退）、卸载对称。

链路稳定性/可拓展回归在 [@capyclaw/caption-map 的 workspaces-dropdown 套件](../capyclaw-caption-map/test/workspaces-dropdown.test.mjs)：真源同沙箱装配 caption-map 锚 + session-keeper + 本插件整条链，断言标签挂进真实 mount、随 keeper 心跳扩容并持久化、门控循环 8 次根收支平衡/单 mount/样式不泄漏/卸载后无僵尸根、命名租约共存与交接、全卸载释放 retain 后重载仍工作。当前 24 用例 17 过：7 败全在 caption-map 自身单测（并行工作既有问题，其 load() 只 eval caption-map 源码、不含本插件），session-tabs 整链 4 用例全绿。

重构记录（2026-11-20）：① 按单一职责要求从"UI+桥接+状态"混合体拆出——会话管理整体迁入 @capyclaw/session-keeper，本插件降为薄 UI，仅经 `ctx.sessionKeeper` 消费。② 放置从自占全宽 `shell.overlay` 顶栏改为注册进 caption-map 预留栏位挂载锚（`ctx.captionExtra` + createRoot），去掉 window-kit 依赖。此前修复（readSnap 补 getSnapshot、alert→主题化 toast）的管理侧逻辑已随迁入 keeper 或保留于意图桥。③ v0.2 切换秒响应：乐观高亮 + 主区扫光骨架/上一屏快照遮罩 + latest-wins + 就绪稳定确认（见「切换遮罩」节）；window-kit 以可选 external 回归（仅几何探针，缺席降级）。④ v0.2.1 性能修正：就绪观察器从整树 childList+attributes 改为 content 节点属性-only（消除宿主渲染期每批 mutation 的扫描+强制布局 thrash）；快照上限 1.2MB→220KB、节点数 >3000 不抓（消除点击路径上的整屏序列化/大快照解析阻塞）；稳定确认 150→100ms、淡出 200→140ms。⑤ v0.2.2 按用户要求移除骨架屏与扫光：无缓存等待改为纯默认背景一层，就绪淡出保留；淡出 transition .18s→.14s 与 140ms 移除定时器对齐（此前淡出未完成就被移除，视觉上是跳变）。⑥ v0.3 按用户要求（"不是一个图层挡着，而是什么都不需要有"）整套移除切换遮罩/快照缓存/就绪观察器与 window-kit 可选依赖：主区完全交宿主默认背景与加载态，插件只留乐观高亮（spinner 仅 running）；点击路径零 DOM 序列化、零观察器、零附加图层。⑦ v0.4 paint-first：用户仍反馈点击卡顿，根因是高亮与宿主同步换选择+视图重建同在点击任务、高亮等重活干完才绘制；改为高亮先画、宿主交换推迟两帧（双 rAF），连点 latest-wins 合并、点当前标签零操作、卸载取消在途交换。⑧ v0.5 独立新建：用户反馈"添加一个新会话后就没法再创建另一个新会话"，根因是宿主 startSession 复用工作区首个可复用空白；create 改为 sessions.create({workspaceId}) 不传 sessionId 必新建，workspaces.list 快照仅做导航定位（active→最近→首个），失败回退 startSession；新标签经 keeper.manage 立即受管保活，彼此独立。⑨ v0.6 移除切换伴随 spinner：用户反馈点击标签瞬间转圈闪一下，而 Chrome/Edge 无此中间态动画；乐观高亮本身已是足够点击反馈，真实加载态交宿主主区。spinner 仅保留 running 语义（Chrome 网页加载圈同款）；回归断言同步改「切换中不画 spinner」。
