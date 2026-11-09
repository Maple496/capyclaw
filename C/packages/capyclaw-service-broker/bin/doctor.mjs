#!/usr/bin/env node
/**
 * 服务编排诊断器（运维入口）。
 *
 * 事故背景：用户看到的现象是"会话里没有任何 ppt 工具"，但根因在进程编排层：
 * relay 没起来 / 起来了但没被收编 / 注册表和现实不一致。原来只能靠人工翻
 * `~/.dsh/services.json`、`/healthz`、日志三处对时间线。
 *
 * 这个命令把三处合成一份可读报告，并对每种异常给出下一步动作：
 *   node bin/doctor.mjs              # 人类可读
 *   node bin/doctor.mjs --json       # 机器可读（给 UI / CI）
 *   node bin/doctor.mjs --discovery <file> --logs <dir>
 *
 * 退出码：0 全部正常；1 有异常；2 没有任何服务记录（broker 没跑过）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ServiceEngine } from '../lib/engine.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 从 JSON 或 SSE(data: 行) 响应里取出 JSON-RPC 消息。 */
function parseJsonRpc(text) {
  const trimmed = String(text).trim()
  if (!trimmed) return null
  try { return JSON.parse(trimmed) } catch { /* 可能是 SSE */ }
  for (const line of trimmed.split(/\r?\n/)) {
    const data = line.startsWith('data:') ? line.slice(5).trim() : line.trim()
    if (!data.startsWith('{')) continue
    try { return JSON.parse(data) } catch { /* 下一行 */ }
  }
  return null
}

/**
 * 探测 MCP 端点：initialize + tools/list。
 * 只有 tools/list 有内容才代表"模型真能用工具"——initialize 成功只能证明服务活着。
 */
async function probeMcp(baseUrl, timeoutMs = 4000) {
  const url = String(baseUrl).replace(/\/$/, '') + '/mcp'
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  const call = async (payload) => {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` }
    const text = await res.text()
    const sessionId = res.headers.get('mcp-session-id')
    if (sessionId) headers['mcp-session-id'] = sessionId
    return { ok: true, status: res.status, message: parseJsonRpc(text) }
  }

  try {
    const init = await call({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dsh-doctor', version: '1' } },
    })
    if (!init.ok) return init
    const list = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    if (!list.ok) return list
    const tools = list.message?.result?.tools
    return {
      ok: true,
      status: list.status,
      serverInfo: init.message?.result?.serverInfo || null,
      toolCount: Array.isArray(tools) ? tools.length : null,
    }
  } catch (error) {
    return { ok: false, status: 0, error: error.message }
  }
}

function tail(file, lines = 8) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    return text.split(/\r?\n/).filter(Boolean).slice(-lines)
  } catch {
    return null
  }
}

/**
 * @param {{ discoveryPath?: string, logDir?: string, tailLines?: number }} [options]
 * @returns {Promise<{ ok: boolean, services: object[], summary: string }>}
 */
export async function diagnose(options = {}) {
  const discoveryPath = options.discoveryPath
    || process.env.DSH_DISCOVERY_FILE
    || path.join(os.homedir(), '.dsh', 'services.json')
  const logDir = options.logDir || path.join(path.dirname(discoveryPath), 'logs')
  const tailLines = Number(options.tailLines) || 8

  const engine = new ServiceEngine({ discoveryPath, logDir, log: () => {} })
  const rows = await engine.list()
  if (!rows.length) {
    return {
      ok: false,
      services: [],
      summary: `没有任何服务记录（${discoveryPath}）。broker 可能从未启动：检查 dsh 是否加载了 service-broker 插件。`,
    }
  }

  const services = []
  for (const row of rows) {
    const issues = []
    const healthUrl = row.url ? row.url + (row.healthPath || '/healthz') : null
    let health = null
    if (healthUrl) {
      try {
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(3000) })
        if (res.ok) health = await res.json()
        else issues.push(`健康端点返回 HTTP ${res.status}`)
      } catch (error) {
        issues.push(`健康端点无响应（${error.name === 'TimeoutError' ? '超时' : error.message}）`)
      }
    } else {
      issues.push('注册表里没有 url')
    }

    if (!row.running) {
      /* 进程死了但端口还在服务 → 不是"挂了"，而是注册表漂移（旧 pid 没被纠正）。
       * 这两种情况的处置完全不同，必须分开说。 */
      const livePid = Number(health?.pid)
      if (health && Number.isInteger(livePid) && livePid > 0 && livePid !== row.pid) {
        issues.push(`注册表记录 pid ${row.pid ?? '-'}，端口上实际是 pid ${livePid}（注册表漂移）`)
      } else {
        issues.push(`进程未存活（pid ${row.pid ?? '-'}）`)
      }
    }

    /* 只有 bridge 类服务有 /mcp；技能服务没有，别误报。 */
    const mcp = health?.bridge ? await probeMcp(row.url) : null
    if (mcp && !mcp.ok) issues.push(`MCP 端点不可用（${mcp.error || mcp.status}）—— 工具不会出现在会话里`)
    if (mcp?.ok && mcp.toolCount === 0) issues.push('MCP 端点可用，但工具列表为空')

    const logFile = path.join(logDir, `service-${row.id}.log`)
    services.push({
      id: row.id,
      state: row.state,
      pid: row.pid ?? null,
      running: !!row.running,
      url: row.url || null,
      version: health?.version || null,
      contractVersion: health?.contractVersion || null,
      mcpOk: mcp ? mcp.ok : null,
      mcpToolCount: mcp?.toolCount ?? null,
      issues,
      ok: issues.length === 0,
      logFile: fs.existsSync(logFile) ? logFile : null,
      logTail: tail(logFile, tailLines),
    })
  }

  const failed = services.filter((s) => !s.ok)
  const summary = failed.length
    ? `${failed.length}/${services.length} 个服务有异常：${failed.map((s) => s.id).join(', ')}`
    : `${services.length} 个服务全部健康`
  return { ok: failed.length === 0, services, summary }
}

function render(report) {
  const lines = [`# 服务编排诊断`, report.summary, '']
  for (const s of report.services) {
    lines.push(`${s.ok ? '✓' : '✗'} ${s.id}  [${s.state}]  pid=${s.pid ?? '-'}  version=${s.version ?? '-'}`)
    if (s.url) lines.push(`   url: ${s.url}`)
    if (s.mcpOk !== null) {
      const count = s.mcpToolCount != null ? `（${s.mcpToolCount} 个工具）` : ''
      lines.push(`   MCP: ${s.mcpOk ? '可用' : '不可用'}${count}`)
    }
    for (const issue of s.issues) lines.push(`   ! ${issue}`)
    if (s.logTail?.length) {
      lines.push(`   日志 ${s.logFile}`)
      for (const line of s.logTail) lines.push(`     ${line}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

/* ---------- CLI ---------- */
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const argv = process.argv.slice(2)
  const arg = (name, fallback) => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
  }
  const json = argv.includes('--json')
  const report = await diagnose({
    discoveryPath: arg('discovery', undefined),
    logDir: arg('logs', undefined),
    tailLines: Number(arg('tail', 0)) || undefined,
  })
  if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else process.stdout.write(`${render(report)}\n`)
  process.exitCode = report.services.length === 0 ? 2 : (report.ok ? 0 : 1)
}

export { render, probeMcp, tail, HERE }
