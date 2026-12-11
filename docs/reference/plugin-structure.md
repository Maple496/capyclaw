# 插件结构规范（框架与本仓插件）

> **范围**：本仓只放框架与框架成员插件；app 套件（ppt / canvas / browser / rsp / mail / unkernel / demo）
> 的源码、构建流水线与套件标准都在独立仓 `../capyclaw-app-suites/`。
> 现行目录职责见 [../ARCHITECTURE.md](../ARCHITECTURE.md) 与 [../repo-layout.md](../repo-layout.md)。

## 一、本仓的目录职责

```
deepseekharness_dev/
├── layers/
│   ├── l0-foundation/     # 基石包：foundation（ABI/端口）、plugin-kit、framework（发布外壳）
│   ├── l1-drivers/        # 宿主驱动插件：tool-host、service-host、service-broker、asset-service、editor-host、gateway
│   ├── l2-libraries/      # 库：core、suite-kit、document-workbench、window-kit、portal、portal-hud、host-shell
│   └── l4-shell/          # 壳插件：workbench、session-keeper、session-tabs、skin-clean、file-center、chat-slot…
├── tooling/
│   ├── build/             # 框架拼装：assemble-framework.mjs（layers → artifacts/framework/package）
│   └── tools/             # 开发工具：capyclaw-plugin-validator / capyclaw-plugin-release（私有）
├── scripts/               # 仓库运维与闸：checks/ release/ test/ verify/
├── meta/                  # 清单：architecture / foundation.allowlist / plugin-contracts / registry / npm-table
└── artifacts/framework/   # 拼装产物（npm 发布对象，勿手改）
```

app 套件的目录结构、桥式构建（ppt / canvas / browser）与套件拼装流水线，见
`../capyclaw-app-suites/docs/`。

## 二、可安装插件的结构（验证器强制）

```
my-plugin/
├── package.json       # 必需：name / version / description / type / main / dsh / meta
├── README.md          # 必需：使用说明
├── lib/ 或 plugin.mjs # 入口：main 指向的文件必须存在（foundation ABI 用 plugin.mjs）
├── test/              # 可选：有 npm test 的包在发布闸里会被跑
└── cordis.patch.yml   # bundle 插件必需（dsh.bundle.patch 指向）
```

验证器实现：`tooling/tools/capyclaw-plugin-validator/lib/index.mjs`（`RULES` 是唯一规则表）。

### package.json 必需字段

```json
{
  "name": "@capyclaw/xxx",
  "version": "x.y.z",
  "description": "...",
  "type": "module",
  "main": "./lib/host.mjs",
  "dsh": { "category": "ui|service|bridge|tool|suite|skills", "platform": "web|desktop|both" },
  "meta": { "title": "用户可见标题", "description": "用户可见描述" }
}
```

- 包名：`dsh-<name>` / `@org/dsh-<name>` / `@capyclaw/<name>`（`capyclaw` 裸名是历史例外）。
- `type` 必须是 `module`；`main` 指向的文件必须存在；`dsh.category` / `dsh.platform` 必须在枚举内。
- bundle 插件额外声明 `dsh.bundle.patch`；套件组合包用 `dsh.suite`（此时可无 `main`）。
- `meta.title` 必填，`meta.description` 建议。

### 依赖

- 新插件必须依赖 `@capyclaw/foundation`；legacy 插件可依赖 `@capyclaw/plugin-kit`。
- 需要宿主服务时再按需加 `@capyclaw/service-host` / `@capyclaw/tool-host` / `@capyclaw/asset-service` /
  `@capyclaw/editor-host`；套件组合用 `@capyclaw/suite-kit`。
- 这些包的版本表在验证器 `RULES.INFRASTRUCTURE_VERSIONS`（版本不符只告警，真正过期的范围才值得处理）。

## 三、框架成员的拼装方式

框架成员（`layers/` 下的包）不是逐个发布，而是由 `@capyclaw/framework` 内联成一个包：

```bash
npm run assemble:framework        # layers → artifacts/framework/package（成员 + 依赖闭包 + bundledDependencies）
npm run check:assemble:framework  # 漂移检查：源码改了不重新拼装会红
```

发布见 [PUBLISHING.md](../PUBLISHING.md)：`npm run release:framework -- --publish --confirm`。

## 四、验证与闸

```bash
npm run validate-plugin <path>    # 单插件结构/字段/入口/依赖校验
npm run check                     # 全仓闸（层依赖、契约、重复实现、隐私、清单、拼装漂移…）
npm run test:all                  # 单元与契约测试
```

- 本仓不设 pre-commit hook 与 CI；**发布闸即验证闸**。
- `check:layers` 约束依赖方向：只允许向下（l0 → l1 → l2 → l4），跨层引用会被判失败。

## 五、命名约定

- 发布包名 `@capyclaw/<base>`，目录名与包名去 scope 后一致（`capyclaw-<base>`）。
- 框架成员在 `layers/<层>/capyclaw-<base>/`；工具在 `tooling/tools/capyclaw-<base>/`。
- 已发布包的包名不再改（保 npm 连续性）；废弃走 `npm deprecate`，不靠改名。
