/**
 * 呈现面接线助手（标准 §A.5 / §C.7 双模态）：给任意 service-host app 挂上
 *   GET /embed.js     —— 嵌入握手客户端（foundation/client/embed.js 是唯一真源）
 *   GET /api/surface  —— 呈现面自描述（standalone/embeddable/embedPath/协议版本）
 * 工作台经 `ctx.os.workbench.attachSurfaceFace` 使用；应用不必各自复制握手代码。
 * 控制面不分模式：工具/HTTP 接口在两种模式下完全相同。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EMBED_PROTOCOL_VERSION } from './embed.mjs'

const CLIENT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'embed.js')

export function attachSurface(app, { suite, embedPath, standalone = true } = {}) {
  if (!app || typeof app.get !== 'function') throw new Error('attachSurface: 需要 service-host app（含 .get）')
  if (typeof suite !== 'string' || !suite) throw new Error('attachSurface: suite 必填')
  if (typeof embedPath !== 'string' || !embedPath.startsWith('/')) throw new Error('attachSurface: embedPath 必须以 / 开头（同源本地地址）')
  app.get('/embed.js', (req, res) => {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(fs.readFileSync(CLIENT_PATH, 'utf8'))
  })
  app.get('/api/surface', (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(JSON.stringify({ ok: true, suite, standalone, embeddable: true, embedPath, protocolVersion: EMBED_PROTOCOL_VERSION }))
  })
  return { suite, embedPath, protocolVersion: EMBED_PROTOCOL_VERSION }
}
