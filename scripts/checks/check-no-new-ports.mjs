#!/usr/bin/env node
/**
 * 端口闸：基建不再自己开端口。
 *
 * 规矩只有一条——**插件不许自己监听 socket**。DSH 自带一个网页端口
 * （`ctx.webServer`），所有 HTTP 面都挂在它上面的前缀里：
 *
 * - 标准 ABI 插件用 `own-server@1` / `http-router@1`，foundation 有 `os.web`
 *   就自动挂前缀，不监听端口；
 * - 逃生舱（raw@1）自己 `webServer.register({ kind, path, handler })`；
 * - 工具面用 `tool-provider@1` 直接注册进 DSH 工具表，不再需要 loopback MCP row。
 *
 * 只有三类东西可以例外，且必须在下表登记理由：宿主/基建自身（认证代理、端口
 * 分配者、承载层）、独立进程（broker 拉起的 runtime-driver 子进程、standalone
 * 调试入口）、本地调试 CLI。条目消失时也要一并清理，所以表里有残留同样判红。
 *
 * 注意：走 `@capyclaw/plugin-kit/service/server` 的 `startStandaloneService` /
 * `listen` 的地方（启动器、scrapling 工作台）在这里不命中——那个工具函数是
 * 唯一被认账的监听原语，由 service-host 承载，改它等于改一处收口。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createVisibility } from '../lib/visibility.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const visibility = createVisibility(ROOT)

/* 「真的自己开了一个 socket」的两种写法。`app.listen()` / `sharedHost.listen()`
 * 不在此列——那是 service-host 的入口，内嵌模式（webServer + basePath）下它不监听。 */
const PATTERNS = [
  { id: 'createServer', re: /\bcreateServer\s*\(/ },
  { id: 'listen', re: /\.listen\s*\(/ },
]

/* 每个文件允许出现的「自己开端口」位置。键是相对仓库根的 POSIX 路径，
 * 值是理由——没有理由的豁免等于没有闸。 */
const ALLOWED = new Map([
  /* ── 宿主与基建自身 ────────────────────────────────────────────── */
  ['C/packages/capyclaw-host-shell/src/auth-proxy.mjs',
    'dsh web 的认证代理：登录面本身，端口来自 DSH_PROXY_PORT'],
  ['C/packages/capyclaw-service-broker/server.mjs',
    '服务代理的进程入口：端口的分配者，控制面必须自己监听'],
  ['C/packages/capyclaw-service-broker/lib/host.mjs',
    '服务代理的控制面监听：broker 自己就是端口的来源'],
  ['C/packages/capyclaw-service-broker/lib/engine.mjs',
    '服务代理：用 net.createServer 探空闲端口，是分配动作本身'],
  ['C/packages/capyclaw-service-broker/lib/control.mjs',
    '服务代理的控制面 createServer：先建 socket 再交给 broker 绑定'],
  ['C/packages/capyclaw-service-host/src/index.mjs',
    '承载层：所有工作台的 listener 都从这里出生；内嵌模式（webServer + basePath）不监听'],
  ['C/packages/capyclaw-service-host/lib/host.mjs',
    '承载层入口：转给 src/index.mjs 的 createServiceApp'],
  ['C/packages/capyclaw-plugin-kit/src/service/http.mjs',
    '唯一被认账的 createServer/listen 原语，端口由调用方传入，自己不决定端口'],
  ['C/packages/capyclaw-skills-service/server.mjs',
    '独立技能服务入口：DEFAULT_PORT = 0，由 broker 拉起后回报实际端口'],
  ['C/packages/capyclaw-foundation/lib/subsystems/net.mjs',
    'os.net 的回退路径：宿主没有 os.web 时才退回独立 loopback origin'],
  ['C/packages/capyclaw-foundation/lib/adapters/own-server.mjs',
    'own-server@1 的回退路径：宿主没有 os.web 时才退回独立 loopback origin'],
  /* ── 独立进程 / 调试入口 ──────────────────────────────────────── */
  ['B/official/capyclaw-ddr0-client/standalone-server.mjs',
    'standalone 调试入口：脱离 dsh 单独跑工作台时用，插件装进 DSH 后不走这条路径'],
  ['B/official/capyclaw-windows-control/server/relay.mjs',
    'runtime-driver 子进程入口：托管 Python windows-mcp，必须自己监听一个 loopback 端口'],
  /* ── 本地调试 CLI ─────────────────────────────────────────────── */
  ['A/projects/ppt/src/manuscript/cli.mjs',
    '稿件预览 CLI：本地调试工具，不随插件分发；要预览就自己开一个临时端口'],
  ['A/projects/rsp-agent-win/lib/agent.mjs',
    'RSP/1 被控端独立进程：跑在被控设备上，必须自己监听端口供控制端连接（画面流 + 操控通道），不装进 DSH 宿主'],
  ['A/projects/rsp/workbench/lib/host.mjs',
    '工作台承载入口：app 是 service-host createServiceApp 的产物，app.listen({webServer,basePath}) 内嵌模式不监听；独立模式为调试入口'],
  ['A/projects/conductor/workbench/lib/host.mjs',
    '工作台承载入口：app 是 service-host createServiceApp 的产物，app.listen({webServer,basePath}) 内嵌模式不监听；独立模式为调试入口'],
  ['A/projects/capyclaw/workbench/lib/host.mjs',
    '工作台承载入口：app 是 service-host createServiceApp 的产物，app.listen({webServer,basePath}) 内嵌模式不监听；独立模式为调试入口'],
])

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'artifacts', 'test', 'coverage', 'bench'])
const ROOTS = ['C/packages', 'B/official', 'A/projects']

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function rel(target) {
  return path.relative(ROOT, target).split(path.sep).join('/')
}

