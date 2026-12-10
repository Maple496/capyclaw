# App 标准（DSH CapyClaw）

> 一个 **App** = 一个可安装的 DSH 套件（suite）：`dsh plugin add <app>` 之后，
> 用户得到一块能力面（工具 + skill + 工作台界面），底座（宿主、工具注册表、
> 资产库、编辑器宿主、服务代理）由产品统一提供，不由 app 自带。

本文件是**强制标准**，不是建议。所有条目都由机器闸门检查：

```bash
npm run check:apps                                   # 全量
node tooling/build/check-app-standard.mjs rsp mail         # 只查指定 app
```

闸门实现与规则一一对应：`tooling/build/check-app-standard.mjs`（文件头就是规则清单）。

---

## 0. 一条命令跑到黑

```bash
npm run check        # 20 道闸，含 check:apps 与 check:assemble
npm run build        # 生成 app 产物（bridge 型）
npm run assemble     # 全部 app 的自包含拼装产物
```

只有三个入口，不存在第二套拼装或第二套校验：

| 入口 | 位置 | 说明 |
| --- | --- | --- |
| 注册表 | 每个 app 目录的 `capyclaw.app.json` | 声明即注册：`tooling/build/apps.mjs` 只扫描、校验、派生 `APPS` |
| 拼装 | `tooling/build/assemble-app.mjs` → `tooling/build/lib/app-assemble.mjs` | 唯一实现；`--list` 可看当前注册表 |
| 闸门 | `tooling/build/check-app-standard.mjs` | 唯一实现 |

**新增 app 不需要改任何共享文件**：在自己的目录放一份 `capyclaw.app.json` 即完成注册。
反过来，目录里已经有套件形状（`dsh-suite.json` 或 `build/build-plugin.mjs`）却没有声明时，
R1 完备性扫描会直接报错——「加了套件却忘了声明」不会静默漏出构建与发布。

---

## 1. 两种 app，一套标准

| kind | 清单来源 | 用在哪 | 例子 |
| --- | --- | --- | --- |
| `direct` | 手写在 `layers/l3-suites/<id>/dsh-suite.json` | 套件外壳即手写源码 | capyclaw / rsp / mail / unkernel / demo |
| `bridge` | 构建产物 `layers/l3-suites/<id>/artifacts/plugin/<suite>/dsh-suite.json`（由 `tooling/build/bridge-build.mjs` 生成） | 源码是业务实现，外壳零手写 | ppt / canvas / browser / wall |

**两种 kind 只差清单从哪里来**。清单格式、拼装规则、闸门、发布路径完全相同。
`resolveSuiteDir()`（`tooling/build/apps.mjs`）是唯一的解析规则，任何脚本不得自己拼
`artifacts/plugin/...` 路径。

两种 kind 的**产品声明**是同一份 `capyclaw.app.json`（§2），差别只有 bridge 多一个
`"suite": "<构建产物目录名>"`。所以「这个目录是不是一个 app」只有一条判据：
有没有那份声明——与它是手写清单还是构建清单无关。

---

## 2. 目录结构

```
layers/l3-suites/<id>/                 ← app 根目录（自有实现只能住这里）
├── capyclaw.app.json            ← 产品声明：有这个文件才算一个 app（声明即注册）
├── dsh-suite.json               ← direct：清单；bridge：构建产物，勿手改
├── package.json                 ← 套件包身份（name/version 的唯一真源）
├── cordis.patch.yml             ← 加载补丁（bridge 由构建生成）
├── lib/index.mjs                ← 套件入口
├── workbench/                   ← 表面（表面 = 唯一 runtime 成员）
├── skill-<name>/                ← skill 包（可选，可多个）
├── build/                       ← bridge 的构建声明（bridge 型才有）
└── artifacts/plugin/            ← 生成物（bridge 型）
```

> 反向也成立：`layers/l3-suites/` 下的顶层目录**必须**是 app，要么在 `meta/architecture.json` 的 `ignoredPaths` 里登记为本地占位、要么在 `sidecars` 里登记为特殊成员（`path` + `role` + `reason`，如只以 bundle 安装的 `rsp-agent-win`）。`npm run check:layers` 会把未登记目录判红——「没有 `capyclaw.app.json` 就没人管」不再是漏洞。

