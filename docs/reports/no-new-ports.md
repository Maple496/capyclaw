# 收敛端口：基建不再自己开端口

日期：2026-11-12。本轮只改源码、构建产物与测试，不发布 npm、不提交 Git，
不修改用户现有 desktop/web/realtest profile。

## 目标

DSH 自带一个网页 origin（宿主 `ctx.webServer`，地址就是 `dsh web` 启动时打印的那一行）。
**基建从此不再主动创建新端口，所有 HTTP 面都挂在这个 origin 的前缀下；该合并的合并、
该删除的删除。** 并加一道可回归的守卫，防止回潮。

## 根因

foundation 内核根本不认识 `ctx.webServer`：

- Host v1 只有 `http()` → `ctx.serviceHost`，没有 `web()`；
- 于是 `os.net` 只能 `createSharedHost().listen({ port })`，`own-server@1` /
  `http-router@1` **必然另起一个 loopback 端口**；
- 而 service-host 早就支持 `app.listen({ webServer, basePath })` 的同源内嵌模式，
  只是 foundation 从没把 webServer 传进去。

所以任何走 foundation ABI 的插件，HTTP 面注定是另一个 origin：浏览器侧要跨域、
要 CORS、要做端口发现。这正是要消灭的东西。

## 改法

### 1. foundation：新增 `os.web@1` 能力

| 文件 | 改动 |
|---|---|
| `lib/host/dsh.mjs` | Host 增加 `web: () => getService(ctx, 'webServer')`；Host v1 注释写清「拿到它就挂前缀，不再另起端口」 |
| `lib/host/contract.mjs` | `SERVICES` 增 `'os.web': ['web', ['register']]`（`ACCESSORS` 不加 `web`：它不是必需 accessor，只在能力被声明时校验，与 `os.proc` / `os.plugins` 同例） |
| `lib/host/caps.mjs` | 探测 `webServer.register` 存在才给 `os.web = '1.0.0'` |
| `lib/host/memory.mjs` | 内存宿主补一个假 `web()`，并把 `os.web` 加进 `capabilities()` |
| `lib/subsystems/net.mjs` | `ensure()` 优先 `sharedHost.listen({ webServer, basePath })`，只有拿不到 web 才 `listen({ port: http.port ?? 0 })`；导出 `embedded()` |
| `lib/adapters/own-server.mjs` | `compile()` 里算 `canEmbed` 与 `mount`；`start()` 走内嵌分支；`handler` 第三参带 `{ url, mount, embedded }` |
| `abi/kinds.mjs` | `own-server@1` 的 `required` 从 `['id','port','handler']` 收成 `['id','handler']`，新增可选 `mount`（`^/`） |

ABI 兼容性：放宽 `required` 是向后兼容的（老插件继续写 `port` 仍合法）；`os.web@1`
是新增能力，插件 `requires: ['os.web@1']` 才依赖它，老的 `os.net@^1` 插件不受影响。

### 2. 插件：该合并的合并

| 插件 | 之前 | 现在 |
|---|---|---|
| `@capyclaw/ddr0-account` | 自建 `http.createServer` + `listen(41117)` | `inject: ['webServer']`，登录页挂 `/ddr0-account` 前缀；`baseUrl` 由 `webServer.getOrigin()` 现算 |
| `@capyclaw/ink-capture` | `own-server@1` + 自建 `createServer` + 固定 `39317`，MCP 走 `mcp-ink` row | `own-server@1` 挂 `/plugins/ink-capture-board`；工具面改 `tool-provider@1` 直接进 DSH 工具表，`mcp-ink` row 整段删除；页面 API 改相对地址 |
| `@capyclaw/llm-tempkey` | `own-server@1` 固定 `relayPort = 39610` | 挂 `/plugins/llm-tempkey-relay`；`status().relayUrl` 在 start 钩子里回填真实地址；`proxyToUpstream` 增加 `urlPath` 参数，避免把前缀拼进上游 URL |
| `@capyclaw/publisher` | `server/relay.mjs`（固定 `39700`）**已无任何引用** | 整文件删除；`@capyclaw/service-host` 依赖一起删掉（relay 是唯一使用者）。`plugin.mjs` 早已走 raw@1 + `webServer.register` |

### 3. 保留（并在守卫里登记理由）

- **宿主/基建自身**：`capyclaw-host-shell`（认证代理 `DSH_PROXY_PORT`）、
  `capyclaw-service-broker`（端口的分配者）、`capyclaw-service-host`（承载层）、
  `capyclaw-plugin-kit/service/http`（唯一被认账的监听原语）、
  `capyclaw-skills-service`（`DEFAULT_PORT = 0`，由 broker 拉起）、
  foundation 的 `net.mjs` / `own-server.mjs`（**没有 `os.web` 时的回退路径**）。
