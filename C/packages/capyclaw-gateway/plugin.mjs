/**
 * @capyclaw/gateway：统一入口网关。
 *
 * 为什么是 raw@1：网关必须挂在 **DSH 自带 Web 服务的同源前缀**下（`/s/...`），
 * 这样浏览器里已经登录的会话直接能打开，产物也不需要额外端口。foundation 的
 * `http-router@1` 走 `os.net` → 独立 server + 独立端口，正好是我们要消灭的东西，
 * 所以这里用 raw@1 逃生舱拿原生 ctx（与 `@capyclaw/publisher` 同一个理由）。
 *
 * 对外三样东西：
 *   1. `/s/<会话id>/`（只读）——静态产物与上游应用的统一地址；
 *   2. `/__gateway__/*`（控制面）——发布/删除/列表/GC，要求 `x-gateway-token`；
 *   3. `gateway_*` 工具——让套件（ppt / canvas / browser）在生成内容后自己登记。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createPlugin, rawPlugin } from '@capyclaw/foundation/abi'

import { BASE, CONTROL, deleteEntry, describeSession, handleControl, handleRead, listEntries, publishStaticItem, publishUpstreamItem, recordSession } from './lib/index.mjs'
import { gatewayTokenPath, resolveToken } from './lib/http.mjs'
import { normalizeName } from './lib/paths.mjs'

const PKG = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'package.json'), 'utf8'))

const TOOL_INSTRUCTIONS = [
  '要把产物给用户看时，调 gateway_publish 登记，然后把返回的 open 直接给他（能点开）。不要自己拼地址。',
  '同一个 name 再发布一次就是覆盖（幂等）；换名字会得到一个新地址。',
  '每个会话在 /s/<会话id>/ 有一页；改到一半用 gateway_session 记一句「改到哪了」，下次先 show 就能接上。',
].join('\n')

/** 从工具执行上下文里取会话 id；取不到就回落 shell 环境，再取不到就报错（不猜）。 */
export function sessionIdOf(exec, explicit) {
  const given = typeof explicit === 'string' ? explicit.trim() : ''
  if (given) return given
  const fromExec = exec?.agent?.session?.id
  if (typeof fromExec === 'string' && fromExec.trim()) return fromExec.trim()
  const fromEnv = process.env.DSH_SESSION_ID
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  return ''
}

export const { name, inject, apply, spec } = createPlugin({
  name: 'gateway',
  /* 只有 raw@1 允许声明额外 inject；这两个都是宿主自带服务的名字。 */
  inject: ['webServer', 'tools'],
  implements: [rawPlugin(({ ctx, log }) => {
    const disposers = []

    const webServer = ctx.webServer
    if (!webServer?.register) {
      throw new Error('gateway 需要 ctx.webServer：统一入口必须挂在 DSH 自带 Web 服务的同源前缀下')
    }

    const token = resolveToken()
    const tokenFile = gatewayTokenPath()

    /* 只读面：`/s/<会话id>/...`。挂在 prefix 上，DSH 按路径段边界匹配，
     * 不会被 `/secret` 这类裸字符串前缀误命中。 */
    disposers.push(webServer.register({
      kind: 'prefix',
      path: BASE,
      handler: (req, res) => {
        try {
          handleRead(req, res)
        } catch (error) {
          log?.warn?.(`[gateway] 读取失败：${error && error.message ? error.message : error}`)
          try {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }))
          } catch { /* 响应可能已经发出 */ }
        }
      },
    }))

    /* 控制面：写入/删除/列表/GC。token 与 loopback 校验都在 handleControl 里。 */
    disposers.push(webServer.register({
      kind: 'prefix',
      path: CONTROL,
      handler: (req, res) => {
        handleControl(req, res, { token }).catch((error) => {
          log?.warn?.(`[gateway] 控制面失败：${error && error.message ? error.message : error}`)
          try {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }))
          } catch { /* 已断开 */ }
        })
      },
    }))

    /* 工具面：让套件在生成内容后自己登记，不必知道 token 文件在哪。 */
    /* 宿主自己的 origin（含端口）。只用来把 `url` 补成能直接点开的 `open`；
     * 落盘的永远是相对会话 id 的 `url`，这样换端口、换机器都不影响「找到上次的改动」。 */
    const origin = typeof webServer.getOrigin === 'function' ? String(webServer.getOrigin() || '').replace(/\/+$/, '') : ''

    const tools = getService(ctx, 'tools')
    if (tools?.register) {
      for (const tool of createTools({ log, origin })) {
        try {
          disposers.push(tools.register(tool))
        } catch (error) {
          log?.warn?.(`[gateway] 工具 ${tool.name} 注册失败：${error && error.message ? error.message : error}`)
        }
      }
    } else {
      log?.warn?.('[gateway] tools 服务不可用：gateway_* 工具面未注册（HTTP 面仍可用）')
    }

    log?.debug?.(`[gateway] 已就绪：${BASE}/<会话id>/ ；控制面 ${CONTROL}（token 文件 ${tokenFile}）`)

    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          if (typeof dispose === 'function') dispose()
        } catch (error) {
          log?.warn?.(`[gateway] 卸载失败：${error && error.message ? error.message : error}`)
        }
      }
    }
  })],
}, import.meta.url)