`capyclaw.app.json` 的字段是封闭集合（schema：`tooling/build/app-declaration.schema.json`）：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `kind` | 是 | `direct` / `bridge`，必须与磁盘形状一致 |
| `title` | 是 | 人读名称（注册表、`--list` 用它） |
| `surface` | 是 | 该 app 唯一 runtime 成员的包名；R3 会比对清单里的 runtime 成员 |
| `suite` | bridge 必填 | 构建产物目录名（`artifacts/plugin/<suite>`）；direct 写了会报错 |
| `requiredPublicPackages` | 否 | bridge 构建期必须组合的公共插件 |
| `hasTools` | 否 | `false` 表示不暴露工具面 |
| `order` | 否 | 人工排序（缺省 1000，数字小的在前） |

`id` 不写：它只有目录名一个来源（写了必须一致）。

**自有实现（workbench / skill）必须住在 app 目录内**。跨 app 复用走包依赖，
不靠相对路径钻出去（R8 会拦）。

---

## 3. 清单：四个字段说清一个 app

```jsonc
{
  "$schema": "../../../layers/l2-libraries/capyclaw-suite-kit/suite.schema.json",
  "title": "RSP 远程屏幕控制端套件",
  "description": "……",
  "base": ["@capyclaw/tool-host", "@capyclaw/service-host"],   // 用到的底座，只写名字
  "packages": {                                                // 只写 app 自有成员
    "@capyclaw/rsp-workbench": { "role": "runtime", "version": "0.1.0", "path": "./workbench", ... },
    "@capyclaw/rsp-skill-remote-screen": { "role": "skills", "version": "0.1.0", "path": "./skill/remote-screen", ... }
  },
  "rows": [ { "id": "rsp-workbench", "name": "@capyclaw/rsp-workbench" }, ... ]
}
```

### 3.1 身份只有一个来源（R2）

`name` / `version` **不写**。省略时 `@capyclaw/suite-kit` 从同目录 `package.json`
继承（name 去掉 `@scope/` 前缀，version 直接取）。写也可以，但必须与 package.json
一致，否则闸门报错。

> 为什么：2026-11-30 之前 `capyclaw-suite` 清单写 `0.1.1`、包写 `0.1.8`；
> `rsp` 清单写 `capyclaw-rsp-suite`、包叫 `@capyclaw/rsp-suite`。两处身份必然分叉。

### 3.2 底座按名字声明（R4：依赖倒置）

底座包**自己带着 `dsh-suite.json`**：它提供哪些能力、当前版本是多少，只有底座
自己知道。app 只在 `base` 里写它用到了谁：

```jsonc
"base": ["@capyclaw/tool-host", "@capyclaw/service-host"]
```

拼装/校验时由 `tooling/build/lib/manifest-base.mjs` 把名字展开成完整条目
（role / version / provides 全部来自底座清单）。app 里再写一份 `provides` 直接报错。

底座的唯一登记处是 `tooling/build/base.mjs` 的 `BASE_PACKAGES`——新增基建包必须先登记。

> 为什么：手抄会腐烂。2026-11-30 实测四个套件把 tool-host 的 `tools.registry`
> 写成 `1.1.0`，而组件真源是 `1.0.0`；`capyclaw` 写 service-host `^0.1.14`、
> 包是 `^0.1.12`。抄得越多，分叉越多。

纯库底座（`foundation` / `plugin-kit` / `document-workbench`）没有组件清单，
**不进 base**，只以普通 npm 依赖存在于套件 `package.json`（拼装时随自包含闭包进包）。

### 3.3 单一职责（R3）

每个 app **恰有一个自有 `runtime` 成员**——它就是**表面**（用户看得见的那块工作台），
且必须是 `rows[0]`。其余成员只能是：

| role | 用途 |
| --- | --- |
| `skills` | skill 包（提供 `provides.skills`） |
| `ui` | 静态界面资产包（如 editor，不占 row） |
| `support` | 同 app 内的辅助成员 |
| `provider` / `runtime` | 底座才用；app 自有成员除表面外不用 |

> 为什么：一个 app 有两个 runtime，加载顺序、启停、卸载就再也说不清了。

