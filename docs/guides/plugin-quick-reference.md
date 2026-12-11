# DSH 插件开发快速参考

## 创建

```bash
# 在仓库根目录执行
# service + suite + domain
node tooling/tools/capyclaw-plugin-generator/bin/create-plugin.mjs \
  --name dsh-my-service --type service --port 39500 \
  --out ./my-plugins --domain my-service --yes

# 带 UI
node tooling/tools/capyclaw-plugin-generator/bin/create-plugin.mjs \
  --name dsh-my-ui --type ui --port 39501 \
  --out ./my-plugins --domain my-ui --yes

# 只有生命周期
node tooling/tools/capyclaw-plugin-generator/bin/create-plugin.mjs \
  --name dsh-mini --type minimal --out ./my-plugins --yes
```

## 标准目录

```text
plugin/
├── package.json
├── cordis.patch.yml
├── lib/host.mjs
├── server/relay.mjs         # 业务装配（宿主/工具/资产/编辑器来自公共插件）
├── server/tools.mjs         # defineTool / defineCapability / registry
├── server/impl.mjs          # 业务实现
├── server/shared/           # 公共插件 + kit 的构建期快照
├── contract/*.json
└── test/plugin.test.mjs
```

## 公共插件

| 服务 | 用途 |
|---|---|
| `ctx.serviceHost` | HTTP 路由、健康、指标、锁、复用、静态 |
| `ctx.toolHost` | 能力 DSL、注册表、校验、契约、MCP |
| `ctx.assets` | sha256 对象资产、`/assets` |
| `ctx.editorHost` | 编辑器托管、租约、心跳 |

功能插件不要自己写 relay/MCP/store/routes；使用公共插件或 `server/shared/*` 快照。

## 最小 host

```js
export const name = 'my-host'

export async function apply(ctx, config) {
  const { startService } = await import('../server/relay.mjs')
  const service = await startService({ port: config?.port || 39500 })
  return async () => { await service.stop() }
}
```

## MCP 工具

```js
import { defineTool, defineCapability, createRegistry } from './shared/tool-host.mjs'

const echo = defineTool({
  name: 'my_service_echo',
  description: '回显文本',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string', maxLength: 2000 } },
    required: ['text'],
  },
  handler: ({ text }) => ({ content: [{ type: 'text', text }] }),
})

const capability = defineCapability({
  id: 'my-service',
  title: 'My Service',
  tools: [echo],
})

export const registry = createRegistry([capability])
export const tools = registry.TOOLS
export const callTool = (name, args) => registry.TOOL_IMPL[name]?.(args)
```

## cordis.patch.yml

```yaml
- insert:
    - id: my-service-host
      name: dsh-my-service
      config:
        port: 39500
    - id: mcp-my-service
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: my-service
        transport: streamable-http
        url: "<HOST>/mcp"          # <HOST> 由调用方传入，实际 origin 见启动日志
        failOnStartupError: false
        toolCallTimeoutMs: 120000
```

## suite manifest 关键字段

```json
{
  "name": "dsh-my-service-suite",
  "version": "1.0.0",
  "packages": {
    "dsh-my-service": {
      "role": "runtime",
      "version": "^1.0.0",
      "path": "../dsh-my-service",
      "provides": {
        "tools": ["my_service_*"],
        "ports": [39500],
        "capabilities": { "my-service.runtime": "1.0.0" }
      }
    }
  },
  "rows": [
    { "id": "my-service-host", "name": "dsh-my-service" }
  ],
  "checks": [
    { "id": "my-health", "type": "http", "url": "<HOST>/healthz", "expectStatus": 200 }
  ]
}
```

## 常用命令

```bash
# 测试插件
cd my-plugins/my-service/plugin/my-service && npm run validate-plugin -- .

# 同步公共插件到 server/shared
node tooling/build/sync-shared.mjs \
  --out my-plugins/my-service/plugin/my-service/server/shared --force

# 校验 suite / domain
node layers/l2-libraries/capyclaw-suite-kit/bin/dsh-suite.mjs validate my-plugins/my-service/plugin/my-service-suite
node layers/l2-libraries/capyclaw-suite-kit/bin/dsh-domain.mjs validate my-plugins/my-service/domains/my-service

# 安装
dsh plugin --profile web add /abs/path/to/plugin
node layers/l2-libraries/capyclaw-suite-kit/bin/dsh-suite.mjs install /abs/path/to/suite --profile web

# 打包（与 dsh-release 同一实现，产物落仓根 artifacts/{dist,publish,publish-c}/）
node tooling/tools/capyclaw-plugin-generator/bin/pack-plugin.mjs my-plugins/my-service/plugin/my-service

# 一键发布（build→lint→校验→拼装→zip→index→整源包→独立运行闸→registry）
npm run release

# 本仓三桥（ppt / canvas / browser）统一流水线，现布局见 docs/repo-layout.md
npm run build          # 构建：产物零手写（白名单闸）→ ../capyclaw-app-suites/layers/l3-suites/<id>/artifacts/plugin/
npm run assemble       # 拼装：suite 成员与依赖入包 → ../capyclaw-app-suites/artifacts/suites/<app>/package/
npm run verify:standalone   # D：逐个 zip 解压 校验/加载/起服务
```

> **发布 suite 必须走拼装产物**：源码目录里的 `dsh-suite.json` 用仓库相对路径引用兄弟包，
> 直接打 zip 会得到一个「解压即断」的包。`npm run release-all` 会自动改用
> `../capyclaw-app-suites/artifacts/suites/<bridge>/package/`，`npm run verify:standalone` 会拦住任何漏网的坏包。

## 调试

```bash
# HOST 是宿主 origin（由调用方传入；服务自己不知道也不该知道端口）
curl "$HOST/healthz"
curl "$HOST/metrics"
curl -X POST "$HOST/mcp" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

- 端口冲突：同服务会复用；其他服务占用会报错，修改 `cordis.patch.yml` 和 `dsh-suite.json` 的端口。
- 工具不出现：检查 `cordis.patch.yml` 的 MCP row 和 `/healthz`。
- 打包缺文件：检查 `package.json.files`；打包器会自检并报错。
