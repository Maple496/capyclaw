# 表面层并进界面浮标：一个包、一份实现

日期：2026-11-15
涉及包：`@capyclaw/portal-hud`（0.1.14 → 0.2.0），`@capyclaw/surface-suite`（0.1.0，已删除）

## 为什么

用户的原话一路是这个问题：

> 「这个@capyclaw/surface-suite 是不是可以搬到@capyclaw/portal-hud 里面，让他们作为一个高内聚的模块存在，
> 而不是分开，因为他们好像很多功能是重合的」
>
> 「确保 这两个模块不要互相重复实现 相同的事情 或者 本来应该由一个模块实现 但是分到了两边 分别实现的情况」
>
> 「作为一个独立的插件 就应该有清晰的边界 确保单一真源 和 单一职责」

中间用户还提过一个反向方案 ——「把所有关于 ⋮⋮ 都拎出来 单独存在」（把胶囊那枚 `⠿` 把手拆成第三个包）。
没走那条路，理由记在下面「没走的三条路」里。

## 合并前是什么样

两份客户端插件，各自 `inject: ['webServer']` + `immediately: true` + 一个 `shell.overlay` 条目：

| | `@capyclaw/portal-hud` | `@capyclaw/surface-suite` |
|---|---|---|
| 版本 / 可见性 | 0.1.14，公开、已发布（index.json 里是 0.1.12） | 0.1.0，`private: true`，从未发布 |
| 宿主半 | `GET /__portal_hud__/state`、`/diag`，只读 | `/capyclaw/surface/api/{list,get,state,touch,cache,journal}` + `$DSH_HOME/surfaces/` 落盘 |
| 客户端 | 浮标 `Hud` + 窗口层 `PortalWindows`（127 KB） | 会话浮窗 `NativeLayer` + 互换 `swapCarriers()`（48 KB） |
| 测试 | 65 项（client 52 / routes 7 / surfaces 6），在 `test:all` 里 | 40 项，**不在** `test:all` 里 |
| 契约 | 只读、不写文件 | 写 `$DSH_HOME/surfaces/`，曾在启动期把整个桌面端带崩一次 |

### 真正重复的地方（同一件事写了两遍）

宿主半，同一批小工具两边各有一份，签名还不一样：

| 东西 | portal-hud | surface-suite |
|---|---|---|
| `readLedger(file)` | `index.js:54` | `lib/adapters.mjs:36` |
| `sameOriginPath(...)` | `index.js:85`，只收 `value` | `lib/adapters.mjs:14`，收 `url, origin` |
| `workbenchPath(...)` | `index.js:104`，收台账条目 | `lib/adapters.mjs:31`，收 id |
| `send` / `readBody` | `index.js:211` / `:240` | 又写了一份 |

两份目录，各自回答「这个工作区现在有哪些表面」：浮标问 `/__portal_hud__/state`（台账 + 网关），
表面层问 `/capyclaw/surface/api/list`（台账 + 会话查询）。两个客户端条目、两个前缀、两份缓存、
两套探活语义（一边真探 HTTP，一边只信台账）。

更糟的是**没人用的那半边**：surface-suite 的客户端全程只发一个请求 ——
`client/client.js:68` 的 `fetch(API + '/list?refresh=1')`。`/api/state`、`/api/cache`、`/api/journal`、
`/api/touch` 四个写入口和 `ctx.provide('surface', api)`（`index.js:225`）**没有任何消费方**，
于是 `lib/store.mjs`（7.2 KB）与 `lib/native-store.mjs`（6.7 KB）那套落盘机器纯属空转。

### 本该由一个模块实现、却分在两边的地方

`WINDOW_KIT` / `WindowFrame` 早先其实已经收进 portal-hud 了（那次去重的第 8 项），代价是 surface-suite
变成一个**伴生包**：它整段用 `Object.defineProperty` 从 `window.__CAPYCLAW_WINDOW_KIT__` 取值，
读不到就整体不出手；`apply` 里还要每 50 ms 重试 `ctx.slots.inject` 最多 2 秒，因为两个条目谁先 apply 不确定。
换句话说，「谁定义窗口」只有一个答案了，但**谁负责把东西摆进窗口**依旧分在两边，中间靠三枚全局接力：