### 3.4 能力闭包（R5）

`requires.capabilities` 里的每一项，必须被**同一个 app 内**某个条目提供
（底座展开后的 `provides` 也算）。

```jsonc
"requires": { "capabilities": { "host.http": "^1.0.0", "tools.registry": "^1.0.0" } }
```

### 3.5 面唯一（R6）

工具前缀（`rsp_*`、`ppt_*`…）与 skill 名**跨 app 不得重复**。两个 app 抢同一个
名字，模型的工具表里就会出现两个说不清的入口。

### 3.6 版本一致（R7）

清单里 app 成员的 `version` 是**range**（`^0.1.0`），必须被该成员
`package.json` 的真实版本满足。改了实现的版本、忘了改清单，闸门会拦。

---

## 4. 拼装：产物必须自包含

```bash
npm run assemble               # 全部
npm run assemble:<app>         # 单个（根级脚本，如 npm run assemble:rsp；注册表里的 app 各有一条）
npm run check:assemble         # 校验产物是否落后于源码
```

拼装做四件事（`tooling/build/lib/app-assemble.mjs`，唯一实现）：

1. **清空产物内容但保留目录节点**——DSH 的 toggle 会回 `restart-required / package-moved`，
   删掉目录本身会让已装插件失联（2026-11-27 实测）。
2. **成员进包内 `node_modules/`**：app 自有成员按清单 `path` 拷贝；底座从
   `layers` 解析。清单里**每个**包（成员 + 底座）都必须真的落进产物，否则硬失败。
3. **清单路径统一改写**为 `./node_modules/<npm-name>`——发布后安装侧按包名解析，
   不再出现 `../../../layers/...` 这种只在本仓成立的路径。
4. **写 `assemble.json`**（版本、app、kind、源指纹、成员、底座、依赖）。

`sourceHash` 覆盖套件外壳 + 成员 + 成员依赖的底座闭包：改底座一处，所有 app
全部标为过期，这是设计预期。

### 4.1 单 app 命令

每个 app 都有自己的脚本，全部由同一个 CLI 生成，`--app <id>` 是唯一的选法：

```bash
npm run assemble:ppt            # 只拼装
npm run check:assemble:ppt      # 只校验（`--check` 也只查这一个 app，不连坐其余；根级 `assemble:<app>` / `check:assemble:<app>` 共 8 对，对应 capyclaw / rsp / mail / unkernel / ppt / canvas / browser / wall，声明式 app demo 用 `npm run assemble -- --app demo`）
npm run assemble                # 全部
npm run check:assemble          # 全部
```

direct / bridge 两种 kind 的脚本名完全一样——「单独拼一个 app」不需要记两套约定。

### 4.2 安装形态：只有一个包会被 DSH 当层加载

套件外壳（`@capyclaw/<id>-suite`）的 `package.json` 必须声明：

```json
"dsh": {
  "bundle": { "patch": "./cordis.patch.yml" },
  "suite": "./dsh-suite.json",
  "category": "service",
  "platform": "both"
}
```

- 只有**套件外壳**声明 `dsh.bundle.patch`；workbench / skill 成员包声明 `dsh.member: true`，
  **不得**声明 patch（否则会与套件重复声明同一行，卸载守卫焊死）。
- 缺 `dsh.bundle.patch` 时 DSH 不会把这个包装成 profile 层：装进 profile **不报错、不生效**，
  表现为主区卡片列表与 workbench 注册表里根本没有这个 app。拼装闸（`assemble` /
  `check:assemble`）现在直接拦下这种产物（与 `capyclaw-plugin-release` 同一条判据）。
- 装进 profile 并重启宿主后，`cordis.patch.yml` 的 insert 行才生效，workbench 注册
  surface，主区才看得到卡片。

### 4.3 组合锁与可复现构建

拼装产物根部带 `composition.lock.json`，在**产物字节**上计算（`tooling/build/lib/app-assemble.mjs`
第 6.1 步）——不记录源码布局路径，因为发出去的包只有包内成员：

```json
{ "suite": "ppt-suite", "suiteVersion": "0.1.0",
  "packages": { "@capyclaw/ppt-workbench": { "version": "…", "path": "node_modules/@capyclaw/ppt-workbench", "sha256": "…" } } }
```

