#!/usr/bin/env node
/**
 * capyclaw-skills-service：可选的 standalone 技能 HTTP 聚合服务。
 *
 * 定位（P1-10 决策记录）：
 *  - 技能的标准路径 = skillProvider@1 进程内注册 → DSH 原生 SkillRegistry
 *    （ctx.skills）。全部技能包默认走这条路，不经过本服务。
 *  - 本服务是可选 standalone 模式：把技能内容（SKILL.md）搬出 dsh 进程，
 *    聚合后经 HTTP 对外提供。**默认不启用**（全仓无 skills.url 配置）；
 *    仅当显式给 @capyclaw/service-broker 配置 skills.url 时才拉起本服务，
 *    并由 broker 提供 ctx.skillsHttp 瘦客户端——服务名是 skillsHttp 而非
 *    skills，避免遮蔽原生 SkillRegistry（见 broker lib/skills-client.mjs）。
 *
 * HTTP 面：
 *   GET /healthz        { ok, service, pid, port, providers, skills }
 *   GET /skills         全量技能清单（汇总各 provider）
 *   GET /skills/:name   单技能正文（原 provider.get 形状）
 *
 * 技能数据源 = 套件清单（dsh-suite.json / suite.json / suite-compose.json）里
 * provides.skills 声明的技能包目录。发现只认清单声明，不按目录名前缀猜测
 * （旧 capyclaw-ppt-skill-* 硬编码已去除）；不搬内容，按目录聚合。
 * --providers 可显式覆盖发现结果。
 *
 * 由 @capyclaw/service-broker 按清单拉起（仅启用 standalone 模式时）：
 *   { "id": "dsh-skills",
 *     "cmd": ["node", "<本目录>/server.mjs", "--port", "${PORT}"],
 *     "ports": { "main": "auto" },
 *     "url": "http://127.0.0.1:${PORT}" }
 *
 * 端口一律由 broker 分配（`'auto'`）；独立手跑时不指定 `--port` 则由 OS 随机分配
 * （默认 0），真实端口见启动日志与 `/healthz`。**不要**在这里写死数字：写死会让
 * 多套件/多实例互抢，也会把用户和文档绑在一个端口上。
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createKernel } from '@capyclaw/foundation/runtime'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** 0 = 交给 OS 分配（独立运行时的默认；broker 拉起时用 `--port ${PORT}` 显式给）。 */
const DEFAULT_PORT = 0

function arg(name, dflt) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt
}

function loopback(method, url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.setTimeout(1200, () => { req.destroy(new Error('timeout')) })
    req.once('error', reject)
    req.end()
  })
}

/** 收集技能 provider：每个插件目录含 plugin.mjs（foundation ABI）。
 *  宿主只提供 ctx.skills，其余能力不承诺——与 dsh 里的装配路径完全一致。 */
export async function loadProviders(dirs) {
  const providers = []
  const seen = new Set()
  for (const dir of dirs) {
    const key = path.resolve(dir).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const entry = path.join(dir, 'plugin.mjs')
    if (!fs.existsSync(entry)) continue
    try {
      const registered = []
      const ctx = {
        skills: {
          registerProvider(factory) {
            registered.push(factory())
            return () => {}
          },
        },
      }
      const kernel = createKernel(ctx)
      ctx.os = kernel.os
      const mod = await import(pathToFileURL(entry).href)
      const dispose = mod.apply(ctx, {})
      const provider = registered[0]
      if (!provider) throw new Error('plugin.mjs 未注册 provider')
      const skills = await provider.list()
      providers.push({ dir, provider, skills, dispose, kernel })
      console.log(`[dsh-skills] provider ${path.basename(dir)}: ${skills.map((s) => s.name).join(', ') || '(空)'}`)
    } catch (err) {
      console.warn(`[dsh-skills] 跳过 ${path.basename(dir)}: ${err.message}`)
    }
  }
  return providers
}

