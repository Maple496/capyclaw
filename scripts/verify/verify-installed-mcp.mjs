#!/usr/bin/env node
/**
 * 端到端体检：当前机器上"已安装"的 MCP 套件是不是真的能用。
 *
 * 这是把本次故障（注册表写着 running、进程早没了、会话里 0 个工具）固化成
 * 一条可重复执行的检查。它不启动 DSH、不依赖编辑器，只做三件事：
 *
 *   1. 从已安装的 cordis.patch.yml 里取出真实的 stdio 桥源码（不是仓库里的副本）
 *   2. 用它跟真实 DSH_HOME 走一遍 initialize + tools/list
 *   3. 报出工具数、服务 pid/端口、以及注册表行是否与真实进程一致
 *
 * 用法：
 *   node scripts/verify/verify-installed-mcp.mjs            # 全部套件
 *   node scripts/verify/verify-installed-mcp.mjs ppt        # 只查一个
 *   node scripts/verify/verify-installed-mcp.mjs --home D:\x\.dsh
 *
 * 退出码：任一被检查的套件拿不到工具 → 1。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}
const only = argv.find((a) => !a.startsWith('-') && !path.isAbsolute(a) && !/^\d+$/.test(a))
const HOME = argOf('home', process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))
const INSTALLED = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'dsh-drop-plugins', 'installed')

/** 找到已安装套件里所有 MCP 桥的行，抽取 serverId + 内联源码。 */
function installedBridges() {
  const out = []
  let dirs = []
  try { dirs = fs.readdirSync(INSTALLED) } catch { return out }
  for (const name of dirs) {
    const patch = path.join(INSTALLED, name, 'cordis.patch.yml')
    if (!fs.existsSync(patch)) continue
    let text = ''
    try { text = fs.readFileSync(patch, 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('config:')) continue
      let cfg = null
      try { cfg = JSON.parse(trimmed.slice('config:'.length).trim()) } catch { continue }
      const src = cfg?.args?.[1]
      const id = cfg?.args?.[2]
      if (typeof src !== 'string' || typeof id !== 'string' || !src.includes('mcp-stdio-bridge')) continue
      out.push({ suite: name, id, src })
    }
  }
  return out
}

function runBridge(src, id) {
  const file = path.join(os.tmpdir(), `verify-bridge-${id}-${process.pid}.mjs`)
  fs.writeFileSync(file, src)
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file, id], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, DSH_HOME: HOME, DSH_MCP_BRIDGE_START_TIMEOUT_MS: '30000' },
    })
    let buf = ''
    const replies = []
    const timer = setTimeout(() => finish({ ok: false, error: '30s 内没有回复（桥挂死）' }), 30000)
    const finish = (r) => {
      clearTimeout(timer)
      try { child.kill() } catch { /* 已退出 */ }
      try { fs.rmSync(file, { force: true }) } catch { /* 忽略 */ }
      resolve(r)
    }
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line.startsWith('{')) continue
        let msg = null
        try { msg = JSON.parse(line) } catch { continue }
        replies.push(msg)
        if (msg.id === 1 && !msg.error) {
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
        } else if (msg.id === 1 && msg.error) {
          finish({ ok: false, error: msg.error.message })
        } else if (msg.id === 2) {
          if (msg.error) finish({ ok: false, error: msg.error.message })
          else finish({ ok: true, tools: msg.result?.tools || [] })
        }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', () => { /* 诊断日志不参与判定 */ })
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify-installed-mcp', version: '1' } } })
  })
}

const registryRow = (id) => {
  try {
    const rows = JSON.parse(fs.readFileSync(path.join(HOME, 'services.json'), 'utf8'))?.services || {}
    return rows[id]
  } catch { return null }
}

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

const bridges = installedBridges().filter((b) => !only || b.suite.includes(only) || b.id.includes(only))
if (!bridges.length) {
  console.error(`✗ 在 ${INSTALLED} 里没找到任何已安装的 MCP 桥（--home ${HOME}）`)
  process.exit(2)
}

/* 已安装的桥是不是仓库里这份源码：不一致就提示，因为"修了仓库、装的是旧件"是最隐蔽的假修复。 */
const repoBridge = (() => {
  try {
    return fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'A', 'build', 'mcp-stdio-bridge.mjs'), 'utf8').replace(/\r\n/g, '\n')
  } catch { return null }
})()
const normalize = (text) => text.replace(/\r\n/g, '\n')
for (const bridge of bridges) {
  if (repoBridge && normalize(bridge.src) !== repoBridge) {
    console.log(`! ${bridge.id}（${bridge.suite}）的已安装桥与仓库 A/build/mcp-stdio-bridge.mjs 不一致（装的是旧件，需重跑 build + 安装）`)
  }
}

let failed = 0
for (const bridge of bridges) {
  process.stdout.write(`• ${bridge.id}（${bridge.suite}）… `)
  const result = await runBridge(bridge.src, bridge.id)
  if (!result.ok) {
    failed++
    console.log(`✗ ${result.error}`)
    continue
  }
  const row = registryRow(bridge.id)
  const alive = row ? pidAlive(row.pid) : false
  const detail = row ? `pid ${row.pid}${alive ? '' : '（已死）'} @ ${row.url}` : '注册表无行'
  if (!alive) {
    console.log(`✗ 工具 ${result.tools.length} 个，但${detail}`)
    failed++
    continue
  }
  console.log(`✓ ${result.tools.length} 个工具，${detail}`)
}
console.log(failed ? `\n✗ ${failed} 个 MCP 服务不可用` : '\n✓ 全部可用')
process.exit(failed ? 1 : 0)