- `sha256` = `sha256(行尾归一的 package.json + 行尾归一的 dsh-suite.json（若存在）)`；
  `suite` 取 `dsh-suite.json` 的 `name`（不是外壳包名，两者不同）。
- **安装侧**（`capyclaw-suite-kit` 的 `installSuites`）逐项复算并与锁比对：
  版本/API major/内容任一不符即记 `mismatched`。`strict` 时**拒绝启用**（写盘前抛错）；
  默认策略：从 `node_modules` 安装（发行版）默认 strict，源码 checkout 默认只告警——
  可显式覆盖（`dsh-suite install --strict` / `--no-strict`）。
- 写锁方与校验方必须算出同一个哈希：契约测试 `scripts/test/composition-lock.test.mjs`
  钉死加密算法、CRLF 归一、strict 拒装与 strict:false 告警。
- 闸：`npm run check:locks` 校验产物里的锁与产物一致（9 个套件 / 52 个包）；
  `npm run check:repro` 校验工具链钉死（node/npm 版本、lockfileVersion 3、workspace 登记）
  并跑两遍构建比对产物指纹，构建时间戳由 `SOURCE_DATE_EPOCH` 固定（缺省取当前时间）。
  只查工具链段用 `npm run check:repro:pins`。
- **CI 跨机对拍**：`.github/workflows/ci.yml` 的 `repro` 作业在三套 OS 上用 `npm ci`
  装依赖，各跑一遍 `check-repro --fingerprint-out`；`repro-compare` 作业把三份指纹交给
  `scripts/checks/repro-compare.mjs`：每份必须自身两遍一致，且三份之间逐字节相同，
  不一致时打印差异文件路径（契约测试 `scripts/test/repro-fingerprint.test.mjs`）。

---

## 5. 新增一个 app（脚手架）

```bash
node tooling/build/app-scaffold.mjs --id demo --title "演示套件" --tool-prefix demo_ --skill demo-guide
```

生成的是一个**能拼装、能起来、能对话**的最小可用 app（workbench@1 标准形状），
不是空壳：

```
layers/l3-suites/demo/
├── capyclaw.app.json       # 产品声明（kind/title/surface）
├── dsh-suite.json          # base + runtime 成员 + skill 成员；含 <id>.surfaceLifecycle 声明
├── package.json            # @capyclaw/demo-suite（suite:validate / suite:compose / test）
├── cordis.patch.yml        # 由组合器生成，逐字节等于日后 suite:compose 的产物
├── workbench/
│   ├── plugin.mjs          # 经 os.workbench 端口进底座：HTTP 面 + 工具面 + 静态 UI
│   ├── lib/host.mjs        # 工具实现（含一个可直接调用的示例工具）
│   ├── lib/workbench.mjs   # HTTP 面 / 静态资源
│   ├── lib/tools.mjs       # createRegistry(..., { domain, routing }) —— 卡随注册声明
│   ├── lib/routing.mjs     # ROUTING 路由卡（whenToUse / triggers / entryTools / notFor / skill）
│   ├── ui/index.html       # 先加载内核 visibility.js，再加载 app.js
│   ├── ui/app.js           # 已接 CapyclawVisibility.attach（四钩子）
│   └── test/workbench.test.mjs  # 生成即通过：工具可调 / 路由卡与实现对齐 / 可见性接线
└── skill/demo-guide/       # SKILL.md（标了 TODO 的文案由你补）
```

要点：**声明、路由卡、可见性接线、契约测试都已生成**，你只需要补业务动作
（替换示例工具、补 ROUTING 文案、写 SKILL.md）。底座一行不用改——注册表是扫描
`capyclaw.app.json` 得到的，路由表是 `createRegistry(caps, { domain, routing })`
自动声明的。

接着：

```bash
npm --prefix layers/l3-suites/demo run suite:validate   # 清单合法（套件目录级脚本，定义在该套件自己的 package.json；根级没有它）
npm --prefix layers/l3-suites/demo test                 # 生成的契约测试（应直接通过）
# 把 npm --prefix layers/l3-suites/demo/workbench test 加进根 package.json 的 test:all
npm run check:apps                      # 声明 / 身份 / 职责 / 能力闭包 / 版本
npm run check:test-manifest             # 新 app 的测试有没有进 CI（漏了这里会报错）
npm run assemble -- --app demo          # 只拼这一个（--app 优先于脚本里的 --all）
node tooling/build/assemble-app.mjs --list   # 确认它已在注册表里
node tooling/build/check-workbench-conformance.mjs demo   # 七面自检（§5.4；桥型先 build:<ns>）
```

