# @capyclaw/portal-hud-host —— 主区舞台（宿主半）

> 2026-12-03 从 `@capyclaw/portal-hud` 拆出（一包四职 → 浏览器包 + 宿主包）。浏览器半
> （`client/client.js`、`capyclaw:stage` 广播、通用链接拦截、iframe 摆窗）留在
> `@capyclaw/portal-hud`；本包只做**宿主侧只读查询 + 内置墙 serving + 认领唯一写入口**。
> 两半之间只有 HTTP，没有事件契约；由 `@capyclaw/portal-hud` 的 `cordis.patch.yml` 插入。

## 职责

1. **`GET /__portal_hud__/state?sid=<会话id>`** → `{ ok, sid, mode, modeExplicit, surfaces }`。
   `sid` 给了时每行带 `hasContent`（探工作台桥的 `/status`：文档桥的会话级 `/status`、ppt 的
   `has_deck`）；探不到默认放行。`surfaces` 读 profile 的 `dsh.profile.bundles` 里每个套件的
   `dsh-suite.json` 的 `config.mountPath`，再用端口活动台账（`$DSH_HOME/portal-ledger.json`）
   与进程内注册表并集，最后由探活裁决——没挂载的一律不出现。
   **探活是两个信号之或**：静态入口 `<mountPath>` 或挂载自描述 `<mountPath>__host__`
   答「在」即算挂着——2xx/3xx，**或 401/403**：DSH 0.3 的 webServer 先按命名路由匹配、
   再做准入鉴权（路由命中才 401 且带 `cache-control: no-store`；未命中是空 body 404），
   宿主侧自探活不带渲染端凭据，鉴权拒绝同样证明前缀挂在本进程上。
   只看静态入口会让「工作台真挂着、这一拍静态面读不到」（套件目录搬家/宿主跑旧路径）把整面墙
   抽空；反注册/卸载的工作台两个都不答，照旧下墙。
2. **内置空态展示墙**：前缀路由 `/__portal_hud__/wall/` serve `wall/` 下的静态页
   （`/__portal_hud__/wall/s/<sid>/` 由舞台把会话写在地址里，宿主摘掉 `/s/<sid>` 映射回静态文件）。
   **这行恒在**：哪怕这一拍一个工作台都没探到，主区也要留这扇入口和它的自动重试（不能露空白）；
   装了 `idleDefault:true` 的套件时改用它，内置墙自动退位。
3. **`POST /__portal_hud__/claim`**：显式认领（`work-store.claimSessionMode(..., {explicit:true})`），
   只在用户点墙卡片时发生；这是本包唯一写入口，其它全是只读。
4. 诊断出口 `globalThis.__DSH_PORTAL_HUD__`：控制台可见宿主读到的行，卸载时归还；
   测试注入点 `__hudInternals` 同生命周期。

边界：不写任何文件（claim 委托 work-store）、不开系统窗口、不记调用次数；不注册工具面、
不提供 ABI 服务面（见 `meta/foundation.allowlist.json` 的 grandfathered 登记）。

## 宿主接线（DSH 0.3，2026-12-13 迁移）

入口是 `createPlugin` + `ownServer`（与 `capyclaw-workbench/plugin.mjs` 同一形态）：

```js
createPlugin({
  /* 必须与浏览器半的 plugin name（portal-hud）区分：同名会被 loader 当重复插件拒挂
   * （2026-12-13 主区整块不挂的第二个根因）。 */
  name: 'capyclaw-portal-hud-host',
  requires: ['os.web@^1.0.0'],
  implements: [ownServer({
    id: 'capyclaw-portal-hud',
    mounts: [{ path: '/__portal_hud__', handler: route }],
    start({ os }), stop(),
  })],
}, import.meta.url)
```

- **只有一条前缀挂载**：`/__portal_hud__`。`state` / `claim` / 墙（`.../wall/...`）在 `route()`
  里按 `req.url` 的 pathname 分派；前缀常量与客户端硬编码一致，不改。
- **不再 `inject: ['webServer']`、不再 `ctx.webServer.register`**：0.3 的插件拿不到 webServer
  本体，注册由 foundation 的 own-server 适配器完成（`web.register` 只在适配器里）。
- **origin 只从 `os.web.origin()` 读**（start 时绑定），取不到就是空串：探活会降级，但
  `/state` 仍回 200 + surfaces（内置墙恒在），不会整条路由 503。
- **宿主服务只经 ABI 只读端口**：`os.profile.dir()`（内核从宿主 `profileContext` 归一）与
  `os.surfaces.list()`（`toolHost.listSurfaces` 的只读投影），在 own-server 的 `start({ os })`
  里接入、`stop()` 里归还；`requires` 已声明 `os.web` / `os.profile` / `os.surfaces`，
  缺席由装配期拒绝，本包不再运行期裸摸宿主上下文。
- **profile 侧必须加载本包**（只加依赖不加载 = 路由不存在，客户端见 404）。`cordis.patch.yml`：

  ```yaml
      - id: portal-hud-host
        name: "@capyclaw/portal-hud-host"
  ```

## 测试

```bash
npm test   # node --test "test/*.test.mjs"，每个文件独立子进程
```

- 不要用 `--test-isolation=none`：四个文件共用进程会互相污染模块级 mock 与注册行。
- `routes.test.mjs`：三条路由的语义（state/wall/claim，含 400/405/404 与 root 校验）。
- `surfaces.test.mjs`：surface 行推导规则（`sameOriginPath` / `mountToPath` / `readRegistration`）。
- `teardown.test.mjs`：装载↔卸载对称（含浏览器半在 vm 里的监听/全局归还）。
- `wall-page.test.mjs`：内置墙页（`wall/app.js`）的自愈契约。
