# @capyclaw/tool-host

DSH 公共工具面插件。把每个插件都会重复写的工具声明、注册表、参数校验、契约报告、MCP 协议壳和 instructions 模板收成一套。

## 使用

```js
export const inject = ['toolHost']

const echo = ctx.toolHost.defineTool({
  name: 'demo_echo',
  description: '回显文本',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  handler: ({ text }) => ({ content: [{ type: 'text', text }] }),
})

const capabilities = [
  ctx.toolHost.defineCapability({ id: 'demo', title: 'Demo', tools: [echo] }),
]

const registry = ctx.toolHost.createRegistry(capabilities, {
  enabled,      // string[] | null：只选中这些能力 id
  ports,        // object | null：内核端口，能力的 requires 可以依赖它们
  report,       // Function | null：契约报告钩子
  reserved,     // string[]：内核保留的端口名（能力不得覆盖），默认 []
  domain,       // string：本 registry 的兜底领域，默认 ''
  routing,      // 路由卡：给了就成为 registry.ROUTING
})
const mcp = ctx.toolHost.createMcpHandler({
  registry,
  instructions: ctx.toolHost.buildInstructions({ title: 'Demo', capabilities: registry.CAPABILITIES }),
})
```

## 原生 DSH 工具面

```js
export const inject = ['toolHost']

export function apply(ctx) {
  const registry = ctx.toolHost.createRegistry(capabilities)
  const dispose = ctx.toolHost.registerWithDsh(ctx, registry, { namespace, domain, modeGate })
  return dispose
}
```

`registerWithDsh(ctx, registry, { namespace = '', domain = '', modeGate = null })`：`namespace` 是工具名前缀
（`<namespace>_<tool>`），`domain` 是工具/能力未各自声明时的兜底领域，`modeGate` 是会话模式锁闸
（`createToolHost` 服务级自动注入，独立调用可显式传）。

**有 `registry.ROUTING` 就自动 `declareRouting`**：`registerWithDsh` 发现 registry 带 `ROUTING` 且
`modeGate` 可用，就用 `domain`（缺省再退到首个工具的 `TOOL_META.domain`）调 `modeGate.declareRouting(domain, registry.ROUTING)`。
所以共享 tool-host 的套件只需 `createRegistry(caps, { domain, routing })`，不必自己声明路由卡；有领域工具却没有卡时只 warn 一次、不阻断注册。

`controlMode` 词表（`CONTROL_MODES`，定义在 `@capyclaw/foundation/abi`，本包从 `./descriptors` 转出）：
`'interface' | 'browser'`；描述符的 `controlMode` 必须是其中之一，否则校验报错。

注册后工具直接出现在 `ctx.tools`，不需要 loopback `/mcp` 和 `dsh-mcp-client` row。
MCP handler 仍保留给跨进程/外部客户端。

## 提供什么

- `defineTool` / `defineCapability`：声明式能力 DSL
- `createRegistry`：校验 id/工具名/依赖/服务唯一性，派生 `TOOLS / TOOL_IMPL / TOOL_META / FEATURES / CAPABILITIES`；`routing` 选项原样成为 `registry.ROUTING`
- `createToolDispatcher`：统一参数校验后分派
- `createMcpHandler`：MCP Streamable HTTP（initialize / ping / tools/list / tools/call）
- `createCapabilityReport`：契约报告
- `buildInstructions`：MCP server instructions 模板

## 边界

- 不绑定具体插件；PPT 只是第一个消费者
- 不负责 HTTP 监听；和 `@capyclaw/service-host` 组合使用
- 不负责契约快照文件；由构建脚本调用 `registry.ctx.contract.report()` 生成
