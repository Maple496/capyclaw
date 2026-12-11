# DSH 插件体系架构规范

## 📁 目录结构

> **历史布局（已迁移）**：下树是 2026-12-02 之前的 `A/ B/ C/` 字母目录，现已不存在；新旧对照见
> [../repo-layout.md](../repo-layout.md)，现行目录职责表见 [../ARCHITECTURE.md](../ARCHITECTURE.md)。
> 现状一句话：套件在独立仓 `../capyclaw-app-suites/layers/l3-suites/`（其构建流水线也在该仓 `tooling/build/`）；
> 本仓只放框架：独立插件在 `layers/l4-shell/`，组件与工具在 `layers/` 与 `tooling/tools/`，
> 框架拼装在 `tooling/build/assemble-framework.mjs`，仓库运维入口在 `scripts/`。

```
capyclaw/
├── A/                                   # 套件类（需要完整流水线）
│   ├── projects/                        #   产品项目（一个项目一个文件夹）
│   │   ├── ppt/                         #   src/ + build/ → artifacts/plugin/ 下 10 个生成包
│   │   ├── canvas/                      #   src/ + build/ → artifacts/plugin/ 下 6 个生成包
│   │   └── browser/                     #   src/ + build/ → artifacts/plugin/ 下 5 个生成包
│   └── build/                           #   套件流水线（现为 tooling/build/，三桥 ppt / canvas / browser 共用，唯一实现）
│       ├── bridge-build.mjs             #     构建：runBridgeBuild（含包外壳生成）
│       ├── assemble-app.mjs             #     拼装：成员+依赖入包（唯一入口）
│       ├── bridges.mjs                  #     项目清单
│       └── supply.manifest.json         #     基建供应表
│
├── B/                                   # 独立类（解压即装）
│   ├── official/                        #   官方维护插件（独立可发布包）
│   │   ├── capyclaw-plugin-drop/
│   │   ├── capyclaw-session-keeper/
│   │   └── ...
│   └── suites/                          #   私有组合入口（不发 npm）
│
├── C/                                   # 组件类（供 A 拼装 + 打包工具）
│   ├── packages/                        #   基础设施包
│   │   ├── capyclaw-plugin-kit/         #     插件开发 SDK（@capyclaw/plugin-kit）
│   │   ├── capyclaw-suite-kit/          #     组合标准件（@capyclaw/suite-kit，private）
│   │   ├── capyclaw-service-host/       #     服务托管
│   │   └── ...
│   └── tools/                           #   开发工具链（目录名 capyclaw-plugin-*）
│       ├── capyclaw-plugin-generator/   #     插件脚手架生成器
│       ├── capyclaw-plugin-validator/   #     插件验证工具
│       └── capyclaw-plugin-release/     #     发布、源索引与校验（private）
│
└── scripts/                             # 仓库运维入口（validate-all / registry / release / e2e）
```

**产物零手写**：`../capyclaw-app-suites/layers/l3-suites/<id>/artifacts/plugin/` 下的 package.json / plugin.mjs /
cordis.patch.yml / dsh-suite.json / services.json 全部由 `tooling/build/bridge-build.mjs`
的 `render*` 函数生成，版本源是 `src/mcp/contract.mjs`（workbench）与 `build-plugin.mjs`
的 `suiteVersion`（suite）。构建末尾的白名单闸会拦下任何「构建不产出」的文件。

**框架由底座库提供，`tooling/build/` 只生成薄壳**：实现只有一份，在 `@capyclaw/suite-kit/src/workbench.mjs`（子路径
`@capyclaw/suite-kit/workbench`），负责 HTTP/MCP/锁/发现/独立入口。构建时
`tooling/build/bridge-build.mjs` 只生成一个薄壳 `server/workbench-framework.mjs`——它用
`import.meta.url` 算出自己所在包根并注入 `packageDir`，其余全部转出。套件项目（`../capyclaw-app-suites/layers/l3-suites/<id>/`）的
`src/server/relay.mjs` 只剩 `createWorkbench({...})` 的业务钩子。

> 2026-11-30 之前是把 339 行实现原样拷进每个包（8 份副本）。

**测试夹具不在 artifacts**：能力发掘快照（如 canvas 的 `test/fixtures/canvas-api.json`）
属于测试夹具，由 `../capyclaw-app-suites/layers/l3-suites/canvas/build/discover-api.mjs` 手工刷新（canvas 套件目录级脚本：在
`../capyclaw-app-suites/layers/l3-suites/canvas/` 下 `npm run discover`，或 `npm --prefix ../capyclaw-app-suites/layers/l3-suites/canvas run discover`；
仓库根没有 `discover` 脚本），
不进 `artifacts/`。