表面生命周期是**必备项**，不是可选项：

- `dsh-suite.json` 里声明 `<app.id>.surfaceLifecycle: "1.0.0"` 与四个钩子
  （`onVisibility` / `suspendRender` / `resumeRender` / `rehydrate`）+ `headlessObservation`。
  命名空间一律等于 app id（注册表里的键），不要用工具前缀或别的别名——
  `npm run check:visibility` 按注册表逐个 app 核对，命名不一致会直接失败。
- direct 型 app 的 `ui/index.html` 必须接内核呈现面提供的 `visibility.js`
  （或自带同契约的 `ui/visibility.js`）；漏接会被闸拦下。内核把 `embed.js`、
  `visibility.js`、`api/surface` 三条路由一起挂在每个工作台的前缀下
  （`layers/l0-foundation/capyclaw-foundation/lib/workbench/surface.mjs`），
  app 自己不要再在 `/embed.js`、`/visibility.js`、`/api/surface` 上挂路由。
- 隐藏时只停渲染面，工具面与数据面保持在线；回前台按需重连/重绘（`rehydrate`）。

手写一个 app 也可以：把 `capyclaw.app.json` 按上表补上、`dsh-suite.json` 补齐同样的
约定即可（`kind` 与磁盘形状不符会报错）。bridge 型 app 不走脚手架：实现放在 `src/`，
清单由 `npm run build:<桥>` 生成（根级只有 `build:ppt` / `build:canvas` / `build:browser` / `build:wall` 四条，各桥转调自己的 `build:plugin`），拼装产物另走 `npm run assemble:<app>`——但 surfaceLifecycle 声明与可见性接线的要求完全一样。

### 5.1 接入步骤：按 app 类型选一条路径

三条路径都走同一个内核接口 `workbench@1`（`docs/spec/plugin-abi.md` §4）：入口
`plugin.mjs` 用 `workbench({ id, mountPath, domain, title, suite, controlMode, setup })`
声明，适配器把 `{ host, os, log, config }` 交给 `setup`，`setup` 返回 §5.2 的句柄。
差别只在**谁来生成 `setup` 所在的宿主文件**。

**路径 A · 脚手架直连型（demo / mail / rsp / unkernel，`kind: direct`）**

`setup` 住 app 自己的 `workbench/lib/host.mjs`，共用胶水交给
`@capyclaw/suite-kit/host` 的 `setupSuiteWorkbenchHost`：

```js
// workbench/plugin.mjs（入口，只声明不装配）
import { createPlugin, workbench } from '@capyclaw/foundation/abi'
export const { name, inject, apply } = createPlugin({
  name: 'demo-workbench-host',
  requires: ['os.workbench@^1'],
  implements: [workbench({ id: 'demo-workbench', mountPath: '/capyclaw/demo', domain: 'demo',
    title: '演示工作台', suite: 'demo', controlMode: 'interface', setup })],
}, import.meta.url)

// workbench/lib/host.mjs（setup）
export async function setup({ host, os, log, config = {} }) {
  const handle = setupSuiteWorkbenchHost({ host, os, log }, config, {
    ns: 'demo-workbench', suite: 'demo', mountPath: '/capyclaw/demo', title: '演示工作台',
    bindSessionMode: true,                       // 可选：会话写闸（plugin-kit 标准实现）
    createWorkbench: ({ toolHost, serviceHost, config: merged, mountPath }) =>
      createDemoWorkbench({ toolHost, serviceHost, config: { ...merged, mountPath } }),
  })
  if (handle.bail || !handle.workbench) throw new Error('…前置条件不满足（见 suite-kit 台账）')
  return { registry: handle.workbench.registry, url, editorUrl, mountPath: handle.mountPath,
    domain: 'demo', suite: 'demo', title: '演示工作台', controlMode: 'interface',
    dispose: () => handle.release() }
}
```

