/**
 * @capyclaw/publisher：foundation ABI 入口。
 *
 * 历史上这里只声明「我提供 publisher_* 工具」。现在它还要承接浏览器里拖进来的包，
 * 也就是要在 DSH 自带 webServer 上挂同源路由——foundation 的 http-router@1 只能另起
 * 独立 origin（浏览器侧要跨域 + CORS + 端口发现），所以这一层用 raw@1 逃生舱：
 * 插件仍然经 createPlugin 挂载（保留 kernel 的能力检查/生命周期），apply 里拿到原生
 * ctx，同时注册工具面（走 toolHost.registerWithDsh，行为与 tool-provider@1 一致）
 * 与 /publisher-drop/* 路由。
 *
 * raw@1 必须在 meta/foundation.allowlist.json 的 raw 段登记（准入表会校验）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createPlugin, rawPlugin } from '@capyclaw/foundation/abi'
import { registry } from './server/tools.mjs'
import { createRoutes } from './server/routes.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8'))

const INSTRUCTIONS = [
  '先调用 publisher_capabilities 确认 contractVersion 为 1.x。',
  '先 publisher_whoami 确认 npm 凭据可用，再 publisher_preview 预演。',
  'publisher_execute 需要显式 confirm: true，发布不可撤销。',
].join('\n')

const CAPABILITIES = { publisher: '1.0.0' }

export const { name, inject, apply, spec } = createPlugin({
  name: 'publisher',
  requires: ['os.tools@^1'],
  /* 只有 raw@1 允许声明额外 inject；webServer 是宿主自带服务的名字。 */
  inject: ['webServer'],
  implements: [rawPlugin(({ ctx, log }) => {
    const disposers = []

    /* 工具面：与 tool-provider@1 适配器同一条注册路径，命名空间不重复加前缀
     * （工具名已经自带 publisher_）。 */
    const tools = getService(ctx, 'tools')
    const toolHost = getService(ctx, 'toolHost')
    if (toolHost?.registerWithDsh && tools) {
      const dispose = toolHost.registerWithDsh({ tools }, registry, {
        namespace: '',
        instructions: INSTRUCTIONS,
        capabilities: CAPABILITIES,
      })
      if (typeof dispose === 'function') disposers.push(dispose)
    } else if (tools?.register) {
      log?.debug?.('[publisher] toolHost 不可用，退回逐条注册工具')
      for (const tool of registry.TOOLS) disposers.push(tools.register(toHostTool(tool)))
    } else {
      log?.warn?.('[publisher] tools 服务不可用：publisher_* 工具面未注册')
    }

    /* 拖拽发布：同源 HTTP 面。 */
    const webServer = ctx.webServer
    if (!webServer?.register) {
      throw new Error('publisher 需要 ctx.webServer：拖拽发布依赖 DSH 自带 Web 服务')
    }
    const routes = createRoutes({
      webServer,
      log,
      packageVersion: PKG.version,
    })
    for (const [routeName, handler] of Object.entries(routes.handlers)) {
      disposers.push(webServer.register({ kind: 'exact', path: `/publisher-drop/${routeName}`, handler }))
    }
    disposers.push(routes.dispose)
    log?.debug?.(`[publisher] 已挂载 ${Object.keys(routes.handlers).length} 条拖拽发布路由`)

    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          if (typeof dispose === 'function') dispose()
        } catch (error) {
          log?.warn?.(`[publisher] 卸载失败：${error && error.message ? error.message : error}`)
        }
      }
    }
  })],
}, import.meta.url)

/** Cordis 的 ctx 是 Proxy：没在 inject 里声明过的服务要用 ctx.get() 读。 */
function getService(ctx, name) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const service = ctx.get(name)
      if (service !== undefined) return service
    } catch { /* 继续尝试属性访问 */ }
  }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

function toHostTool(tool) {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => value?.content ?? [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    execute: (args) => registry.TOOL_IMPL[tool.name]?.(args),
  }
}
