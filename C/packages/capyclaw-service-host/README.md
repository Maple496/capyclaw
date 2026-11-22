# @capyclaw/service-host

DSH 公共服务宿主插件。功能插件通过 `ctx.serviceHost` 获得统一的 HTTP 运行时，不必再为每个插件复制 relay/路由/健康/指标/锁/静态资源代码。

## 使用

```js
export const inject = ['serviceHost']

export function apply(ctx, config) {
  const app = ctx.serviceHost.createApp({
    id: 'my-plugin',
    title: 'My Plugin',
    version: '1.0.0',
    contractVersion: '1.0.0',
    health: () => ({ ready: true }),
    metrics: () => [['my_items', 3]],
  })
  app.use(myRoutes)
  await app.listen({
    port: config.port,
    hostDir: config.hostDir,
    strictPort: config.strictPort,
  })
  return () => app.close()
}
```

独立运行：

```js
import { createServiceApp } from '@capyclaw/service-host/src'
const app = createServiceApp({ id: 'my-plugin' })
app.get('/ping', (req, res) => res.end('pong'))
const info = await app.listen({ port: 39500 })
```

嵌入 DSH Web：

```js
await app.listen({ webServer: ctx.webServer, basePath: '/plugins/my-plugin' })
```

## 共享宿主（多插件一个端口）

```js
const host = ctx.serviceHost.createSharedHost({ id: 'dsh-app' })
host.mount('/plugins/ppt', pptApp)
host.mount('/plugins/canvas', canvasApp)
await host.listen({ port: 3080 })
```

子 app 仍由 `createServiceApp()` 创建；共享宿主只做前缀分发和统一生命周期。

## 每个会话一个地址（会话段）

挂载前缀之后允许再挂一层可选的会话段，`dispatch()` 会把它剥掉再交给工作台自己的路由：

```
/capyclaw/ppt/                     # 全局入口（不带会话）
/capyclaw/ppt/s/<会话id>/           # 这个会话的入口：页面就是编辑器本身
/capyclaw/ppt/s/<会话id>/app.js     # 相对资源照旧
/capyclaw/ppt/s/<会话id>/api/...    # 相对 API 照旧
```

- 剥段之后 `u.pathname` 与不带会话时完全一致，所以**工作台一行代码都不用改**；
  需要区分会话的路由读 `u.sessionId`（或 `req.sessionId`）。
- 形状与网关的 `/s/<会话id>/` 一致；sid 只放行 `[A-Za-z0-9._~-]`，不会引入路径分隔歧义。
- `<prefix>/s/<会话id>` 少了尾斜杠会 301 补上——否则相对地址会被解析成
  `<prefix>/s/<文件名>`，页面里的 `./app.js` 直接 404。
- 拿不到会话 id 时就不带这一段，行为与以前完全相同。

## 提供什么

- `createServiceApp(options)`：路由、静态、健康、指标、生命周期
- `createServiceHost(config)`：插件侧工厂
- 标准 `/healthz`：`{ ok, service, name, version, contractVersion, pid, port, uptimeSec, ...业务字段 }`
- 标准 `/metrics`：`<slug>_up`、`<slug>_uptime_seconds`、`<slug>_port` + 业务指标
- standalone：端口扫描、`strictPort`、复用探测、单实例锁、discovery 文件、优雅关闭
- embedded：注册到 `ctx.webServer` 的 `<basePath>` 前缀；每个会话自动获得 `<basePath>/s/<会话id>/` 子树

## 边界

- 不拥有业务状态；状态持久化用 `@capyclaw/document-workbench`（store/file-backend）
- 不拥有资产；资产用 `@capyclaw/asset-service`
- 不拥有编辑器；编辑器用 `@capyclaw/editor-host`
