# @capyclaw/browser-suite

浏览器操控工作台套件 —— 一键安装 Browser 运行时 + 3 个独立 skill 包。

公共基建（`os` / `toolHost` / `serviceHost` / `assets` / `serviceBroker`）**不随本套件声明行**，
由 `@capyclaw/core` 统一提供；两个包需装在同一 profile 并同时启用。

## 组成

- `@capyclaw/browser-workbench` —— 运行时：17 个 `browser_*` MCP 工具 + Playwright 引擎（有头可见、登录态持久化）+ 可视化工作台（挂宿主路由，不监听端口）
- `@capyclaw/browser-skill-browser` —— 路由技能（总入口）
- `@capyclaw/browser-skill-api` —— 工具手册技能（含生成的 tool-contract.md）
- `@capyclaw/browser-skill-ops` —— 网活实操技能（观察→定位→动作→验证工作流）
- 公共基建（本套件只依赖、不声明行，由 `@capyclaw/core` 提供）：service-host / tool-host / asset-service / service-broker

## 安装

```bash
dsh plugin --profile web add @capyclaw/browser-suite
```

安装后：工作台是**宿主进程内插件**，编辑器路由挂在 dsh 的 webServer 前缀下、工具直接注册到
`ctx.tools`，因此 `services.json` 里没有 workbench 行，也不需要固定端口。
`mcp__browser__browser_*` 这组工具名保持不变。

## 许可证

MIT License