```
portal-hud（发布 kit） → __CAPYCLAW_WINDOW_KIT__ / __CAPYCLAW_WINDOW_FRAME__
surface-suite（用它钉会话） → __CAPYCLAW_NATIVE_CHAT__ / __CAPYCLAW_SURFACE_UI__
portal-hud（再读回来，做互换/开窗） → __CAPYCLAW_PORTAL_HUD__
```

一个 `swap()` 要穿过两枚全局、来回两次信任（`swapCarriers` 报 yes 之后 `toggleSurfaceMain` 还得回读账本
才敢信），这就是「本来该由一个模块实现」的典型形态。

## 做了什么

`@capyclaw/surface-suite` 整个并进 `@capyclaw/portal-hud` 0.2.0，然后删掉那个包。

- **客户端仍是一个文件**：仓库里没有任何客户端插件 import 兄弟文件（装载协议是
  `window.__ModuleLoader__.load({ id, factory })`），所以合并后的 `client/client.js` 是一份自包含文件，
  内部三段：外壳（`WINDOW_KIT` / `WindowFrame` / `StowedPill` / `mountOverlay`）→ 窗口层
  （账本、`EmbeddedPanel`、`PortalWindows`）→ 会话浮窗（`NATIVE` 状态机、`swapCarriers()`、`NativePortal`）
  → 浮标（`Hud`）。末尾 `apply` 一次注册三条（`order: 90 / 91 / 93`）。
- **跨包约定全删**：`windowKit()` 返回本地 `WINDOW_KIT`；`frameComponent()` 换成 `WindowFrame`；
  `swapCarriers()` 直接调 `currentSurfaceWindow()` / `placePanel()`；`__CAPYCLAW_SURFACE_UI__.catalog()`
  直接给浮标轮询到的 `knownSurfaces`；`nativeNotify()` 那声 `capyclaw:native-chat` 自定义事件删掉
  （全仓没有监听者）；`apply` 里的 50 ms × 2 s 重试、`context.__armOverlay` / `__mounted` 一并删掉。
- **对外那几枚全局照发**：`__CAPYCLAW_WINDOW_KIT__`、`__CAPYCLAW_WINDOW_FRAME__`、`__CAPYCLAW_PORTAL_HUD__`、
  `__CAPYCLAW_SURFACE_UI__`、`__CAPYCLAW_NATIVE_CHAT__`。外部插件与验收探针不用改。
- **宿主半只增不减的正确性**：仍然是「只读、不写文件」，只有 `GET /__portal_hud__/state` 与 `/diag`；
  `/capyclaw/surface/api/*` 六条路由、`surface` 服务、`lib/` 三件套全部删除。
- **测试合并**：原 surface-suite 的 `swap-contract`（3 项）搬到 `test/swap-contract.test.mjs`（4 项），
  会话浮窗的 9 项行为拆到新的 `test/native-chat.test.mjs`；`client.render.test.mjs` 里两条跨包用例
  改成同包内断言；宿主半那 10 项 store/route 用例随能力一起删除（能力没了，测试也不该留）。
  合计 **87 项**，全部在 `npm --prefix layers/l4-shell/capyclaw-portal-hud test` 里，也仍在根 `test:all` 里。

## 没走的三条路

1. **把 `⠿` 拆成第三个包。** 外壳已经是单点实现，再拆一个客户端条目 = 多一次 web boot 失败的机会
   （0.1.13 那次 `slot "shell.overlay" is not declared` 是整机启不来）；而且 kit 里混着 dsh 的布局知识
   （`[class*="_mainPanel"]`、`[data-conversation-content]`、`conversationShown()`），硬切「纯把手」
   等于把几何代码劈成两半。所以 `⠿` 留在同一份文件里。