/** 从文件往上找最近的 package.json，找不到就退回目录路径。 */
function labelOf(file) {
  let dir = path.dirname(file)
  for (let i = 0; i < 8; i += 1) {
    const manifest = path.join(dir, 'package.json')
    if (fs.existsSync(manifest)) {
      try { return readJson(manifest).name || rel(dir) } catch { return rel(dir) }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return rel(path.dirname(file))
}

/** 递归收集源码；深度要覆盖 server/、lib/、src/。 */
function collectSources(dir, depth = 0, out = []) {
  if (depth > 8) return out
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      const child = path.join(dir, entry.name)
      if (!visibility.isVisible(child)) continue
      collectSources(child, depth + 1, out)
    } else if (/\.(mjs|cjs|js|ts)$/.test(entry.name)) {
      out.push(path.join(dir, entry.name))
    }
  }
  return out
}

function main() {
  const { errors, scanned, exempted } = scan()

  if (errors.length) {
    console.error(`端口闸失败（${errors.length}）：`)
    for (const error of errors) console.error(`- ${error}`)
    process.exitCode = 1
    return
  }
  console.log(`端口闸通过：扫了 ${scanned} 个源文件，插件自己开端口 0 处，`
    + `登记豁免 ${exempted} 处（宿主/基建、独立进程、本地调试 CLI）`)
}

/** 扫全仓，返回 { errors, scanned, exempted }。测试直接调用它，不 spawn 子进程。 */
export function scan() {
  const errors = []
  const used = new Set()
  let scanned = 0
  let exempted = 0

  for (const base of ROOTS) {
    const dir = path.join(ROOT, base)
    if (!fs.existsSync(dir)) continue
    for (const file of collectSources(dir)) {
      scanned += 1
      const text = fs.readFileSync(file, 'utf8')
      const hits = PATTERNS.filter(({ re }) => re.test(text)).map(({ id }) => id)
      if (!hits.length) continue
      const key = rel(file)
      if (ALLOWED.has(key)) {
        used.add(key)
        exempted += 1
        continue
      }
      errors.push(`${labelOf(file)}: ${key} 自己开端口（${hits.join(' / ')}）——`
        + 'HTTP 面请挂 ctx.webServer 前缀（own-server@1 的 mount、或 raw@1 的 webServer.register），'
        + '工具面请用 tool-provider@1；确实必须独立进程时，'
        + '在 scripts/checks/check-no-new-ports.mjs 的 ALLOWED 里登记理由')
    }
  }

  for (const key of ALLOWED.keys()) {
    if (!used.has(key)) {
      errors.push(`豁免条目 ${key} 已经不开端口了（或文件已删除）——请从 ALLOWED 清理`)
    }
  }

  return { errors, scanned, exempted }
}

/** 判定一段源码会不会被端口闸拦下。给测试用。 */
export function inspectSource(text) {
  return PATTERNS.filter(({ re }) => re.test(text)).map(({ id }) => id)
}

export const allowedEntries = () => new Map(ALLOWED)

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