- `handle.bail === true` 表示 suite-kit 已写台账并放弃挂载（`missing-services` /
  `prefix-taken`），`setup` 必须抛错，不要返回半成品句柄。
- 路由卡经 `toolHost.createRegistry(caps, { domain, routing })` 随注册表自动声明；
  MCP 端点用 `@capyclaw/suite-kit/mcp` 的 `createWorkbenchMcp` + `attachMcpRoute(app, handler, { guard })`。
  工具描述符形状与契约文件不同的 app（mail / rsp / unkernel）在句柄里返回
  `publishDescriptors`（§5.2）。

**路径 B · 文档类桥（ppt / canvas，`kind: bridge`，`host.layout: 'document'`）**

`setup` 所在的 `server/embedded-host.mjs` 由 `tooling/build/bridge-build.mjs` 的
`build-plugin.mjs` 模板生成——模板装配文档内核（journal / checkpoint / 编辑器包），
app 不手写宿主。`build/build-plugin.mjs` 里真实的配置形状：

```js
workbenchAbi: 'workbench',
host: {
  pkgName: '@capyclaw/ppt-workbench', ns: 'ppt',
  layout: 'document',                         // 缺省值，可省
  journalFile: 'ppt-journal.jsonl',           // document 形态必填
  envHome: 'PPT_BRIDGE_HOME', homeDefault: '.dsh-ppt-bridge',
  checkpointProject: '…', editorPackage: '…', // 可选
  toolSemantics: TOOL_SEMANTICS,              // 可选：见 §5.3
},
```

**路径 C · 服务类桥（browser / wall，`kind: bridge`，`host.layout: 'service'`）**

service 形态只起 relay 并把工具面交回适配器，不装配文档内核。browser：

```js
workbenchAbi: { mode: 'workbench', controlMode: 'browser' },   // controlMode 必须显式写
host: { pkgName: '@capyclaw/browser-workbench', ns: 'browser', layout: 'service',
  envHome: 'BROWSER_BRIDGE_HOME', homeDefault: '.dsh-browser-bridge',
  titleDefault: '浏览器工作台' },
```

wall 是零工具服务（`capyclaw.app.json` 与 `host` 都写 `hasTools: false`，模板返回
空注册表 `{ TOOLS: [], TOOL_IMPL: {} }`，不碰 toolHost / assets / 引擎配置 / exec）：

```js
host: { pkgName: '@capyclaw/wall-workbench', ns: 'wall', layout: 'service',
  envHome: 'WALL_BRIDGE_HOME', homeDefault: '.dsh-wall-bridge',
  hasTools: false, titleDefault: '展示墙', logNoun: '墙', pageLogLabel: '展示墙' },
```

- `layout` 只认 `'document' | 'service'`，其它值构建期报错。
- `workbenchAbi` **必填**，模板只有 `workbench@1` 一种形态：合法写法是 `'workbench'` 或
  `{ mode: 'workbench', controlMode?, title? }`，缺失或其它值在写盘前报错
  （`tooling/build/bridge-build.mjs` 的 `assertWorkbenchAbi`；raw@1 宿主模板已于 2026-12-09 删除）。
- 配了 `host` 之后目录里**不得**再留手写的 `src/server/embedded-host.mjs`
  （`activate-log.mjs` 同理）——构建期报错，宿主只来自模板。
- 两种桥形态的模板 `setup` 都返回 `registry / url / editorUrl / mountPath / domain /
  suite / title / semanticsFor / selfCheck / dispose`；document 形态另返回 `activity`。
  `controlMode` 不在 `setup` 里返回，只在入口 `plugin.mjs` 的 `workbench({ … })` 声明一处。

### 5.2 `setup` 返回契约

真源：`layers/l0-foundation/capyclaw-foundation/lib/adapters/workbench.mjs`
（`assertWorkbenchSetup` / `compile` / `start`）。形状不合法一律
`E_PLUGIN_SHAPE`（错误带 `plugin / id / field`），适配器先 `dispose()` 再抛；
`mountPath` 不以 `/` 开头、`controlMode` 不在 `interface | browser` 词表内，同样是
`E_PLUGIN_SHAPE`。

