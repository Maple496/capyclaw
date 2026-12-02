# A/ — 套件类（需要 A 类流水线）

放「必须走完整流水线（构建 → 拼装 → 打包）才能产出」的东西：三个产品套件的**业务源码 +
构建期代码**，以及这条流水线本身。**代码和产物放在同一个大目录里。**

```
A/
├── projects/            套件工程
│   ├── ppt/             PPTist 工作台：relay + 编辑器 + 32 个 ppt_* 工具 + 8 skill + suite
│   ├── canvas/          Canvas 文档工作台：relay + 编辑器 + 22 个 canvas_* 工具 + 4 skill + suite
│   └── browser/         浏览器操控工作台：Playwright + 17 个 browser_* 工具 + 3 skill + suite
├── build/               A 类流水线代码
│   ├── bridges.mjs      三个项目的唯一清单
│   ├── bridge-build.mjs 构建实现（产物零手写，白名单闸）
│   ├── apps.mjs          全部 app 的唯一注册表（direct / bridge 两种清单来源）
│   ├── base.mjs          底座包唯一登记处（版本与能力由底座自己拥有）
│   ├── assemble-app.mjs  唯一拼装入口：成员与依赖进包内 node_modules
│   ├── framework/       workbench 运行时框架（构建期拷进每个包）
│   ├── sync-shared.mjs  公共组件快照
│   └── check-* / suite-fingerprint.mjs / supply.manifest.json  校验与供应表
├── artifacts/suites/<bridge>/package/   拼装产物（中间产物，自包含）
└── dist/<name>-<version>.zip            套件分发 zip（gitignored）
```

每个项目内部结构（`src/`、`build/`、`artifacts/`、`assets/`、`test/`）见
[projects/README.md](projects/README.md)。

**产出**：`artifacts/suites/<bridge>/package/`（自包含套件包）→ `artifacts/dist/*.zip`。

**依赖**：公共组件在 `layers/`，打包工具在 `tooling/tools/`——A 目录里不放基建。

```bash
npm run build         # layers/l3-suites/*/src → layers/l3-suites/*/artifacts/plugin
npm run assemble      # artifacts + layers → artifacts/suites/<bridge>/package
```
