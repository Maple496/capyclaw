# 呈现层接口草案（renderer / layout / skin，v0.1）

> 状态：**草案，未实现、未接闸**（2026-12-09）。用途是把计划里第 4 条「渲染层做成独立 app」
> 的讨论收敛成可评审的形状；评审通过后再落声明、闸门与迁移。
> 先读 [ARCHITECTURE.md §八 双轨契约面](../ARCHITECTURE.md) 与 [APP-STANDARD.md](../../capyclaw-app-suites/docs/APP-STANDARD.md)：
> 本草案不新造概念，只把已有的「UI 线」写清楚，并把宿主 GUI 侧的呈现扩展也纳入同一套说法。

## 一、现状：呈现层有两个目的地，契约只覆盖了其中一个

| 目的地 | 谁在写 | 现在的契约 | 缺口 |
|---|---|---|---|
| **app 内页面**（嵌在挂载前缀下的工作台页面） | app 自己，`<id>-editor` 静态资产包（ppt 已拆；canvas 仍打在工作台包里） | 双轨契约的 UI 线：`role:'ui'`、`requires{<ns>.runtime}`、`provides{<ns>.editor}`、契约 major 一致、缺资产降级 headless | 只在 ppt 一侧实现（`../capyclaw-app-suites/layers/l3-suites/ppt/src/server/editor-assets.mjs`）；canvas/browser 没有同形的声明，`gate:ui` 也是按项目各写一段 |
| **宿主 GUI 外壳**（主区舞台、皮肤、字幕、标签条） | L4 的客户端插件：`portal-hud` / `skin-clean` / `caption-map` / `session-tabs` … | 只有 cordis 的 `inject: ['slots', …]` 和各自的 `ctx.slots.register(...)`；`portal-hud-host` 与浏览器半之间「只有 HTTP，没有事件契约」 | 没有 layout/skin 接口：每个插件自己决定挂哪个 slot、改哪些 DOM、带哪些 CSS；换皮肤 = 改插件；多个插件改同一处只能靠约定 |

结论：**渲染层不是「没有接口」，而是接口只存在于文档线（document apps）一侧，且各写一遍；宿主 GUI 侧完全没有。**
「把渲染层做成独立 app」的实际含义应当是：把上面两行补成**同一个可声明、可校验、可降级**的接口，
让 portal-hud 这类桥只负责把声明翻译成 `slots`/HTTP，不再由每个插件直接改本体。

## 二、提议的接口（三个名字，一份声明）

### 2.1 `renderer@1`：一个 app 的呈现成员

沿用双轨的包角色，但把「编辑器的存在」从 ppt 的实现细节提升为 app 声明：

```jsonc
// capyclaw.app.json（新增可选字段，schema 收紧 enum）
"renderer": {
  "mode": "member",              // member | embedded | none
  "pkgName": "@capyclaw/ppt-editor",
  "contract": "^2",              // 与 workbench 的契约 major 对齐；embedded 时写 null
  "degrade": "headless"          // 资产缺失时宿主的行为：headless（缺省）| fail
}
```

规则（拟加入 R 系列）：

- `mode: "member"`：呈现必须是独立包，`role:'ui'`，只依赖 `<ns>.runtime` 的契约快照，不写工作台包版本。
- `mode: "embedded"`：呈现打在工作台包里，**只允许存量**；新 app 用这个值直接红（与 raw 逃生舱同形：
  存量登记，新增禁止）。
- `mode: "none"`：无人工界面（headless 服务类）；`degrade` 必须为 `headless` 或缺省。
- 声明必须与 `dsh-suite.json` 的成员一致：`member` 的包必须出现在套件成员表里，`embedded` 不得同时出现
  `<id>-editor` 成员。

### 2.2 `layout@1`：宿主 GUI 的骨架槽

宿主（portal-hud-host + 客户端桥）负责提供**固定的槽位名**，layout 只声明自己填哪些：

```jsonc
"layout": { "slots": ["shell.main", "shell.header"], "entry": "client/layout.js" }
```

- 槽位名是受控词表（`shell.main` / `shell.header` / `shell.overlay` / `shell.sidebar` / `main.stage`），
  由内核登记，不在客户端各写一份。
- 槽位契约：`mount(el, ctx)` / `unmount()`；`ctx` 只给只读投影（theme tokens、locale、当前 surface/session），
  **不给任意宿主对象**——现在插件直接拿 `ctx` 改任意 DOM，正是「portal-bridge 改本体」的来源。
- 一个槽位允许多个 layout 时按声明顺序；不允许的槽位重复声明直接红。

### 2.3 `skin@1`：只给 token，不动结构

```jsonc
"skin": { "tokens": { "brand": "...", "radius": "..." }, "entry": "client/skin.css" }
```

- skin 只能提供 CSS 变量（`--capyclaw-*`）与有限的品牌字面量，**禁止改 DOM 结构**；由 layout 消费。
- 现状 `skin-clean` 直接注入样式与结构，迁移路径：先抽 token 清单，再把结构改动下沉到 layout。

## 三、迁移顺序（每步都能单独验收）

1. **冻结词表**：槽位名、token 名各一份常量（进 foundation 的 `abi/`，与 `platform-tools.mjs` 同形的单一真源）。
2. **PPT 做样板**：把 ppt 现有的 `editor-assets.mjs` 两道闸（资产齐全 + 契约 major）抽成共享断言，
   `capyclaw.app.json` 加 `renderer` 声明，`check:apps` 加一条规则覆盖它。
3. **canvas 拆成员**：把 canvas 的 editor 从工作台包拆成 `<id>-editor` 成员，声明从 `embedded` 改 `member`
   ——这一步是真正的「独立性」收益：编辑器可单独发版、headless 不受影响。
4. **宿主 GUI 侧收口**：`skin-clean` 先转 token；`portal-hud` 的槽位注册改读 `layout` 声明；
   `portal-hud-host` 只保留只读查询与 HTTP 适配。
5. **加闸**：`check:presentation`（读声明 + 成员表 + 槽位词表），与 `check:apps` 并列；新增 `embedded` 直接红。

## 四、明确不做

- 不做通用 UI DSL / 跨进程渲染；不把 layout 变成布局语言。
- 不在 app 内再造一份主题 token 或槽位清单（第二真源）。
- 不为了「统一」强制 browser 提供编辑器——`mode:'none'` 是一等公民。

## 五、需要评审拍板的点

1. `renderer.mode` 是否值得进 `capyclaw.app.json`，还是放在 `dsh-suite.json` 的成员角色里即可？
2. 宿主 GUI 侧是否承认 `layout/skin` 为插件 ABI（那 L4 的十个插件就要按新接口改造），
   还是只先做 app 内页面这一半（风险小、收益也小）。
3. 槽位词表由谁拥有：foundation `abi/`（跨套件）还是 DSH 宿主（`uiWorkspace` 等已有服务）？
4. `embedded` 的存量名单要不要像 raw 逃生舱一样进 allowlist（可审计的债），还是直接一次迁移到 `member`？

> 评审结论落定后，再按第三节顺序改代码；本文档不先行承诺实现。