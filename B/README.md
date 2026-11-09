# B/ — 独立类（解压即装、独立运行）

放**不依赖任何套件**、装一个就能用的插件。它们由通用打包器（`C/tools/capyclaw-plugin-release`）
直接出 zip，产物落 `B/dist/`。

```
B/
├── official/            独立插件（均为 npm 发布产品）
│   ├── capyclaw-launchpad      启动清单管理器（管理界面 + DSL + dshd 拉起）
│   ├── capyclaw-launch-engine  按需激活引擎（capability 注册表 → 依赖闭包激活）
│   ├── capyclaw-plugin-sync    插件清单 ↔ 实际集合对齐（开关转发 dsh 原生 pluginManager）
│   ├── capyclaw-llm-tempkey    LLM 临时 Key 签发/轮换接入
│   ├── capyclaw-port-sidebar   右侧边栏常驻页面
│   ├── capyclaw-scrapling      网页抓取 + 可视化爬虫工作台
│   ├── capyclaw-windows-control Windows 桌面控制（托管 windows-mcp，21 个工具）
│   ├── capyclaw-ddr0-client    ddr0.com 前端接入
│   ├── capyclaw-ddr0-account   账号与余额接 ddr0.com（关闭内置账号行，顶同名服务）
│   ├── capyclaw-skin-aurora    极光皮肤（纯前端主题覆盖 + 设置行开关）
│   ├── capyclaw-skin-clean     CapyClaw 品牌皮肤（水豚 logo + 字标 + 窗口名，无设置行）
│   ├── capyclaw-plugin-drop    插件压缩包拖到插件页直接安装
│   ├── dsh-guizang-design      第三方：歸藏设计 v0.1.4（AGPL-3.0，见 ../THIRD-PARTY.md）
│   └── capyclaw-publisher      dsh 内 npm 发布器（维护侧）
├── projects/           独立插件的源码工程（手写构建输入，结构照 A/projects）
│   ├── capyclaw-publisher      npm 发布器 → 生成 official/capyclaw-publisher
│   ├── capyclaw-skin-aurora    极光皮肤 → 生成 official/capyclaw-skin-aurora
│   ├── capyclaw-skin-clean     CapyClaw 品牌皮肤 → 生成 official/capyclaw-skin-clean
│   ├── capyclaw-ddr0-account   ddr0 账号接管 → 生成 official/capyclaw-ddr0-account
│   ├── capyclaw-plugin-drop    拖拽安装 → 生成 official/capyclaw-plugin-drop
│   └── dsh-guizang-design      第三方：歸藏设计 v0.1.4 源码 → 生成 official/dsh-guizang-design
├── scripts/build-all.mjs  一次构建（或 --check 校验）projects/ 下所有工程
├── suites/             私有组合入口（private，不发 npm，只被 domain 按路径引用）
│   └── capyclaw-launch-engine-suite   launch-engine + plugin-sync
└── dist/<name>-<version>.zip   独立插件分发 zip（gitignored）
```

## 开发规范

- 每个插件目录：`lib/`（入口）、`cordis.patch.yml`（bundle patch）、`README.md`；
- 声明 `dsh.bundle.patch` + `publishConfig.access` 才进发布集；
- **patch 只声明自己那一行**：`capyclaw-foundation` / `tool-host` / `service-host` /
  `asset-service` / `service-broker` / `editor-host` 这六个公共基建行由 `@capyclaw/core`
  唯一声明（见 `D/`）。重复声明会让 dsh 的卸载守卫判 `bundle-in-use`，装了就卸不掉。
  `node D/scripts/strip-infra.mjs --check <dir>` 可以验；
- 新插件用 `npm run create-plugin -- --name my-plugin` 生成，再过 `npm run validate-plugin`；
- 需要手写源码 + 构建脚本的独立插件，源码工程放 `B/projects/<包名>/`（只放 `src/`、
  `build/`、`test/`），由构建生成到 `B/official/<包名>/`；成品是纯生成物，不要手改；
- 产品级工作台（带编辑器、源码 + 构建工场）放 `A/projects/<id>/`，不要放这里；
- 被套件组合的成员包（workbench / skill / foundation / host）放 `C/packages` 或
  `A/projects/*/artifacts/plugin`，不放这里。

## 构建与发布链路

```
B/projects/<包名>/src/  ──npm run build──▶  B/official/<包名>/  ──release-plugin──▶  B/dist/<包名>-<版本>.zip
        ▲                                          │                                        │
        └────────── npm run check（防漂移 + 测试）──┘                    拖进 dsh 插件页「拖拽发布」或 CLI 发布
```

| 动作 | 命令（仓库根） | 说明 |
|---|---|---|
| 构建全部 B 段工程 | `node B/scripts/build-all.mjs` | 依次跑 `B/projects/*/` 自己的 `npm run build` |
| 只构建一个 | `node B/scripts/build-all.mjs --only capyclaw-publisher` | 或 `cd B/projects/<包名> && npm run build` |
| 防漂移校验（CI） | `node B/scripts/build-all.mjs --check` | 成品与源码不一致就失败；同时跑各工程测试 |
| 出分发 zip | `npm run release-plugin -- capyclaw-publisher` | 由 `C/tools/capyclaw-plugin-release` 打包，自带 node_modules |
| 发布到 npm | 插件页「拖拽发布」拖入 zip | 预检 → 版本规划 → dry-run → 真发布；也可 `publisher_execute` |

规矩：`official/` 下带 `projects/` 同名工程的包是**纯生成物**，不要手改；改源码 → 重新构建 → 再出 zip。
没有源码工程的老包（launchpad、scrapling 等）仍直接维护在 `official/`。