**三段流水线**：构建（`src/` 业务代码 → `artifacts/plugin/` 包源）→ 拼装
（`../capyclaw-app-suites/artifacts/suites/<bridge>/package/`：成员与依赖入包）→ 打包（`artifacts/{dist,publish,publish-c}/*.zip`，每个包解压可独立运行）。

**命名约定（统一）**：发布包名 `@capyclaw/<base>`，目录名 = 包名去 scope（`capyclaw-<base>`）；
私有构建工场（`../capyclaw-app-suites/layers/l3-suites/`、`plugin-release`）用 `ppt`、`canvas`、`browser` 等短目录名，
其 npm 包名仍是 `@capyclaw/ppt-bridge` / `@capyclaw/canvas-bridge`。已发布包的包名不改（保 npm 连续性）。

---

## 🔒 插件规范（验证器强制）

### 1. 目录结构（必需）
```
my-plugin/
├── package.json              # 必需：包含 dsh 字段
├── lib/                      # 必需：主入口（host.mjs / index.mjs）
├── README.md                 # 必需：使用说明
├── test/                     # 可选：测试（有 npm test 则发布前必跑）
└── cordis.patch.yml          # bundle 插件必需（dsh.bundle.patch 指向）
```

### 2. package.json 必需字段
```json
{
  "name": "@capyclaw/*",                  // 作用域包名（历史 dsh-* 形态亦兼容）
  "version": "x.y.z",
  "description": "...",
  "type": "module",                       // 强制：ESM
  "main": "./lib/host.mjs",               // cordis 插件入口；纯库用 ./src/index.mjs
  "engines": { "dsh": "^0.2.0-rc.2" },    // 发布闸要求
  "publishConfig": { "access": "public" },// 作用域包发布必需
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "category": "ui|service|bridge|tool|skills",
    "platform": "web|desktop|both"
  },
  "meta": { "title": "...", "description": "..." }
}
```

### 3. 基础设施依赖（分层）

**最小层（Tier 0）：纯客户端插件**
```json
{ "dependencies": { "@capyclaw/plugin-kit": "^0.2.0" } }
```

**标准层（Tier 1）：需要服务端能力**
```json
{
  "dependencies": {
    "@capyclaw/plugin-kit": "^0.2.0",
    "@capyclaw/service-host": "^0.1.0"
  }
}
```

**完整层（Tier 2）：复杂业务插件**
```json
{
  "dependencies": {
    "@capyclaw/plugin-kit": "^0.2.0",
    "@capyclaw/service-host": "^0.1.0",
    "@capyclaw/tool-host": "^0.1.0",
    "@capyclaw/asset-service": "^0.1.0"
  }
}
```

**套件层（Suite）：插件组合**
```json
{
  "dependencies": {
    "@capyclaw/plugin-kit": "^0.2.0",
    "my-plugin-a": "^1.0.0"
  },
  "dsh": { "suite": "./dsh-suite.json" }
}
```

---

## ⚙️ 验证规则（程序强制）

### 自动验证检查项（tooling/tools/capyclaw-plugin-validator）

1. **目录结构**：必需文件 package.json / README.md / lib
2. **package.json**：必需字段、`@capyclaw/plugin-kit` 依赖、
   基础设施包版本在锁定范围内（INFRASTRUCTURE_VERSIONS）
3. **代码质量**：ESM 模块格式；可加载（import 不报错），
   导出符合约定（apply / name）

**测试是可选的但被鼓励**：有 `scripts.test` 的包在接受校验/发布闸时必跑测试
（canvas-bridge 的 55 项测试是现役范例）。验证器不强制 test/ 目录。

### 验证时机
- 开发时：`npm run validate-plugin <路径>` / `npm run validate-all`
- 发布前：`npm run release:framework`（装配 → 漂移闸 → pack → 自包含闸 → 真机验证；
  详见 [PUBLISHING.md](../PUBLISHING.md)）
- 本仓库不设 pre-commit hook 与 CI——发布闸即验证闸

---

## 🛠️ 开发工具

```bash
npm run create-plugin                    # 脚手架生成插件骨架
npm run validate-plugin <path>           # 验证单个插件
npm run validate-all                     # 验证全部插件
npm run release                          # 一键生产流水线（构建→打包→registry）
# 发布：npm run release:framework -- --publish --confirm（只发 @capyclaw/framework）
```
