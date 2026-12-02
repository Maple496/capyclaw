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
npm run assemble     # 全部 8 个 app 的自包含拼装产物
```

只有三个入口，不存在第二套拼装或第二套校验：

| 入口 | 位置 | 说明 |
| --- | --- | --- |
| 注册表 | `tooling/build/apps.mjs` | 全部 app 的唯一清单（`APPS`） |
| 拼装 | `tooling/build/assemble-app.mjs` → `tooling/build/lib/app-assemble.mjs` | 唯一实现 |
| 闸门 | `tooling/build/check-app-standard.mjs` | 唯一实现 |

---

## 1. 两种 app，一套标准

| kind | 清单来源 | 用在哪 | 例子 |
| --- | --- | --- | --- |
| `direct` | 手写在 `layers/l3-suites/<id>/dsh-suite.json` | 套件外壳即手写源码 | capyclaw / rsp / mail / unkernel |
| `bridge` | 构建产物 `layers/l3-suites/<id>/artifacts/plugin/<suite>/dsh-suite.json`（由 `tooling/build/bridge-build.mjs` 生成） | 源码是业务实现，外壳零手写 | ppt / canvas / browser / wall |

**两种 kind 只差清单从哪里来**。清单格式、拼装规则、闸门、发布路径完全相同。
`resolveSuiteDir()`（`tooling/build/apps.mjs`）是唯一的解析规则，任何脚本不得自己拼
`artifacts/plugin/...` 路径。

---

## 2. 目录结构

```
layers/l3-suites/<id>/                 ← app 根目录（自有实现只能住这里）
├── dsh-suite.json               ← direct：清单；bridge：构建产物，勿手改
├── package.json                 ← 套件包身份（name/version 的唯一真源）
├── cordis.patch.yml             ← 加载补丁（bridge 由构建生成）
├── lib/index.mjs                ← 套件入口
├── workbench/                   ← 表面（表面 = 唯一 runtime 成员）
├── skill-<name>/                ← skill 包（可选，可多个）
├── build/                       ← bridge 的构建声明（bridge 型才有）
└── artifacts/plugin/            ← 生成物（bridge 型）
```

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
npm run assemble:<app>         # 单个（如 npm run assemble:rsp）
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

`sourceHash` 覆盖套件外壳 + 成员 + 成员依赖的底座闭包：改底座一处，8 个 app
全部标为过期，这是设计预期。

### 4.1 单 app 命令

每个 app 都有自己的脚本，全部由同一个 CLI 生成，`--app <id>` 是唯一的选法：

```bash
npm run assemble:ppt            # 只拼装
npm run check:assemble:ppt      # 只校验（`--check` 也只查这一个 app，不会连坐 8 个）
npm run assemble                # 全部
npm run check:assemble          # 全部
```

direct / bridge 两种 kind 的脚本名完全一样——「单独拼一个 app」不需要记两套约定。

---

## 5. 新增一个 app（脚手架）

```bash
node tooling/build/app-scaffold.mjs --id demo --title "演示套件" --tool-prefix demo_ --skill demo-guide
```

生成：

```
layers/l3-suites/demo/
├── dsh-suite.json        # base + 一个 runtime 成员 + 一个 skill 成员
├── package.json          # @capyclaw/demo-suite
├── cordis.patch.yml
├── lib/index.mjs
├── workbench/            # 表面（空壳，实现自己填）
└── skill/demo-guide/
```

然后**手工**在 `tooling/build/apps.mjs` 的 `APPS` 里登记一行（注册表是唯一真源，
脚手架不自动写它——写注册表必须是一次有意识的产品决定）。

接着：

```bash
npm run check:apps         # 身份 / 职责 / 能力闭包 / 版本
npm run assemble:demo
```

bridge 型 app 不走脚手架：实现放在 `src/`，清单由 `npm run build:<app>` 生成。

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

- **一个注册表**：`tooling/build/apps.mjs`
- **一个拼装实现**：`tooling/build/lib/app-assemble.mjs` + CLI `tooling/build/assemble-app.mjs`
- **一个闸门**：`tooling/build/check-app-standard.mjs`
- **一个底座登记处**：`tooling/build/base.mjs`
- **身份一个来源**：套件 `package.json`

旧的 `npm run assemble:capyclaw` 之类脚本名保留（现在都指向同一个 CLI），
`AGENTS.md` 里的部署说明无需改动。