2. **保留 surface store 与四个写路由**，留给将来的「document 表面」。没有消费方的真源就是下一颗
   「两套真源」的种子；要 document 表面时再加，届时只有一处可加。
3. **把合并做成 0.2.0 之前的兼容层**（surface-suite 留个 re-export 指向 portal-hud）。私有包、从未发布、
   `index.json` 里没有它，没有兼容负担；留壳只会让「两个包」这个错觉多活一阵。

## 代价

- portal-hud 的客户端从 127 KB 长到 ~140 KB（一个文件，仍是一次装载、一次 `apply`）。
- 公开包里多了两件以前在私有包里的事：钉 dsh 自己的会话面板（`position: fixed` + `MutationObserver`
  自愈），以及互换时挪另一扇窗的矩形。两者都不写文件；「只读」的宿主承诺不变。
- 曾经担心的「两个条目有一个挂了就整机起不来」现在只剩一个条目 —— 风险面变小，但**这一个**挂了
  就没有降级路径了。所以 `scripts/e2e/client-boot-probe.mjs` 的第一组断言就是「没有 web boot 失败页」。

## 顺手修掉的陈账

- `scripts/e2e/client-boot-probe.mjs` 还在调早已删除的 `__CAPYCLAW_SURFACE_UI__.promote/demote`
  与 `/capyclaw/surface/api/list`。现在改成：五枚全局存在、`/__portal_hud__/state` 200、
  `/capyclaw/surface/api/list` **期望 404**、会话浮窗真能钉住 dsh 的会话面板并放开。
- `scripts/e2e/native-chat-probe.mjs` 头部注释里的归属说法更新。
- 活 profile `~/.dsh/profiles/desktop/package.json` 去掉 `@capyclaw/surface-suite` 的依赖条目与
  bundle 条目（备份 `package.json.bak-before-surface-merge`），`node_modules` 里那条 junction 也删了 ——
  否则下次启动会报 `@capyclaw/surface-suite: failed`。

## 验收

```bash
npm --prefix layers/l4-shell/capyclaw-portal-hud test   # 88 项
npm run check                                      # 导出/补丁/端口/重复实现/地址/输出 一排闸门
node scripts/e2e/client-boot-probe.mjs "<url>?token=<token>"
```

## 后补：互换的落点也收成一份（2026-11-15，同一轮）

合并之后用户又报了一条不对称：「在聊天窗口作为主窗口的时候 ⋮⋮ 的移动 可以影响 ppt-suite 作为主屏的
⋮⋮ 的位置，但是 ppt-suite 作为主窗口的时候的 ⋮⋮ 的位置 无法影响 聊天窗口 作为主窗口的位置」，
并要求「不管是谁移动都应该是移动真源」「确保单一真源」。

病根是这一对窗的落点有两份记忆：

- 换过去（工作台在浮窗）读的是账本里那扇窗**此刻**的矩形 —— 通的；
- 换回来读的却是 `SWAP_SUB.rect`，那是互换开始时抄下的一份快照。会话在互换态被拖动只写
  `localStorage['capyclaw.surface.nativeRect.v1']`，账本一动不动 —— 于是这一趟拖拽谁都看不见。

改法：`SWAP_SUB` 只留 `id`，矩形一个字节都不记；新增 `rememberSwapSlot(rect)`，会话每次被拖动、
缩放、或重新开在别处（`setRect()` / `nativeOpen()`）都当场把矩形写进账本里那扇窗的记录；
`swapCarriers()` 两个方向都只读这一条（换回来时 `store.get().panels[SWAP_SUB.id]`）。
新测试「谁拖都是同一份真源：两个方向的 ⋮⋮ 都传到对面，来回不漂」两个方向各走一遍，
并断言账本键仍然只有 `['h','meta','w','x','y']` —— 没有长出第二份落点。

## 再查一遍：还有没有第二份实现（2026-11-15）