| 字段 | 必填 | 缺省时适配器的行为 | 校验 |
| --- | --- | --- | --- |
| `registry` | **是** | — | 必须是 `{ TOOLS: Array, TOOL_IMPL: 非 Array 对象 }` |
| `url` | 否 | — | 存在则必须是字符串 |
| `editorUrl` | 否 | 活动台账与 `__host__` 用 `url` | 字符串 |
| `mountPath` | 否 | 沿用入口 `workbench({ mountPath })` | 字符串；`compile` 时必须以 `/` 开头 |
| `domain` | 否 | `impl.domain` | 字符串 |
| `suite` | 否 | `app.surface?.suite` → `impl.suite` → `domain` | 字符串 |
| `title` | 否 | `impl.title` → 套件名 | 字符串 |
| `controlMode` | 否 | `app.controlMode` → `impl.controlMode` → `'interface'` | 字符串且在词表内 |
| `surface` | 否 | — | 普通对象；`surface.mountPath` 是表面握手路径，`surface.suite` 参与缺省 |
| `semanticsFor(name)` | 否 | 走 `surfaceFor` / 内核缺省语义 | 函数 → 工具描述符面（`attachCapabilityFace`） |
| `surfaceFor(name)` | 否 | 同上 | 函数 |
| `publishDescriptors({ baseUrl })` | 否 | 挂内核描述符面 | 函数；返回 `{ registered, names }`，`names` 由适配器注销；失败只 warn 记 `errors` |
| `afterFaces()` | 否 | — | 函数；在工具面 / 描述符面之后、自检与表面握手之前调用，抛错则释放面与运行时 |
| `selfCheck()` / `hostInfo()` | 否 | — | 函数；返回对象并入 `__host__`，抛错或非对象则忽略 |
| `activity` | 否 | `{ id: impl.id, url: editorUrl ?? url, title }` | 对象或函数 |
| `dispose()` | **是** | — | 函数；适配器「先释放面、再 dispose」，幂等 |

写法约束：`setup` 必须 `return` 一个对象（`undefined` → `E_PLUGIN_SHAPE`）；
上表的「字符串字段」给了 `null` 等非字符串值也算非法；`bail` 的前置条件失败请直接抛错。

### 5.3 工具语义表（`build/tool-semantics.mjs`）

桥套件的 `semanticsFor` 不再写在模板里：各套件 `build/tool-semantics.mjs` 导出一张表，
经 `build-plugin.mjs` 的 `host.toolSemantics` 交给 `bridge-build.mjs` 渲染进生成的
`server/embedded-host.mjs`。

```js
export const TOOL_SEMANTICS = {
  domainArtifact: 'ppt:deck',                 // 可选：有则未登记工具缺省产出 result:status、消费该制品
  groups: [                                   // 可选：只影响生成代码的注释分组
    { comment: '稿件', tools: { ppt_read: { produces: ['ppt:deck'], consumes: [] } } },
  ],
  tools: { … },                               // 可选：与 groups[].tools 同形，平铺写法
}
```

- 只认 `domainArtifact` / `groups` / `tools` 三个顶层键；非对象、未知键、同一工具
  重复登记、非法标识符、`produces` 不是字符串数组——都在**构建期**报错。
- 没登记的工具走 `DEFAULT_SEMANTICS`；不配置 `toolSemantics` 就是空表。
- 为什么外置：语义表是 app 的契约（`docs/suite-interop-standard.md` 的编排闭包靠它），
  模板只负责渲染；写死在模板里意味着每加一个工具都要改共享文件。

### 5.4 一致性测试（七面自检）

装配后的工作台要过七面自检，探针在 `tooling/build/lib/workbench-probe.mjs`（把真实插件
入口经 foundation 内核适配器挂进测试内核，不依赖运行中的宿主），两个入口用同一份探针：

```bash
node tooling/build/check-workbench-conformance.mjs            # 全部 app
node tooling/build/check-workbench-conformance.mjs ppt canvas # 只跑指定 app id
```

- 桥型 app（browser / canvas / ppt / wall）测的是构建产物 `artifacts/plugin/<suite>/…/plugin.mjs`，
  先跑 `npm run build:<ns>`；任何 app 的 `__host__.ok !== true` 都让退出码为 1。
