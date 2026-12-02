# C/ — 组件类（供 A 类流水线拼装 + 打包工具）

放两类东西：**公共组件包**（被 suite 拼装进包内的零件）和**打包工具链**（把 A/B/C
三类产物打出来、校验、生成脚手架）。它们都不直接面向终端用户安装。

```
C/
├── packages/            公共组件（被 A 类 suite 内嵌）
│   ├── capyclaw-foundation      ABI / ctx.os / 宿主契约（所有插件的地基）
│   ├── capyclaw-service-host    HTTP 宿主/健康/指标/锁/复用
│   ├── capyclaw-tool-host       能力 DSL / 注册表 / 契约 / MCP
│   ├── capyclaw-asset-service   sha256 对象资产 / /assets
│   ├── capyclaw-editor-host     编辑器托管 / 租约 / 心跳
│   ├── capyclaw-service-broker  服务编排（独立进程拉起 relay）
│   ├── capyclaw-document-workbench  文档工作台框架（session/command/bridge）
│   ├── capyclaw-skills-service  技能 HTTP 服务
│   ├── capyclaw-plugin-kit      打包/自包含/zip/visibility 等基础库
│   ├── capyclaw-suite-kit       suite 清单校验、组合、domain
│   └── capyclaw-host-shell / …
├── tools/               打包工具链
    ├── capyclaw-plugin-release    发布 CLI（release / index / bundle / verify）
    ├── capyclaw-plugin-validator  插件规范校验
│   └── capyclaw-plugin-generator  脚手架与单包打包
└── dist/<name>-<version>.zip   组件分发 zip（gitignored）
```

**产出**：打包器把每个可发布包按类别写进 `artifacts/dist`、`artifacts/publish`、`C/dist`，再在仓库根生成
`index.json`，并把整源包打到 `dist/source/*.zip`。

**依赖方向**：C 可以被 A、B 引用；A/B 之间互不引用。新增公共组件的准入规则见
[docs/POLICY.md](../docs/POLICY.md) 与 [docs/spec/plugin-abi.md](../docs/spec/plugin-abi.md)。
