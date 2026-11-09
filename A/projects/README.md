# A/projects/ — 产品项目

一个项目一个文件夹。每个项目目录内部结构一致，互不放对方的代码：

```
A/projects/<项目>/
  src/          项目自己的代码（手写，构建输入）
    server/     手写服务端运行时（构建时拷进 workbench 包）
    mcp/        MCP 工具、capabilities、契约
    core/       领域逻辑
    editor/     编辑器前端逻辑 + index.html
    skills/     SKILL.md 技能源
  build/        项目自己的构建期代码（只声明差异：包表、拷贝表、基建子集、sanity 清单）
  artifacts/    构建产物（纯生成，勿手改）
    contract/   契约快照
    plugin/     可安装 npm 包源（workbench + skill-* + suite）
  assets/       项目自己的运行时资产（PPTist / Canvas 内核 bundle）
  test/         项目测试（可选）
```

共享构建流水线在仓根 `A/build/`，公共插件与 kit 在 `C/packages/`——项目目录里不放基建。
命令行入口统一走仓根 `npm run build` / `npm run build:<项目>`；单项目也可
`cd A/projects/<项目> && npm run build:plugin`。

## 当前项目

| 项目 | 产物 | 说明 |
|---|---|---|
| [`ppt/`](ppt/README.md) | 10 个包 | PPTist 工作台：relay + 编辑器 + 27 个 `ppt_*` 工具 + 8 个 skill + suite |
| [`canvas/`](canvas/README.md) | 6 个包 | Canvas 文档工作台：relay + 编辑器 + 22 个 `canvas_*` 工具 + 4 个 skill + suite |
| [`browser/`](browser/README.md) | 5 个包 | 浏览器操控工作台：Playwright 引擎 + 15 个 `browser_*` 工具 + 3 个 skill + suite |

三个项目共用同一条流水线 `A/build/bridge-build.mjs` 与同一份项目清单
`A/build/bridges.mjs`；差异只在各自 `build/build-plugin.mjs` 的配置对象里。

## 新增项目

1. 建 `A/projects/<id>/{src,build,assets}`；
2. `build/build-plugin.mjs` 里写 `SKILL_PACKAGES` / `COPIES` / `kitInfra` / `required`，调 `runBridgeBuild`；
3. 在 `A/build/bridges.mjs` 的 `BRIDGES` 加一行；
4. `scripts/build-all.mjs`、e2e、registry 会自动带上它，无需再改。
