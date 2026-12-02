#!/usr/bin/env node
/**
 * 工作台 CLI 驱动（真实设备联调/演示用）：经宿主 workbench 的 MCP 面调用 rsp_* 工具，
 * 与 AI 原生工具面同一条路径。令牌从环境变量 RSP_TOKEN 读取，不出现在命令行参数里。
 *
 * 用法：
 *   RSP_TOKEN=xxx node scripts/drive.mjs connect http://host:8765
 *   node scripts/drive.mjs tool rsp_screen '{"save":true}'
 *   node scripts/drive.mjs tool rsp_mouse '{"action":"click","x":480,"y":270,"space":"frame"}'
 *   node scripts/drive.mjs api status
 *   环境变量 RSP_WB 覆盖工作台基址（默认 http://127.0.0.1:8046/capyclaw/rsp）
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const WB = process.env.RSP_WB || 'http://127.0.0.1:8046/capyclaw/rsp'
const TOKEN = process.env.RSP_TOKEN || ''
const cmd = process.argv[2]

async function api(pathname, body) {
  const opt = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  const r = await fetch(WB + pathname, opt)
  const j = await r.json().catch(() => null)
  return { status: r.status, body: j }
}

let mcpId = 0
async function tool(name, args) {
  const r = await fetch(WB + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++mcpId, method: 'tools/call', params: { name, arguments: args } }),
  })
  const j = await r.json().catch(() => null)
  const result = j?.result ?? j
  // 图片内容落盘，只回路径与文本，避免把 base64 喷到终端
  for (const c of result?.content || []) {
    if (c.type === 'image' && c.data) {
      const dir = path.join(process.cwd(), '.frames')
      mkdirSync(dir, { recursive: true })
      const f = path.join(dir, `frame-${Date.now()}.jpg`)
      writeFileSync(f, Buffer.from(c.data, 'base64'))
      c.file = f
      delete c.data
    }
  }
  return result
}

if (cmd === 'connect') {
  const url = process.argv[3]
  const { status, body } = await api('/api/connect', { url, token: TOKEN, name: process.argv[4] || 'real', persist: true })
  console.log(JSON.stringify({ status, info: body?.info, error: body?.error }))
} else if (cmd === 'api') {
  const { status, body } = await api('/api/' + (process.argv[3] || 'status'))
  console.log(JSON.stringify({ status, body }))
} else if (cmd === 'tool') {
  const name = process.argv[3]
  // 参数优先取 argv；PowerShell 会吞引号，故支持 RSP_ARGS 环境变量传 JSON
  const raw = process.argv[4] || process.env.RSP_ARGS || '{}'
  const args = JSON.parse(raw)
  const res = await tool(name, args)
  console.log(JSON.stringify(res))
} else {
  console.log('usage: drive.mjs connect <url> | tool <name> <json> | api <endpoint>')
  process.exit(1)
}