- **独立进程**：`capyclaw-windows-control/server/relay.mjs`——runtime-driver 由 broker
  拉起独立子进程，还要托管 Python `windows-mcp`（外部程序必须监听端口）；
  `capyclaw-ddr0-client/standalone-server.mjs`——脱离 dsh 单独跑的调试入口。
- **本地调试 CLI**：`layers/l3-suites/ppt/src/manuscript/cli.mjs`。
- **scrapling**：runtime-driver 形态（broker 拉起 `server/server.mjs` 子进程），
  本轮不动；它用 `startWorkbenchServer` 而不是裸 `createServer`，不在闸的射程内。

## 守卫

`scripts/checks/check-no-new-ports.mjs`：

- 扫 `layers` / `layers/l4-shell` / `layers/l3-suites`（跳过 `node_modules`、`dist`、
  `artifacts`、`test`、`coverage`，并按 git 可见性过滤），匹配 `createServer(` 与
  `.listen(`；
- `ALLOWED` 是「路径 → 理由」的表，**双向校验**：没登记的开端口报错，登记了却不开
  端口的条目也报错（防止豁免沉淀成垃圾）；
- 用 `createVisibility` 跳过未入 git 索引的目录，所以 `layers/l3-suites/ink`、
  `layers/l4-shell/capyclaw-ink-capture` 这类未纳入流水线的目录既不扫也不需要豁免。

挂载点：

- `package.json` 新增 `check:ports`，插进 `check` 链（`check:foundation` 之后）；
- `scripts/test/no-new-ports.test.mjs`（4 个用例：全仓零错误、认得出三种开端口写法、
  不误报挂前缀写法、每条豁免理由够具体）加进 `test:scripts`，从而进 `test:all`。

实测输出：

```text
端口闸通过：扫了 476 个源文件，插件自己开端口 0 处，登记豁免 14 处（宿主/基建、独立进程、本地调试 CLI）
```

## 验证

```text
npm run test:all   → exit 0（93 / 6 / 20 / 10 / 1 / 12 / 39 / 102 / 79 / 33，10 处 fail 0）
npm run check      → exit 0
```

`check` 链逐项：`build-all --check`、`check:exports`（33 个 package.json）、
`check:patches`（25 个 patch）、`check:foundation`（23 插件 / 标准 10 / raw 2 / driver 6 /
豁免 5）、`check:ports`（476 文件 / 14 豁免）、`check:outputs`、`check:assemble`、
`check:bridge`、`check:parity`（43 个可发布插件）、`check:npm-table`（52 个包）。

单包：foundation 全量测试、`archive/legacy-projects/capyclaw-ddr0-account`（11 pass）、
`archive/legacy-projects/capyclaw-publisher`（12 pass）。

## 可回滚

本轮改动相互独立，按下面顺序回退即可（`git checkout --` 到对应路径）：

1. **守卫**（独立，先回退它）：删 `scripts/checks/check-no-new-ports.mjs`、
   `scripts/test/no-new-ports.test.mjs`，并从 `package.json` 去掉 `check:ports`、
   `check` 链里的 `npm run check:ports`、`test:scripts` 末尾的
   `scripts/test/no-new-ports.test.mjs`。
2. **单插件**（互不依赖）：`archive/legacy-projects/capyclaw-ddr0-account` +
   `layers/l4-shell/capyclaw-ddr0-account`、`layers/l4-shell/capyclaw-llm-tempkey`、
   `layers/l4-shell/capyclaw-ink-capture`（该目录在 `.gitignore` 里，需手工还原）、
   `archive/legacy-projects/capyclaw-publisher` + `layers/l4-shell/capyclaw-publisher`
   （注意 publisher 回退要恢复 `server/relay.mjs` 与 package.json 的
   `@capyclaw/service-host` 依赖，并重跑 `node build/build.mjs`）。
3. **foundation 内核**（最后回退，它被上面几个消费）：`layers/l0-foundation/capyclaw-foundation`
   的 `lib/host/{dsh,contract,caps,memory}.mjs`、`lib/subsystems/net.mjs`、
   `lib/adapters/own-server.mjs`、`abi/kinds.mjs` 与两个测试。回退后 `os.web` 消失，
   上面几个插件会退回「独立 loopback origin」——它们各自的 `port` 兜底值仍在，
   所以功能不坏，只是重新占端口。

构建产物（`artifacts/suites/**`）由 `npm run assemble` 重新生成，回退源码后重跑即可，
不必手工改。