用户要求「请看看还有没有类似的多重实现的情况」。把合并后的客户端 128 个函数与宿主半逐个过了一遍：

**又抓到一处，已修**：`probePost()` 与 `diagPost()` 是同一件事（POST JSON 到 `/__portal_hud__/diag`）
写了两遍 —— 前者给临时诊断 `probeOverlay` 用，后者给浮标自诊用，连地址都是一份用 `PREFIX`、
一份硬编码。删掉 `probePost`，`probeOverlay` 改走 `diagPost`（函数声明提升，前后位置无碍），
`diagPost` 的地址也从 `PREFIX + '/diag'` 推导。现在客户端运行时只有 `PREFIX` 一个地址来源。

**查过、确认不是重复的**（都是「一份算法 + 薄转发」或「两个状态各一条规则」）：

- `fitRect` / `moveRect` / `resizeRect` / `clampToViewport` 全是 `WINDOW_KIT` 的转发，算式只有一份；
- `onScreenRect` 包 `paintedRect`（主区那扇不夹视口），不是第二份夹取；
- 本地 `conversationShown()` 转发 `WINDOW_KIT.conversationShown`，判据一份；
- 输入框座位两条 CSS（`SEAT_CSS` 给嵌进主区的工作台抬层号、`chatWindowCss` 给钉成浮窗的会话
  改固定定位）作用于不同状态、属性不冲突；几何只有 `applyComposerGeometry()` 一个写手、
  比例只有 `composerHomeOf()` 一个来源；
- 两份 localStorage（`capyclaw.portalHud.v5` 账本 / `capyclaw.surface.nativeRect.v1` 会话自己的
  位置记忆）记的是两扇不同的窗，不是同一事实的两份；互换落点的真源只有账本（见上一节）；
- 宿主半 `readLedger` / `workbenchPath` / `sameOriginPath` / `send` / `readBody` 在合并后只剩一份，
  `check:duplicates` 通过（580 个源文件、4 类职责各一份、登记豁免 1 处）。

**留档不动的**：`finiteRect`（校验）与 `rectOf`（照抄）语义不同；`mainAreaOf`（取整 + 门槛）与
`mainRectOf`（原始 DOMRect）形状与用途不同；`OVERLAY_PROBE` 那段临时诊断（注释写明「定位完就删」）
还在每次嵌入时扫最多 8000 个节点 —— 深色横条问题确认解决后可以整段删掉，这次只收敛了它的 POST 助手。

## 后续（未做，留档）

- `index.json` 里 `@capyclaw/portal-hud` 仍是 0.1.12；0.2.0 需要重新打包发布才会生效。
- 表面目录「吃进 dsh 自己的表面注册表」（去重清单旧第 2 条）仍然没做：现在两边都不再各认一遍，
  但目录本体还是 `portal-ledger.json` 推导出来的，不是查询出来的。

## 后补：0.2.0 已打包进源索引（2026-11-15 晚）

「后续」第 1 条的本地部分已完成：`node tooling/tools/capyclaw-plugin-release/bin/cli.mjs release @capyclaw/portal-hud`
单包过闸（验证器 + 发布闸 + 依赖闭包实体化）打出 `artifacts/publish/capyclaw-portal-hud-0.2.0.zip`
（434,233 字节，sha256 `30156213445ab6eb80903b62012e1c87be6d9617e7b69e2c0029c3c468382bdb`，
`bundledDependencies: ["@capyclaw/plugin-kit"]`；zip 内 `client/client.js` 与源码逐字节一致，206,284 字节）。
根 `index.json` 重建（140 条）后 0.2.0 为 latest、0.1.12 降为 latest:false；
`meta/capyclaw-registry.json` 经 gen-registry 同步到 0.2.0（顺带收口其它包的既有漂移）。
活 desktop profile 本来就是 `link:` 到源码树，不受影响。npm 发布仍未做——按 docs/PUBLISHING.md
走 dsh 内 `@capyclaw/publisher`（publisher_preview → publisher_execute confirm:true）。
