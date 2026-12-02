# @capyclaw/gateway · 统一入口网关

把「本会话产出的东西」变成 **DSH 自己 origin 下**的稳定地址（同源相对路径）：

```
/s/<会话id>/                    该会话的索引页
/s/<会话id>/f/report.html       发布过的静态产物
/s/<会话id>/f/deck/             发布过的整个目录（入口 index.html）
/s/<会话id>/app/preview         某个服务的反代（按服务 id，不按端口）
```

端口从此不出现在任何链接里。产物落盘之后可以直接发链接；服务重启换端口，链接仍然有效。

`/s/<会话id>/` 是**这个会话的界面**，不只是产物清单：上面还有 label、工作区、最近更新时间，以及一节「会话状态」。状态落在 `$DSH_HOME/gateway.json` 的会话条目里，所以关掉 DSH、第二天用同一个会话再打开，`gateway_session` 一 show 就能接上「上次改到哪一页」。不同会话的产物与状态彼此独立：同名 `report.html` 各读各的字节，删掉一个会话不动另一个。

## 为什么需要它

- DSH 的 Web GUI 只有一个 origin，但插件注册的 HTTP 路由**免鉴权**、浏览器已登录的会话可直接访问——这是唯一一条「同源、无额外端口、无需再登录」的通道。
- 之前每个工作台各占一个独立端口（数字各不相同、重启就变），链接不可分享、重启就断、用户要点开防火墙；`services.json` 里的端口是运行时私事，写进链接必然过期。
- 三套插件各自实现了一遍「前缀 → 301 → decodeURIComponent → 安全路径 → mime」，行为不一致且各带一份路径穿越风险。本包把这段收成一份。

## 三条硬规则

1. **URL 里不出现目标地址**。`app` 条目只存 `serviceId`，地址在请求时去 `$DSH_HOME/services.json` 现查（5 秒 TTL 只用于吞掉一轮页面加载）。否则 `/s/` 就成了开放代理 + SSRF。
2. **只发显式发布过的条目**。不做 `/s/<sid>/*` 目录透传；`f/` 条目的绝对路径在做 realpath 校验后才读，目录型条目用 `safeChild` 挡住 `..`、隐藏段与符号链接跳出。
3. **写入面必须有 token**。控制面 `/__gateway__/*` 除 `/health` 外全部要求 `x-gateway-token`（定长比较），只接受 loopback。token 在 `$DSH_HOME/gateway-token`（`0600`），可用 `DSH_GATEWAY_TOKEN` 覆盖。

## 控制面

```http
GET    /__gateway__/health                      免鉴权
GET    /__gateway__/list[?workspace=<ws>]       列出所有会话的条目（含 url 与 state）
GET    /__gateway__/s/<sid>                     读一个会话：label/workspace/state/items
PUT    /__gateway__/s/<sid>/state               { state?, label?, workspace? } 浅合并写会话状态
POST   /__gateway__/gc                          清过期条目与已消失的文件
PUT    /__gateway__/s/<sid>/f/<name>            { path } 或 { dirPath }，可选 mime/label/expiresAt
PUT    /__gateway__/s/<sid>/app/<name>          { serviceId }，可选 label/ttl（秒）
DELETE /__gateway__/s/<sid>/<f|app>/<name>      删一个条目
DELETE /__gateway__/s/<sid>                     删整个会话（连同状态）
```

`state` 的形状受限：必须是对象、最多 32 个键、键名匹配 `[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}`、序列化后 ≤16KB；值给 `null` 表示擦掉这个键。会话条目只有在「产物与状态都清空」时才会被删掉——否则关掉再打开就看丢了。

`PUT` 是幂等 upsert：首次 `201`，覆盖 `200`，响应里带 `url`。

## 工具面

套件（ppt / canvas / browser）生成完内容后自己登记，不需要知道 token 文件在哪：

| 工具 | 用途 |
| --- | --- |
| `gateway_publish` | `path` / `dir` / `serviceId` 三选一，返回 `{ url, open }` |
| `gateway_list` | 列出本会话（或 `sessionId: "all"`）已发布的地址（每条带 `url` 与 `open`） |
| `gateway_unpublish` | 按 `name` + `kind` 撤掉一个地址 |
| `gateway_session` | `action: show` 读这个会话改到哪了；`action: record` 写 `label` / `workspace` / `state`；返回里带 `open` |

`url` 是**相对会话 id 的稳定地址**（`/s/<会话id>/...`），不随端口变，也是落盘的那一份；`open` 是拿宿主 `webServer.getOrigin()` 拼出来的**当前这次运行的完整地址**，可以直接给用户点。换端口、换机器，`url` 不变，`open` 重新算。

会话 id 从工具执行上下文 `exec.agent.session.id` 取，取不到回落 `DSH_SESSION_ID`，都没有就报错——**不猜**。

## 安装

```bash
npm install            # 仓根，建立 node_modules/@capyclaw/gateway 链接
```

然后作为独立 bundle 加入 profile（第一版不进 `@capyclaw/core` 的公共行：core 是已安装快照，改它会连累 7 个底座包）：

```yaml
# ~/.dsh/profiles/<profile>/cordis.patch.yml 或由 dshmarket 装 bundle
- insert:
    - id: gateway
      name: "@capyclaw/gateway"
```

## 给 portal-hud 的接口

`portal-hud` 的 `/__portal_hud__/state` 目前只读 `services.json`。接网关时再加一路读 `GET /__gateway__/list`（或直接读 `gateway.json`），窗口键改成 `<sid>/<item>`；**窗口标识仍然是 id，不是 URL**——`layers/l2-libraries/capyclaw-portal/lib/ledger.mjs` 里那条注释是踩过坑才有的。

iframe 必须按条目类型分档：静态/第三方产物用 `sandbox="allow-scripts"`（**不能**加 `allow-same-origin`，否则同源页面能摸主界面的 localStorage 与 cookie）；自家工作台才允许 `allow-scripts allow-same-origin`。

## 已知取舍

- **目录型条目不做 `index.html` 之外的重写**：产物里如果是绝对路径 `<img src="/assets/x.png">`，会指到 DSH 根而不是产物目录下。导出工具应使用相对路径（`layers/l3-suites/ppt/src/server/relay.mjs` 里那条「挂载前缀会被宿主剥掉，但 `<img>` 请求不会」的注释是同一个坑）。
- **同源化会丢一层隔离**：以前跨端口天然隔离，现在同源。上面那条 iframe sandbox 规则不是可选项。
- **代理不做 WebSocket**：`app` 条目只转发 HTTP。工作台要长连接（SSE 可以，WS 不行）时需要在 `ctx.webServer.registerUpgrade` 上补一条，尚未实现。

## 回滚

网关是纯增量：不动 `services.json`、不改任何既有插件。回滚 = 从 profile 的 bundles 里去掉 `@capyclaw/gateway`、删掉 `$DSH_HOME/gateway.json` 与 `gateway-token`。已经发出去的 `/s/...` 链接会 404，但原来那套端口地址一直没被改过。