/** Cordis 的 ctx 是 Proxy：没在 inject 里声明过的服务要用 ctx.get() 读。 */
function getService(ctx, serviceName) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const service = ctx.get(serviceName)
      if (service !== undefined) return service
    } catch { /* 继续尝试属性访问 */ }
  }
  try {
    return ctx[serviceName]
  } catch {
    return undefined
  }
}

function textResult(text) {
  const value = typeof text === 'string' ? text : JSON.stringify(text, null, 2)
  return { content: [{ type: 'text', text: value }] }
}

/** `output.render` 的返回值必须是内容块数组（DSH 侧直接拿它当渲染结果）。 */
function renderResult(_args, value) {
  if (value && Array.isArray(value.content)) return value.content
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

function nameFromPath(filePath, isDir) {
  const base = path.basename(String(filePath).replace(/[\\/]+$/, ''))
  const stem = isDir ? base : base.replace(/\.[^./\\]+$/, '')
  const cleaned = normalizeName(stem || 'artifact')
  /* 原始文件名里可能有中文/空格；normalizeName 会拒掉，这里退成一个中性名字。 */
  return cleaned || 'artifact'
}

function createTools({ log, origin = '' }) {
  /** 相对地址 → 能直接点开的完整地址；没有 origin（测试假宿主）就原样返回。 */
  const absolute = (rel) => (origin && typeof rel === 'string' && rel.startsWith('/') ? origin + rel : rel)

  return [
    {
      name: 'gateway_publish',
      description: [
        '把这个会话产出的内容发布到统一入口，拿到一个不含端口的稳定地址。',
        '三种用法（互斥）：path=单个文件（如导出的 html）、dir=整个目录（如带 assets 的导出目录）、serviceId=一个已经在跑的服务（把工作台挂到会话别名下）。',
        '同名重复发布会覆盖（幂等）。返回的 url 直接给用户看。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '单个文件的绝对路径（html/pdf/png…）' },
          dir: { type: 'string', description: '整个目录的绝对路径（入口默认 index.html）' },
          serviceId: { type: 'string', description: '已注册服务的 id（来自 services.json），不是地址' },
          name: { type: 'string', description: '地址里的名字，可含子路径（如 report.html、deck/index.html）；缺省按文件名推' },
          label: { type: 'string', description: '给人看的名字，只影响索引页与浮标' },
          ttl: { type: 'number', description: '有效秒数；0（默认）表示长期有效' },
          sessionId: { type: 'string', description: '一般不用填：缺省取当前会话' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderResult,
      },
      execute: (args, exec) => {
        const sid = sessionIdOf(exec, args?.sessionId)
        if (!sid) return textResult('拿不到会话 id：请显式传 sessionId。')
        const picked = ['path', 'dir', 'serviceId'].filter((key) => typeof args?.[key] === 'string' && args[key].trim())
        if (picked.length !== 1) return textResult('path、dir、serviceId 必须且只能给一个。')
        try {
          if (picked[0] === 'serviceId') {
            const serviceId = String(args.serviceId).trim()
            const name = normalizeName(args.name || serviceId)
            if (!name) return textResult(`名字不合法：${args.name || serviceId}`)
            const out = publishUpstreamItem({
              sid, name, serviceId, label: args.label || '', ttl: Number(args.ttl || 0),
            })
            return textResult({ ok: true, url: out.url, open: absolute(out.url), sessionId: sid, serviceId, created: out.created })
          }
          const isDir = picked[0] === 'dir'
          const target = String(isDir ? args.dir : args.path).trim()
          if (!path.isAbsolute(target)) return textResult(`必须给绝对路径：${target}`)
          const name = normalizeName(args.name || nameFromPath(target, isDir))
          if (!name) return textResult(`名字不合法：${args.name || nameFromPath(target, isDir)}`)
          const out = publishStaticItem({
            sid,
            name,
            absPath: isDir ? '' : target,
            dirPath: isDir ? target : '',
            label: args.label || '',
            expiresAt: Number(args.ttl || 0) ? Date.now() + Number(args.ttl) * 1000 : 0,
          })
          return textResult({ ok: true, url: out.url, open: absolute(out.url), sessionId: sid, kind: isDir ? 'dir' : 'file', created: out.created })
        } catch (error) {
          log?.warn?.(`[gateway] 发布失败：${error && error.message ? error.message : error}`)
          return textResult(`发布失败：${error && error.message ? error.message : error}`)
        }
      },
    },
    {
      name: 'gateway_list',
      description: '列出本会话（或指定会话）已经发布过的地址。用户问「有哪些链接」时用它，不要自己拼。',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: '缺省取当前会话；给 all 列出全部会话' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderResult,
      },
      execute: (args, exec) => {
        const want = typeof args?.sessionId === 'string' ? args.sessionId.trim() : ''
        const all = want === 'all' || want === '*'
        const sid = all ? '' : sessionIdOf(exec, want)
        if (!all && !sid) return textResult('拿不到会话 id：请显式传 sessionId（或传 all）。')
        const entries = listEntries()
        const filtered = all ? entries : entries.filter((item) => item.sid === sid)
        if (!filtered.length) {
          return textResult({ ok: true, sessionId: sid || '*', items: [], note: '这个会话还没发布过任何地址。' })
        }
        return textResult({ ok: true, sessionId: sid || '*', items: filtered.map((item) => ({ ...item, open: absolute(item.url) })) })
      },
    },
    {
      name: 'gateway_unpublish',
      description: '撤掉一个已经发布的地址。name 与发布时用的名字一致（如 report.html、preview）。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '发布时用的名字（不含 f/ 或 app/ 前缀）' },
          kind: { type: 'string', description: 'f（静态产物，默认）或 app（上游应用）' },
          sessionId: { type: 'string', description: '缺省取当前会话' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderResult,
      },
      execute: (args, exec) => {
        const sid = sessionIdOf(exec, args?.sessionId)
        if (!sid) return textResult('拿不到会话 id：请显式传 sessionId。')
        const kind = args?.kind === 'app' ? 'app' : 'f'
        const name = normalizeName(args?.name)
        if (!name) return textResult(`名字不合法：${args?.name}`)
        const removed = deleteEntry(sid, `${kind}/${name}`)
        return textResult({ ok: removed, removed, sessionId: sid, key: `${kind}/${name}` })
      },
    },
    {
      name: 'gateway_session',
      description: [
        '看/记这个会话自己的界面状态：每个会话在 /s/<会话id>/ 有一页，重开还能接着走。',
        'action=show 读回状态与本会话已发布的地址；action=record 记下「改到哪了」。',
        'record 的 state 是键值对（浅合并，值给 null 表示擦掉这个键），别塞大对象。',
        '关窗之后新会话拿不到旧会话上下文时，先 show 一次，就知道上次改到哪了。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'show（默认，只读）或 record（写入）' },
          state: { type: 'object', description: 'record 用：要记的状态键值对' },
          label: { type: 'string', description: 'record 用：这一页的标题' },
          workspace: { type: 'string', description: 'record 用：这个会话绑定的工作区绝对路径' },
          sessionId: { type: 'string', description: '一般不用填：缺省取当前会话' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: renderResult,
      },
      execute: (args, exec) => {
        const sid = sessionIdOf(exec, args?.sessionId)
        if (!sid) return textResult('拿不到会话 id：请显式传 sessionId。')
        if (args?.action === 'record') {
          const patch = {}
          if (typeof args.label === 'string' && args.label) patch.label = args.label
          if (typeof args.workspace === 'string' && args.workspace) patch.workspace = args.workspace
          if (args.state && typeof args.state === 'object' && !Array.isArray(args.state)) patch.state = args.state
          if (!Object.keys(patch).length) return textResult('record 至少要给 label / workspace / state 之一。')
          try {
            return textResult({ ok: true, session: recordSession(sid, patch), open: absolute(`/s/${sid}/`) })
          } catch (error) {
            log?.warn?.(`[gateway] 记录会话状态失败：${error && error.message ? error.message : error}`)
            return textResult(`记录失败：${error && error.message ? error.message : error}`)
          }
        }
        const session = describeSession(sid)
        if (!session) {
          return textResult({ ok: true, sessionId: sid, url: `/s/${sid}/`, open: absolute(`/s/${sid}/`), state: {}, items: [], note: '这个会话还没有记过状态、也没发布过产物。' })
        }
        return textResult({ ok: true, session, open: absolute(session.url) })
      },
    },
  ]
}

/** 测试注入点（与 portal-hud 的 `__hudInternals` 同一约定）。 */
export const __gatewayInternals = {
  BASE, CONTROL, sessionIdOf, createTools, getService, PKG_VERSION: PKG.version, TOOL_INSTRUCTIONS,
}
