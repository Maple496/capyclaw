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
   **探活是两个信号之或**：静态入口 `<mountPath>` 200，或挂载自描述 `<mountPath>__host__` 200。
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

## 测试

```bash
node --test --test-isolation=none test/*.test.mjs
```

- `routes.test.mjs`：三条路由的语义（state/wall/claim，含 400/405/404 与 root 校验）。
- `surfaces.test.mjs`：surface 行推导规则（`sameOriginPath` / `mountToPath` / `readRegistration`）。
- `teardown.test.mjs`：装载↔卸载对称（含浏览器半在 vm 里的监听/全局归还）。
- `wall-page.test.mjs`：内置墙页（`wall/app.js`）的自愈契约。