/** 套件清单文件名（与 @capyclaw/suite-kit 的清单方言一致）：
 *  dsh-suite.json / suite.json = 单套件清单，packages 为「包名 → entry」对象；
 *  suite-compose.json = composeToDir 的组合结果快照，packages 为
 *    [{name, entry, suite, dir, file}] 数组，entry.path 相对 dir 解析。
 *  技能包 = entry.provides.skills 为非空字符串数组的条目（role:'skills' 是
 *  约定，但发现只认 provides.skills 声明本身，不认目录名）。 */
const SUITE_FILENAMES = ['dsh-suite.json', 'suite.json', 'suite-compose.json']

/** dev 树里的清单搜索根：项目根目录（rsp/conductor/capyclaw 的清单在项目根）
 *  与各项目 artifacts/plugin（ppt/canvas/browser/wall 的成品套件包在其下一层）。 */
export function devManifestRoots() {
  const projectsDir = path.resolve(HERE, '..', '..', '..', 'A', 'projects')
  const out = []
  let entries = []
  try { entries = fs.readdirSync(projectsDir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const proj = path.join(projectsDir, entry.name)
    out.push(proj)
    const artifacts = path.join(proj, 'artifacts', 'plugin')
    if (fs.existsSync(artifacts)) out.push(artifacts)
  }
  return out
}

/** 收集一个根下的套件清单文件：根本身、直接子目录、@capyclaw 作用域下一层、
 *  pnpm 虚拟目录（@capyclaw+<name>@<ver> → 真实树 <dir>/node_modules/@capyclaw/<name>）。
 *  覆盖 dev 产物目录 / npm 扁平安装 / pnpm 提升 / pnpm 严格布局四种形态。 */
export function manifestsUnder(root) {
  const files = []
  const addDir = (dir) => {
    for (const name of SUITE_FILENAMES) {
      const f = path.join(dir, name)
      if (fs.existsSync(f)) files.push(f)
    }
  }
  addDir(root)
  let entries = []
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return files }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const dir = path.join(root, e.name)
    if (e.name === '@capyclaw') {
      let scoped = []
      try { scoped = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
      for (const s of scoped) if (s.isDirectory()) addDir(path.join(dir, s.name))
    } else if (e.name.startsWith('@capyclaw+') && e.name.includes('@', '@capyclaw+'.length)) {
      const base = e.name.slice('@capyclaw+'.length).split('@')[0]
      addDir(path.join(dir, 'node_modules', '@capyclaw', base))
    } else {
      addDir(dir)
    }
  }
  return files
}

