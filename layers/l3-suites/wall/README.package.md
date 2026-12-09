# @capyclaw/wall-workbench

展示墙工作台运行时：主区的**空态选择器**。会话还没有绑定工作台模式时，主区舞台摆出这扇墙，列出当前 profile 已注册的工作台类型（ppt / canvas / browser …，类型无关、动态读取）；用户点选即**显式认领**会话模式，舞台随后收掉墙、摆出真实工作台。

最精简的工作台实例：**零 MCP 工具、零引擎、零文档模型**（`declareBridge({ model: null })`），与 browser 同构但没有 Playwright 面。

## 组成

- `server/relay.mjs` — `createWorkbench` 业务装配（静态选择器页 + `/claim` 认领端点）。
- `server/embedded-host.mjs` — cordis 宿主入口的 `setup`：由 `tooling/build/bridge-build.mjs` 的 `service` 形态模板生成（`build/build-plugin.mjs` 的 `host: { layout: 'service', hasTools: false, … }`，零工具 → 空注册表）；路由、`__host__` 自检、活动台账、表面握手（`embed.js` / `visibility.js` / `api/surface`）都由内核 `workbench@1` 适配器装配，不手写。
- `server/routes/claim.mjs` — `POST /claim {sid?, kind}`：经 work-store `claimSessionMode(..., { explicit: true })` 认领；底座缺席降级 `skipped`。
- `ui/` — 选择器页（读 `/__portal_hud__/state` 渲染卡片；支持舞台 retarget 换会话）。
- `server/workbench-framework.mjs` — 构建期生成的包身份薄壳；公共骨架的实现只有一份，在 `@capyclaw/suite-kit/src/workbench.mjs`（HTTP/锁/发现/独立入口）。

## 快速开始

```bash
# 构建产物（本仓库）
node build/build-plugin.mjs

# standalone（仅开发/调试；无 portal-hud 注册信息，页面降级为提示）
node artifacts/plugin/capyclaw-wall-workbench/server/relay.mjs --port 39319

# 生产：作为 DSH 插件挂进 profile（embedded，不监听端口）
dsh plugin --profile web add @capyclaw/wall-suite
```

## 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/`（及 `/index.html` `/app.js` `/style.css`） | 选择器页（白名单静态） |
| POST | `/claim` | 显式认领会话模式，body `{sid?, kind}`；回 `{ok, kind, fresh?, explicit?, skipped?, lockedTo?}` |
| GET | `/healthz` `/metrics` | 框架内置健康/指标 |
| GET | `<mount>/__host__` | 宿主自检（embedded） |

`/s/<sid>` 会话段由 service-host 剥层：页面从 `location.pathname` 读 sid，认领时放进 body（retarget 后 URL 可能仍是旧会话）。

## 配置

| 来源 | 说明 |
| --- | --- |
| `config.mountPath` | 挂载前缀，默认 `/capyclaw/wall` |
| `config.hostDir` / `WALL_BRIDGE_HOME` | 状态目录（embedded 缺省 `~/.dsh/workbenches/wall-workbench`） |
| `config.strictPort` / `config.allowReuse` | standalone 端口策略 |

## 架构

```
plugin.mjs（workbench@1 入口声明，只声明 id / mountPath / domain / controlMode / setup）
  → server/embedded-host.mjs（模板生成的 setup：起 relay、返回 { registry, url, … , dispose })
  → 面装配由内核适配器完成（tools / 描述符 / __host__ / 表面握手 / 台账 / 释放）
  → server/relay.mjs（createWorkbench 业务钩子）
    → server/workbench-framework.mjs（薄壳，注入 packageDir → @capyclaw/suite-kit/workbench）
    → server/routes/{workbench,claim}.mjs + ui/（选择器页）
```

## 许可证

MIT