- 契约测试：`scripts/test/workbench-conformance.test.mjs`。
- 七面（`tooling/build/lib/workbench-probe.mjs` 的 `FACE_NAMES`，闸与契约测试
  `scripts/test/workbench-conformance.test.mjs` 用同一份）：**路由** routes（`mountPath` 下只有内核的
  `embed.js` / `visibility.js` / `api/surface` 与 app 自己声明的路由）、**原生工具** native
  （注册的原生工具数与声明一致：`capyclaw.app.json` 写了 `hasTools: false` 就不得注册工具）、
  **路由卡** routing（`registry.ROUTING` 或 `declareRouting` 二者之一，卡字段齐全）、
  **HTTP** http（app 声明的 HTTP 面可达）、**MCP** mcp（`mountPath/mcp` 的 `initialize` /
  `tools/list` 可用）、**描述符** descriptors（描述符面登记的工具与注册表一致）、
  **释放** release（`dispose` 后路由、MCP、描述符全部撤掉，幂等）。
  逐 app 期望（`hasTools: false` ⇒ 原生工具面与 MCP 面不适用）只有一份：
  `tooling/build/lib/workbench-expectations.mjs`。

---

## 6. 历史：为什么收敛成一套

2026-11-30 之前仓库里有**两份几乎逐行重复的拼装实现**：

- `tooling/build/assemble-suite.mjs`（bridge 型）
- `tooling/build/assemble-direct-suite.mjs`（direct 型）

两者都做「清空产物 → 拷外壳 → 拷成员进 node_modules → 改写清单路径 →
算依赖闭包 → 写 assemble.json」，差异只有「要不要把成员补进 dependencies」和
「要不要跑自包含硬闸」。任何一次修复都要改两处，且必然有一处先腐烂。

同一天还发现清单层存在第二份真源：底座能力被 6 个套件各抄了一份，抄出两个
不同的 `tools.registry` 版本。

收敛后的结构：

- **一个注册表**：`tooling/build/apps.mjs` —— 从各 app 目录的 `capyclaw.app.json` 发现并派生
- **一个拼装实现**：`tooling/build/lib/app-assemble.mjs` + CLI `tooling/build/assemble-app.mjs`
- **一个闸门**：`tooling/build/check-app-standard.mjs`
- **一个底座登记处**：`tooling/build/base.mjs`
- **身份一个来源**：套件 `package.json`

2026-12-06 又往前走了一步：注册表本身也是扫描出来的（之前是一份手写清单）。改动动机
与上面同形——手写清单意味着「新增 app 要改别人的文件」，而且漏登记是静默的（目录存在、
没被构建、也没人报错）。现在声明住在 app 自己目录里，R1 完备性扫描负责让遗漏可见。

旧的 `npm run assemble:*` 之类脚本名保留（现在都指向同一个 CLI）；
`assemble:capyclaw` 与 `check:assemble:capyclaw` 已随 app 套件 `@capyclaw/capyclaw-suite` 退役删除
（2026-12-09，顶栏标签宿主与文件中心并入 `@capyclaw/framework`），对应的部署入口改为
`npm run assemble:framework` / `npm run check:assemble:framework`。

---

## 7. 装 / 卸一个 app（运行时）

仓库侧「加一个 app」见上文 §1–§4（声明即注册 + 拼装 + 闸门）。**运行时装/卸**是另一条路径，
接口在环境管理器 `capyclaw`（`layers/l4-shell/capyclaw`）：

- `capyclaw_apps` / `capyclaw_app_install` / `capyclaw_app_uninstall` 三个工具，
  加 `GET /capyclaw/environment/api/apps` 只读面；
- 安装/卸载默认 dry-run，真操作要 `dryRun:false` + `confirm` 精确匹配；
- 只装 registry spec；卸载只删随包清单 `lifecycle.dataDirs` 声明过的目录（`purgeData:true` 才删），
  不能卸 `capyclaw` 自身。

随包清单 `capyclaw.app.json`（`schemaVersion: 1`）由 `assemble` 从工作区声明生成，
安装侧只读这份清单，不读仓库。字段与边界见 [APP-MARKETPLACE.md](APP-MARKETPLACE.md)。