/** npm 解析风格的声明（entry 无 path）：从清单目录逐级上溯找 node_modules/<包名>。 */
export function resolveInstalled(name, fromDir) {
  let cur = path.resolve(fromDir)
  for (;;) {
    const cand = path.join(cur, 'node_modules', ...name.split('/'))
    if (fs.existsSync(path.join(cand, 'package.json'))) return cand
    const parent = path.dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}

/** 从一份清单提取技能包目录：只认 provides.skills 非空的 entry，
 *  目录按 entry.path 解析（绝对路径直接用，相对路径相对清单目录）。 */
export function skillDirsFromManifest(file) {
  let manifest
  try { manifest = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return [] }
  const dirs = []
  const consider = (name, entry, baseDir) => {
    const declared = entry?.provides?.skills
    if (!Array.isArray(declared) || declared.length === 0) return
    const dir = entry.path
      ? (path.isAbsolute(entry.path) ? entry.path : path.resolve(baseDir, entry.path))
      : resolveInstalled(name, baseDir)
    if (dir && fs.existsSync(dir)) dirs.push(dir)
  }
  if (Array.isArray(manifest.packages)) {
    // suite-compose.json：dir 是原清单目录（entry.path 的解析基准）
    for (const p of manifest.packages) consider(p.name, p.entry, p.dir || path.dirname(file))
  } else if (manifest.packages && typeof manifest.packages === 'object') {
    for (const [name, entry] of Object.entries(manifest.packages)) consider(name, entry, path.dirname(file))
  }
  return dirs
}

/** 默认发现：dev 树 + 本包周边安装布局里找套件清单 → 收 provides.skills 声明的目录。
 *  不再按 capyclaw-ppt-skill-* 等目录名前缀猜测（P1-10：通用化，任何套件声明的技能都认）。 */
export function defaultProviderDirs() {
  const roots = [
    ...devManifestRoots(),
    path.resolve(HERE, '..'),
    path.resolve(HERE, '..', '..'),
    path.resolve(HERE, '..', '..', 'node_modules'),
    path.resolve(HERE, '..', 'node_modules'),
    path.resolve(HERE, 'node_modules'),
    path.resolve(HERE, '..', '..', '..', '..'),
  ]
  const manifests = new Set()
  for (const root of roots) {
    for (const file of manifestsUnder(root)) manifests.add(path.resolve(file))
  }
  const seen = new Set()
  const dirs = []
  for (const file of manifests) {
    const found = skillDirsFromManifest(file)
    if (found.length) {
      console.log(`[dsh-skills] 清单 ${path.basename(path.dirname(file))}/${path.basename(file)} → ${found.length} 个技能包`)
    }
    for (const dir of found) {
      const key = path.resolve(dir).toLowerCase()
      if (!seen.has(key)) { seen.add(key); dirs.push(path.resolve(dir)) }
    }
  }
  return dirs
}

async function main() {
  const raw = arg('--port', process.env.PORT || DEFAULT_PORT)
  const port = Number(raw) >= 0 ? Number(raw) : DEFAULT_PORT
  const providersArg = arg('--providers', '')
  const dirs = providersArg
    ? providersArg.split(path.delimiter === ';' ? ';' : ',').map((s) => s.trim()).filter(Boolean)
    : defaultProviderDirs()

  // 复用优先：端口上已是本服务（healthz 自报 dsh-skills）→ 直接退出 0，
  // 让中间件按「已有健康实例」收编，不双开。端口为 0（OS 随机）时无从复用，跳过。
  try {
    if (port === 0) throw new Error('no fixed port')
    const probe = await loopback('GET', `http://127.0.0.1:${port}/healthz`)
    if (probe.status === 200 && probe.text.includes('"dsh-skills"')) {
      console.log(`[dsh-skills] 端口 ${port} 已有本服务实例，复用退出`)
      process.exit(0)
    }
  } catch { /* 没有实例，正常监听 */ }

  const providers = await loadProviders(dirs)
  const byName = new Map()
  for (const { provider, skills } of providers) {
    for (const skill of skills) byName.set(skill.name, { provider, skill })
  }

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      const body = JSON.stringify(obj)
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
      res.end(body)
    }
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/healthz') {
        return send(200, {
          ok: true,
          service: 'dsh-skills',
          pid: process.pid,
          port: server.address()?.port || port,
          providers: providers.length,
          skills: byName.size,
          uptimeSec: Math.round(process.uptime()),
        })
      }
      if (url.pathname === '/skills' && req.method === 'GET') {
        return send(200, { ok: true, skills: [...byName.values()].map(({ skill }) => skill) })
      }
      const hit = /^\/skills\/([^/]+)$/.exec(url.pathname)
      if (hit && req.method === 'GET') {
        const entry = byName.get(decodeURIComponent(hit[1]))
        if (!entry) return send(404, { ok: false, error: `未知 skill ${decodeURIComponent(hit[1])}` })
        return send(200, await entry.provider.get({ name: entry.skill.name }))
      }
      send(404, { ok: false, error: `未知端点 ${req.method} ${url.pathname}` })
    } catch (err) {
      send(500, { ok: false, error: err.message })
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const actual = server.address().port
  console.log(`[dsh-skills] 就绪 http://127.0.0.1:${actual}/skills（${providers.length} 个 provider，${byName.size} 个技能）`)

  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    console.log('[dsh-skills] 停机中…')
    await new Promise((r) => {
      try { server.closeAll(); server.close(() => r()) } catch { r() }
    })
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

/* 主模块判定：直接 node server.mjs（含 pnpm 符号链接路径）才启动 HTTP 服务；
 * 被测试/工具 import 时只暴露发现函数，不起服务。 */
const isMain = (() => {
  try {
    return Boolean(process.argv[1])
      && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch { return false }
})()

if (isMain) {
  main().catch((err) => {
    console.error('[dsh-skills] 启动失败:', err.message)
    process.exit(1)
  })
}
