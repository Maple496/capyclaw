# @capyclaw/wall-suite

展示墙工作台套件：主区空态选择器。会话未绑定工作台模式时，主区舞台摆出选择器，列出已注册的工作台类型，点选即显式认领会话模式（`explicit`，豁免内容闸，全新会话也能立刻摆出真实工作台）。

## 组成

- `@capyclaw/wall-workbench`（runtime）— 选择器页 + `/claim` 认领端点；零工具零技能。注册行带 `config.idleDefault: true`（空态兜底标记，portal-hud 单一真源）。
- components：`capyclaw-service-host` / `capyclaw-tool-host` / `capyclaw-asset-service`（能力图：`host.http` / `tools.registry` / `assets.store`）。
- support：`@capyclaw/plugin-kit`、`@capyclaw/foundation`、`@capyclaw/service-broker`。

公共基建（os / toolHost / serviceHost / assets / serviceBroker）由 `@capyclaw/core` 统一提供，本套件只依赖不重复声明行；需同一 profile 启用 core。

## 安装

```bash
dsh plugin --profile web add @capyclaw/wall-suite
```

## 许可证

MIT