/**
 * @capyclaw/publisher 业务实现：发布引擎。
 *
 * 逐条移植自插件工程仓库的 scripts/publish-to-npm.mjs（发布主流程/闸门/顺序/漂移/复核）
 * 与 tools/capyclaw-plugin-release 的 publishGateErrors + discoverPlugins（发现集判定），
 * 行为保持对齐：仓库侧脚本删除后，这里是唯一实现。
 *
 * 与原脚本的差异（有意为之）：
 *   - root（要发布的仓库 checkout）是调用参数，不再是模块常量；
 *   - npm view / npm pack 的缓存挂在每次调用的 context 上（服务进程长驻，避免跨调用串味）；
 *   - 新增轻量 pack 闸（npm pack --dry-run 断言 package.json/main/patch 必在包内），
 *     顶替原 scripts/verify-publishable.mjs 的核心保护；
 *   - npm/tar 子进程全部异步 spawn（spawnSync 会把宿主事件循环钉死，
 *     与 README「npm 调用全部异步」的承诺矛盾），结果结构与 spawnSync 同形。
 */

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { validatePlugin } from '@capyclaw/plugin-validator'
import { stagePlugin } from '@capyclaw/plugin-kit/packaging/pack'
import { makeSelfContained } from '@capyclaw/plugin-kit/packaging/self-contained'

/** 支撑库目录（相对仓库根）：纯库/独立服务，无 dsh.bundle，插件发现集不收，显式清单维护。
 *  可用 DSH_PUBLISHER_LIBS（JSON 数组，相对 root 的路径）覆盖。 */
export const DEFAULT_SUPPORT_LIBS = [
  'C/packages/capyclaw-plugin-kit',
  'C/packages/capyclaw-document-workbench',
  'C/packages/capyclaw-host-shell',
  'C/packages/capyclaw-portal',
  'C/packages/capyclaw-suite-kit',
]

/** 与原脚本一致的失败状态集（其余视为通过或跳过）。 */
export const FAILURE_STATUSES = [
  'missing-dir', 'gate-failed', 'invalid', 'pack-incomplete',
  'test-failed', 'publish-failed', 'publish-corrupted', 'version-drift', 'order-blocked',
]

/** 「已提交但 registry 还没转正」：既不是失败，也绝不能算成功。
 *
 *  npm 11 的发布走 staged/processing 管线：`npm publish` 返回 0 之后，版本在 registry 上
 *  仍可能不可见十几分钟（实测 7–17 分钟）。旧实现只回读 5×3s，超时就打印「已发布」继续
 *  往下走 —— 2026-11-26 就有 4 个包因此被报成 published，实际永远卡在管线里没转正，
 *  而同版本重发会得到 409 `Cannot publish over previously staged version`。
 *  这类包必须显式暴露成 pending，让调用方去 npmjs.com 的 Staged Packages 审批或 bump 重发。 */
export const PENDING_STATUSES = ['publish-pending']

/** 把一次 `npm publish` 的失败输出归类：是「在 staged 管线里」还是真失败。 */
export function classifyPublishFailure(output) {
  return /previously staged version/i.test(String(output || '')) ? 'publish-pending' : 'publish-failed'
}

/** 汇总一批发布结果 → { done, summary, failed, pending, ok }。
 *
 *  ok 的语义是「这一批没有需要人处理的东西」：失败与 pending 都算不 ok。
 *  只把 FAILURE_STATUSES 当不 ok 是 2026-11-26 那次事故的直接原因——4 个包卡在
 *  npm 管线里被当成 published，门禁全绿却查不到版本。 */
export function summarizePublish(results) {
  const done = results.filter(Boolean)
  const summary = done.reduce((acc, item) => {
    acc[item.status] = (acc[item.status] || 0) + 1
    return acc
  }, {})
  const failed = done.filter((r) => FAILURE_STATUSES.includes(r.status))
  const pending = done.filter((r) => PENDING_STATUSES.includes(r.status))
  return { done, summary, failed, pending, ok: !failed.length && !pending.length }
}

/* ────────────────────────── 发现集与闸门（移植） ────────────────────────── */

/** 发布闸：验证器不管、但分发必需的项。返回错误串数组。
 *  （移植自 tools/capyclaw-plugin-release/lib/index.mjs publishGateErrors） */
export function publishGateErrors(pkg, srcDir) {
  const errors = []
  if (pkg.private === true) {
    errors.push('package.json 标记了 private: true——不能发布到 npm；确认它是否属于对外分发件')
  }
  if (!pkg.publishConfig?.access) {
    errors.push('缺少 publishConfig.access（作用域包默认 restricted，需显式 public）')
  }
  const enginesDsh = pkg.engines?.dsh
  if (typeof enginesDsh !== 'string' || !enginesDsh.trim()) {
    errors.push('缺少 engines.dsh（消费方无法判断兼容的 dsh 运行时版本）')
  }
  const patch = pkg.dsh?.bundle?.patch
  const patches = Array.isArray(patch) ? patch : patch ? [patch] : []
  /* dsh.member: true —— 只随套件分发的成员包（如各 workbench）。
   * 它们不向 profile 插入任何行，所以没有 bundle.patch 是**正确状态**；反过来，
   * 成员包若声明了补丁就会和套件重复声明同一行，把卸载守卫焊死。
   * 与 C/tools/capyclaw-plugin-release 的判定必须逐字一致（parity 闸会比对）。 */
  if (pkg.dsh?.member === true) {
    if (patches.length) {
      errors.push('dsh.member: true 的成员包不应声明 dsh.bundle.patch（会与套件重复声明同一行）')
    }
  } else if (!patches.length) {
    errors.push('缺少 dsh.bundle.patch（dsh 不会把这个包当作 profile 层加载）')
  }
  for (const rel of patches) {
    if (!fs.existsSync(path.join(srcDir, rel))) errors.push(`dsh.bundle.patch 指向的文件不存在: ${rel}`)
  }
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = pkg[field]
    if (!deps || typeof deps !== 'object') continue
    for (const [name, range] of Object.entries(deps)) {
      if (/^(link|file):/.test(String(range))) {
        errors.push(`${field}.${name} 是源码树本地路径（${range}）——分发件必须走版本范围`)
      }
    }
  }
  return errors
}

/** 库发布闸：插件闸管不了的分发必需项。返回错误串数组。（移植自 publish-to-npm.mjs） */
export function libraryGateErrors(pkg) {
  const errors = []
  if (pkg.private === true) errors.push('package.json 标记了 private: true')
  if (pkg.name.startsWith('@') && !pkg.publishConfig?.access) {
    errors.push('缺少 publishConfig.access（作用域包默认 restricted，需显式 public）')
  }
  if (!pkg.license) errors.push('缺少 license 声明')
  if (!pkg.version) errors.push('缺少 version')
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = pkg[field]
    if (!deps || typeof deps !== 'object') continue
    for (const [name, range] of Object.entries(deps)) {
      if (/^(link|file):/.test(String(range))) {
        errors.push(`${field}.${name} 是源码树本地路径（${range}）——分发件必须走版本范围`)
      }
    }
  }
  return errors
}

/** 插件扫码根目录 + 包名形态。（移植自 plugin-release；发布闸用不到 suite 校验器注入） */
const PLUGIN_BASES = ['C/packages', 'B/official', 'A/projects']
const PUBLISHABLE_NAME = /^((@[\w.-]+\/)?dsh-[\w.-]+|@capyclaw\/[\w.-]+|capyclaw)$/

/** 找出 root 下所有**可发布**的插件目录（过得了发布闸的才算）。未就绪的落 lastSkipped。 */
export function discoverPlugins({ root, includeNotReady = false } = {}) {
  const out = []
  const skipped = []
  const seen = new Set()
  const visit = (dir) => {
    const pkgPath = path.join(dir, 'package.json')
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        const publishable = PUBLISHABLE_NAME.test(pkg.name || '')
          && (pkg.dsh?.bundle || pkg.dsh?.client || pkg.dsh?.suite || pkg.dsh?.member)
        if (publishable && !seen.has(pkg.name)) {
          seen.add(pkg.name)
          const reasons = publishGateErrors(pkg, dir)
          if (reasons.length) skipped.push({ dir, name: pkg.name, reasons })
          else out.push(dir)
        }
      } catch { /* 坏 package.json 由验证器报，不在这里中断扫描 */ }
    }
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (['node_modules', '.git', 'dist', 'archive', 'test'].includes(entry.name)) continue
      visit(path.join(dir, entry.name))
    }
  }
  for (const base of PLUGIN_BASES) {
    const dir = path.join(root, base)
    if (fs.existsSync(dir)) visit(dir)
  }
  out.sort()
  discoverPlugins.lastSkipped = skipped.sort((a, b) => a.name.localeCompare(b.name))
  return includeNotReady ? [...out, ...skipped.map((s) => s.dir)].sort() : out
}

export function pkgOf(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
}

/* ────────────────────────── npm 调用（每次调用一个 context） ────────────────────────── */

/** npm 直调（node npm-cli.js，不走 shell）：含空格的临时/用户目录不会被拆词。
 *
 *  为什么不能只看 process.execPath 旁边：宿主可能是 Electron（DeepSeek Harness.exe），
 *  其旁没有 node_modules/npm。旧实现此时回退 `spawn('npm', …, {shell:true})`，
 *  而 Windows 的 cmd.exe 把 `^` 当转义符吃掉——`gateway@^0.1.0` 变成 `gateway@0.1.0`，
 *  npm view 精确版查无 → E404，顺序闸误判「依赖不可解析」。所以必须稳健定位 npm-cli.js，
 *  始终走 node 直调（无 shell），让 ^ / & 等范围字符原样传给 npm。 */
function resolveNpmCli() {
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  /* npm 自身运行时注入的 cli 路径（若本进程恰由 npm 拉起）。 */
  if (process.env.npm_execpath) candidates.push(process.env.npm_execpath)
  /* 沿 PATH 找 npm  shim（npm.cmd / npm），其同目录的 node_modules/npm 即 npm 安装处。 */
  const shimNames = process.platform === 'win32' ? ['npm.cmd', 'npm.exe', 'npm'] : ['npm']
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    for (const shim of shimNames) {
      try {
        if (fs.existsSync(path.join(dir, shim))) {
          candidates.push(path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'))
          break
        }
      } catch { /* 不可读目录跳过 */ }
    }
  }
  for (const candidate of candidates) {
    try { if (candidate && fs.existsSync(candidate)) return candidate } catch { /* ignore */ }
  }
  return null
}
const NPM_CLI = resolveNpmCli()

/** 异步 spawn + 收集 stdout/stderr，resolve 与 spawnSync 同形的结果
 *  （{ status, signal, stdout, stderr, error? }，stdout/stderr 恒为 utf8 字符串）。
 *  子进程运行期间事件循环不被阻塞——健康探活/聊天流/插件页照常响应。
 *  spawn 同步抛错或 child 'error' 事件都不 reject：与 spawnSync 一样返回
 *  status: null + error，调用方统一按 status !== 0 判失败，错误文案不变。
 *  options.timeout（若传入）与 spawnSync 等价：到点 kill 子进程，返回 ETIMEDOUT；
 *  现有调用点都不传 timeout，不引入新行为。 */
function spawnCapture(command, args, options = {}) {
  const { timeout, killSignal = 'SIGTERM', encoding, ...spawnOptions } = options
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let timer = null
    let child = null
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...spawnOptions })
    } catch (error) {
      /* 先构造结果再 finish：finish 会立刻 resolve Promise，后赋值就丢了。 */
      finish({ status: null, signal: null, stdout, stderr, error })
      return
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      finish({ status: null, signal: null, stdout, stderr, error })
    })
    /* 'close' 在 stdio 流结束后才触发，此时 stdout/stderr 已收集完整。 */
    child.on('close', (code, signal) => {
      if (timedOut) {
        const error = Object.assign(new Error(`spawn ${command} ETIMEDOUT`), { code: 'ETIMEDOUT' })
        finish({ status: null, signal: signal || killSignal, stdout, stderr, error })
        return
      }
      finish({ status: code, signal, stdout, stderr })
    })
    if (typeof timeout === 'number' && timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true
        try { child.kill(killSignal) } catch { /* 已经退出 */ }
      }, timeout)
    }
  })
}

/** 异步 npm 直调：返回 Promise，结果与 spawnSync 同形（status/stdout/stderr/error）。 */
export async function rawNpmRun(args, options = {}) {
  if (fs.existsSync(NPM_CLI)) {
    return spawnCapture(process.execPath, [NPM_CLI, ...args], options)
  }
  return spawnCapture('npm', args, { shell: process.platform === 'win32', ...options })
}

function createNpmContext() {
  /** npm view 结果缓存：同一次运行里同一 specifier 只查一次。
   *  缓存的是 Promise：并发调用共享同一次查询，语义与同步版一致。 */
  const viewCache = new Map()
  const npmView = (spec, field) => {
    const key = `${spec}|${field}`
    if (!viewCache.has(key)) viewCache.set(key, rawNpmRun(['view', spec, field]))
    return viewCache.get(key)
  }
  const alreadyPublished = async (name, version) => {
    const r = await npmView(`${name}@${version}`, 'version')
    if (r.status !== 0) return false
    return String(r.stdout).trim() === version
  }
  /** registry 上已发布 tarball 的 sha1（拿不到返回 null，网络闪断降级为警告）。 */
  const npmShasumOf = async (name, version) => {
    const r = await npmView(`${name}@${version}`, 'dist.shasum')
    if (r.status !== 0) return null
    return String(r.stdout).trim() || null
  }
  /** 本地 npm pack 产物的 sha1（npm pack 确定性：同内容同哈希）。结果按目录缓存。 */
  const localShasumCache = new Map()
  const localShasumOf = async (dir) => {
    if (localShasumCache.has(dir)) return localShasumCache.get(dir)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-sha-'))
    try {
      const pack = await rawNpmRun(['pack', '--pack-destination', tmp], { cwd: dir })
      if (pack.status !== 0) return null
      const tgz = path.join(tmp, String(pack.stdout).trim().split(/\r?\n/).pop())
      const sha = crypto.createHash('sha1').update(fs.readFileSync(tgz)).digest('hex')
      localShasumCache.set(dir, sha)
      return sha
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }
  return { rawNpmRun, npmView, alreadyPublished, npmShasumOf, localShasumOf }
}

/** 发布顺序闸：待发包的 @capyclaw 依赖闭包，每一项必须 registry 可解析或在同批发布。
 *  拦截「只发 suite 不发依赖」这类顺序手滑（发布成功 ≠ 用户能装上）。
 *
 *  自包含例外：列在 bundledDependencies 里的依赖**已经实体在 tarball 内**，
 *  安装时 npm/pnpm 用包内副本、根本不会去 registry 解析。这类依赖不该被本闸拦下
 *  ——否则「全自包含」的包反而会因为成员尚未上架而发不出去。 */
export async function orderGate(pkg, localMap, batch, npm) {
  const errors = []
  const warnings = []
  const bundled = new Set([
    ...(Array.isArray(pkg.bundledDependencies) ? pkg.bundledDependencies : []),
    ...(Array.isArray(pkg.bundleDependencies) ? pkg.bundleDependencies : []),
  ])
  const seen = new Set([pkg.name])
  const queue = [pkg]
  while (queue.length) {
    const cur = queue.shift()
    const deps = { ...(cur.dependencies || {}), ...(cur.peerDependencies || {}), ...(cur.optionalDependencies || {}) }
    for (const [name, range] of Object.entries(deps)) {
      if (!name.startsWith('@capyclaw/') || seen.has(name)) continue
      seen.add(name)
      const local = localMap.get(name)
      if (local) queue.push(local.pkg) /* 闭包继续沿本仓包展开 */
      /* 已随包携带：安装侧不查 registry，无需顺序约束。 */
      if (bundled.has(name)) continue
      const resolvable = await npm.npmView(`${name}@${range}`, 'version')
      if (resolvable.status === 0) continue /* ① registry 已可解析 */
      if (batch.has(name)) {
        warnings.push(`${name}@${range} registry 暂不可解析，依赖同批发布（确认批次包含它）`)
      } else {
        errors.push(`${name}@${range} 在 registry 上不可解析，且不在本次发布批次——先发布 ${name}（或加入批次），否则用户安装本包会 404/ETARGET`)
      }
    }
  }
  return { errors, warnings }
}

/** 密钥/本机信息扫描模式：打包产物里出现任何一种都拒绝发布。
 *  （移植自原 scripts/verify-publishable.mjs 的 tarball 逐文件扫描。
 *  认证令牌字段的模式用拼接构造，注释里也不写整串，
 *  否则扫描器会把自己的源码当成泄漏（自噬假阳性）。） */
const AUTH_TOKEN_RE = new RegExp('_auth' + 'Token', 'i')
/* 凭据形态：任何文件（含随包携带的第三方依赖）里出现都拒绝——泄漏的令牌不分出处。 */
const SECRET_PATTERNS = [
  [/sk-[A-Za-z0-9]{20,}/, 'API key 形态（sk-…）'],
  [/npm_[A-Za-z0-9]{20,}/, 'npm token 形态（npm_…）'],
  [AUTH_TOKEN_RE, 'npmrc 认证令牌字段'],
]
/* 本机绝对路径形态：只查包自身的代码/配置。随包实体化的公共第三方依赖
 * （node_modules 下，本就发布在 npm 上）携带的是示例/CI 路径（如 Playwright
 * coreBundle 里的 CI 用户家目录、@types/node JSDoc 里的示例用户目录），属良性内容，
 * 不是发布者本机信息泄漏——对它们跳过路径形态，避免误报阻断正常发布。
 * （本注释刻意不写整串示例路径，防扫描器自噬假阳性，见 AUTH_TOKEN_RE 处说明。） */
const LOCAL_PATH_PATTERNS = [
  [/[A-Za-z]:\\Users\\/i, '本机绝对路径（盘符:\\Users\\）'],
  [/\/(home|Users)\/[A-Za-z0-9._-]+\//, '本机绝对路径（/home/ / /Users/）'],
]

/** 扫描目录内全部文本文件，返回命中的密钥/本机信息描述串。
 *  node_modules 内的第三方文件只查凭据形态，不查本机路径形态（见 LOCAL_PATH_PATTERNS 注释）。 */
export function scanDirForSecrets(root) {
  const hits = []
  const walk = (dir) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) { walk(file); continue }
      let text = null
      try { text = fs.readFileSync(file, 'utf8') } catch { continue } /* 二进制/不可读跳过 */
      const rel = path.relative(root, file)
      const vendored = rel.split(path.sep).includes('node_modules')
      const patterns = vendored ? SECRET_PATTERNS : [...SECRET_PATTERNS, ...LOCAL_PATH_PATTERNS]
      for (const [pattern, label] of patterns) {
        if (pattern.test(text)) hits.push(`${rel}: ${label}`)
      }
    }
  }
  walk(root)
  return [...new Set(hits)]
}

/** 轻量 pack 闸：① npm pack --dry-run 断言分发必需文件真的会进包；
 *  ② 真实 pack + 解包 + 逐文件扫密钥/本机信息（凭据绝不上 npm）。
 *  （顶替原 verify-publishable 的核心断言；干净目录安装级检查不在这里重复。） */
export async function packGateErrors(pkg, dir, npm) {
  const mustHave = ['package.json']
  if (pkg.main) mustHave.push(String(pkg.main).replace(/^\.\//, ''))
  const patch = pkg.dsh?.bundle?.patch
  for (const rel of Array.isArray(patch) ? patch : patch ? [patch] : []) {
    mustHave.push(String(rel).replace(/^\.\//, ''))
  }
  if (pkg.dsh?.client) {
    /* client 入口以 exports['./client'] 为准（各插件布局不一：client/client.js、
     * 根 client.js、lib/client.js 都有），不能硬编码 client/client.js。 */
    const clientEntry = pkg.exports?.['./client']
    mustHave.push(clientEntry ? String(clientEntry).replace(/^\.\//, '') : 'client/client.js')
  }
  if (pkg.dsh?.suite) mustHave.push(String(pkg.dsh.suite).replace(/^\.\//, ''))
  const r = await npm.rawNpmRun(['pack', '--dry-run', '--json'], { cwd: dir })
  if (r.status !== 0) return [`npm pack --dry-run 失败: ${String(r.stderr || r.stdout || '').trim().slice(0, 200)}`]
  let packed = []
  try {
    const parsed = JSON.parse(String(r.stdout))
    packed = (Array.isArray(parsed) ? parsed[0]?.files : parsed?.files)?.map((f) => f.path) || []
  } catch {
    return ['npm pack --dry-run 输出不可解析']
  }
  const errors = mustHave.filter((f) => !packed.includes(f)).map((f) => `分发必需文件未进包: ${f}`)

  /* 真实 pack + 解包 + 密钥扫描：发布产物里不该有任何凭据/本机信息。 */
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-scan-'))
  try {
    const pack = await npm.rawNpmRun(['pack', '--pack-destination', tmp], { cwd: dir })
    if (pack.status !== 0) return [...errors, 'npm pack 失败（无法做密钥扫描）']
    const tgz = String(pack.stdout).trim().split(/\r?\n/).pop()
    const extract = await spawnCapture('tar', ['-xzf', tgz, '-C', tmp], { cwd: tmp })
    if (extract.status !== 0) return [...errors, 'tarball 解包失败（无法做密钥扫描）']
    const extracted = path.join(tmp, 'package')
    if (fs.existsSync(extracted)) {
      for (const hit of scanDirForSecrets(extracted)) errors.push(`密钥/本机信息进包: ${hit}`)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  return errors
}

/** 发布预检：npm 凭据状态（ambient：宿主已登录或 NODE_AUTH_TOKEN）。 */
export async function npmWhoami() {
  const r = await rawNpmRun(['whoami'])
  if (r.status !== 0) {
    return { ok: false, hint: 'npm whoami 失败——在宿主机 npm login，或设置 NODE_AUTH_TOKEN' }
  }
  return { ok: true, user: String(r.stdout).trim() }
}

/* ────────────────────────── 自包含发布目录 ────────────────────────── */

/** 真 suite = dsh.suite 清单里有「成员」（path 不是 '.' 的自条目）。
 *  公共插件也带 dsh-suite.json，但只有自己的自条目，不属于这种情况。 */
function isRealSuite(dir, pkg) {
  const rel = pkg.dsh?.suite
  if (!rel) return false
  const file = path.join(dir, String(rel))
  if (!fs.existsSync(file)) return false
  try {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Object.values(manifest.packages || {}).some((entry) => entry?.path && entry.path !== '.' && entry.path !== './')
  } catch {
    return false
  }
}

/** 在自包含拼装产物里找同名同版本的 suite。
 *  现行 assemble 输出在 A/artifacts/suites/<bridge>/package；
 *  兼容历史位置 dist/suites/<bridge>/package。 */
function findAssembledSuite(root, name, version) {
  const suitesDirs = [
    path.join(root, 'A', 'artifacts', 'suites'),
    path.join(root, 'dist', 'suites'),
  ]
  for (const suitesDir of suitesDirs) {
    if (!fs.existsSync(suitesDir)) continue
    let entries = []
    try { entries = fs.readdirSync(suitesDir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const candidate = path.join(suitesDir, entry.name, 'package')
      const pkgFile = path.join(candidate, 'package.json')
      if (!fs.existsSync(pkgFile)) continue
      try {
        const p = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
        if (p.name === name && p.version === version) return candidate
      } catch { /* 坏包跳过 */ }
    }
  }
  return null
}

/**
 * 解析「真正要发布的那份内容」。
 *
 * 为什么不能直接发源码树：`npm publish` 会剥离 node_modules，只有
 * package.json 的 bundledDependencies 列出的依赖才进 tarball。源码树里既没有
 * node_modules，也没有 bundledDependencies，发出去的必然是瘦包——用户安装时
 * 还得回 registry 逐个解析依赖（2.4.x 时代的实际行为）。
 *
 * 两类包分别处理：
 *   - 真 suite：改用 C 段拼装产物（dsh-suite.json 已改写成 ./node_modules/…，
 *     成员与闭包都在包内，bundledDependencies 已写好）。找不到就报错，不静默降级。
 *   - 其它包：临时 staging（按 files 白名单）+ 实体化依赖闭包 + 写 bundledDependencies。
 *
 * @returns {{publishDir:string, cleanup:()=>void, mode:string, bundled?:string[]}|{error:string}}
 */
export function preparePublishDir(dir, root, pkg) {
  if (isRealSuite(dir, pkg)) {
    const assembled = findAssembledSuite(root, pkg.name, pkg.version)
    if (!assembled) {
      return {
        error: `找不到自包含拼装产物：${pkg.name}@${pkg.version} 不在 A/artifacts/suites/*/package（或 dist/suites）里。`
          + '先跑 npm run assemble，否则发出去的 suite 里没有成员，安装后要回 registry 拉取。',
      }
    }
    return { publishDir: assembled, cleanup: () => {}, mode: 'assembled-suite' }
  }

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-selfcontained-'))
  try {
    stagePlugin({ srcDir: dir, destDir: staging, keepNodeModules: false })
    const result = makeSelfContained({ stagingDir: staging, root })
    return {
      publishDir: staging,
      cleanup: () => fs.rmSync(staging, { recursive: true, force: true }),
      mode: 'staged-self-contained',
      bundled: result.bundled,
    }
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true })
    return { error: `自包含 staging 失败: ${error.message}` }
  }
}

/* ────────────────────────── 主流程（移植） ────────────────────────── */

/** 单包发布流程（插件与库共用）。返回结果记录。 */
async function publishOne(dir, { kind, localMap, batch, only, tag, skipTests, dryRun, npm, log, root }) {
  const pkg = pkgOf(dir)
  const label = `${pkg.name}@${pkg.version}`
  if (only && pkg.name !== only) return null

  const gate = kind === 'lib' ? libraryGateErrors(pkg) : publishGateErrors(pkg, dir)
  if (gate.length) {
    log(`✗ ${label} — 发布闸未过`)
    for (const item of gate) log(`    - ${item}`)
    return { label, status: 'gate-failed', detail: gate }
  }

  if (kind === 'plugin') {
    const validation = await validatePlugin(dir)
    if (!validation.valid) {
      log(`✗ ${label} — 插件校验未过`)
      for (const item of validation.errors) log(`    - [${item.rule}] ${item.message}`)
      return { label, status: 'invalid', detail: validation.errors.map((e) => e.message) }
    }
  }

  if (await npm.alreadyPublished(pkg.name, pkg.version)) {
    /* 同版本漂移闸：拒绝「改了内容但没 bump 版本」。
     *
     * 比较的两边必须是**同一份东西**：registry 上的 tarball，与本地真正会发出去的那份
     * （preparePublishDir 的产物：suite=拼装产物，插件=staging+实体化依赖闭包）。
     * 旧实现拿源码树 `npm pack` 的 sha1 去比 registry 自包含 tarball 的 sha1——两者天然
     * 不同（源码树是瘦包，发布件内置 node_modules），于是每个刚发布成功的包都被判成
     * drift：2026-11-26 复核时 54 个包全被误报，preview 直接 ok:false，整条发布链路被
     * 自己的闸挡住。 */
    const remoteSha = await npm.npmShasumOf(pkg.name, pkg.version)
    let localSha = null
    if (remoteSha) {
      const probe = preparePublishDir(dir, root, pkg)
      if (probe.error) {
        log(`! ${label} — 无法准备自包含产物，跳过漂移对比：${probe.error}`)
      } else {
        try { localSha = await npm.localShasumOf(probe.publishDir) } finally { probe.cleanup() }
      }
    }
    if (remoteSha && localSha && remoteSha !== localSha) {
      log(`✗ ${label} — 同版本内容漂移：registry ${remoteSha.slice(0, 8)} ≠ 本地自包含产物 ${localSha.slice(0, 8)}`)
      log('    npm 不允许同版本重发，请 bump 版本后再发布')
      return { label, status: 'version-drift', detail: `shasum ${localSha} != ${remoteSha}` }
    }
    if (!remoteSha) log(`! ${label} — 无法获取 registry shasum（网络？），跳过漂移对比`)
    log(`· ${label} — registry 上已存在，跳过`)
    return { label, status: 'skipped-exists' }
  }

  /* 自包含产物：npm/pnpm 会剥离 node_modules，必须发布「依赖已实体化且写进
   * bundledDependencies」的那一份，否则装出来是瘦包、要回 registry 拉依赖。 */
  const prepared = preparePublishDir(dir, root, pkg)
  if (prepared.error) {
    log(`✗ ${label} — 无法准备自包含产物`)
    log(`    - ${prepared.error}`)
    return { label, status: 'pack-incomplete', detail: [prepared.error] }
  }

  try {
    /* pack 闸只对「真要发布」的包跑（真实 pack + 解包扫描很重，已发布的包由漂移闸把关）。
     * 校验对象是自包含产物——那才是真正上 registry 的内容。 */
    if (kind === 'plugin') {
      const packErrors = await packGateErrors(pkg, prepared.publishDir, npm)
      if (packErrors.length) {
        log(`✗ ${label} — pack 闸未过`)
        for (const item of packErrors) log(`    - ${item}`)
        return { label, status: 'pack-incomplete', detail: packErrors }
      }
    }

    /* 发布顺序闸（发布成功 ≠ 用户能装上）：依赖闭包须 registry 可解析或同批发布。
     * 用**自包含产物**的清单判定：bundledDependencies 在源码树里没有，
     * 只有 staging/拼装产物里才有，拿错清单会把已随包携带的依赖误判成必须上架。 */
    const order = await orderGate(pkgOf(prepared.publishDir), localMap, batch, npm)
    if (order.errors.length) {
      log(`✗ ${label} — 发布顺序闸未过（发布后用户 npm install 会失败）`)
      for (const item of order.errors) log(`    - ${item}`)
      return { label, status: 'order-blocked', detail: order.errors }
    }
    for (const w of order.warnings) log(`! ${label} — ${w}`)

    if (!skipTests && pkg.scripts?.test) {
      const t = await npm.rawNpmRun(['test'], { cwd: dir })
      if (t.status !== 0) {
        log(`✗ ${label} — npm test 失败，跳过发布`)
        return { label, status: 'test-failed', detail: (t.stdout || '') + (t.stderr || '') }
      }
    }

    if (dryRun) {
      log(`→ ${label} — 待发布（dry run，自包含产物=${prepared.mode}${prepared.bundled ? `，内置 ${prepared.bundled.length} 个依赖` : ''}${tag !== 'latest' ? `，dist-tag=${tag}` : ''}）`)
      return { label, status: 'would-publish' }
    }

    const access = pkg.publishConfig?.access || 'public'
    const expectedSha = await npm.localShasumOf(prepared.publishDir)
    const pub = await npm.rawNpmRun(['publish', '--access', access, '--tag', tag], { cwd: prepared.publishDir })
    if (pub.status !== 0) {
      const output = `${pub.stdout || ''}${pub.stderr || ''}`
      /* 409 previously staged：同版本已经在 npm 的 staged 管线里，内容已被接收但没转正。
       * 这不是「发布失败」，也不是「发布成功」——报 pending 让调用方去处理。 */
      const classified = classifyPublishFailure(output)
      if (classified === 'publish-pending') {
        log(`… ${label} — 该版本已在 npm staged 管线中（409 previously staged），等待转正或 bump 重发`)
        return { label, status: classified, detail: output.trim().slice(0, 500) }
      }
      log(`✗ ${label} — npm publish 失败`)
      log(output.trim().slice(0, 500))
      return { label, status: classified, detail: output }
    }
    /* 发布后复核：registry 收到的 tarball 必须与本地 pack 逐字节一致（shasum）。
     * npm 11 会先把新版本放进 staged/processing 管线，registry 上可见可能延迟十几分钟
     * （实测 7–17 分钟）。旧实现只回读 5×3s，超时就打印「已发布」——那正是 2026-11-26
     * 四个包「报成功但查不到」的成因。现在等到真正可见为止；等不到就报 pending，
     * 绝不谎报成功。超时可用 DSH_PUBLISHER_VISIBILITY_TIMEOUT_MS 覆盖。 */
    const timeoutMs = Number(process.env.DSH_PUBLISHER_VISIBILITY_TIMEOUT_MS || 20 * 60 * 1000)
    const deadline = Date.now() + timeoutMs
    let remoteSha = null
    let waited = 0
    while (!remoteSha && Date.now() < deadline) {
      remoteSha = await npm.npmShasumOf(pkg.name, pkg.version)
      if (remoteSha) break
      /* publishOne 是 async：用 await 睡，别用 Atomics.wait 同步钉住宿主事件循环。 */
      await new Promise((resolve) => { setTimeout(resolve, 15000) })
      waited += 15
      if (waited % 60 === 0) log(`… ${label} — 等待 registry 转正（已 ${waited}s）`)
    }
    if (!remoteSha) {
      log(`… ${label} — 已提交，但 ${Math.round(timeoutMs / 60000)} 分钟内 registry 仍不可见：npm staged 管线未转正`)
      log('    同版本不可重发（409 previously staged）；去 npmjs.com 的 Staged Packages 审批，或 bump 补丁号重发')
      return { label, status: 'publish-pending', detail: `registry 在 ${timeoutMs}ms 内不可见` }
    }
    if (expectedSha && remoteSha !== expectedSha) {
      log(`✗ ${label} — 发布后复核失败：registry ${remoteSha.slice(0, 8)} ≠ 本地 ${expectedSha.slice(0, 8)}（registry 可能收到脏产物，bump 后重发）`)
      return { label, status: 'publish-corrupted', detail: `shasum ${remoteSha} != ${expectedSha}` }
    }
    log(`✓ ${label} — 已发布（自包含产物=${prepared.mode}${tag !== 'latest' ? `，dist-tag=${tag}` : ''}）`)
    return { label, status: 'published' }
  } finally {
    prepared.cleanup()
  }
}

/** 解析工作区 root：参数 → DSH_PUBLISHER_ROOT。 */
export function resolveRoot(root) {
  const resolved = root || process.env.DSH_PUBLISHER_ROOT
  if (!resolved) return { error: '缺少工作区路径：传工具参数 root，或设置 DSH_PUBLISHER_ROOT' }
  const abs = path.resolve(resolved)
  if (!fs.existsSync(path.join(abs, 'package.json'))) return { error: `不是插件工程工作区（缺 package.json）: ${abs}` }
  return { root: abs }
}

/** 统一发布主流程：发现集 → 批次 → 先库后插件逐包过闸 →（dryRun ? 预演 : 真发布）。 */
export async function runPublish(options = {}) {
  const {
    only, tag = 'latest', skipTests = false, dryRun = true, libs, log = console.log,
  } = options
  const rootRes = resolveRoot(options.root)
  if (rootRes.error) return { ok: false, error: rootRes.error }
  const root = rootRes.root

  const supportLibs = Array.isArray(libs) && libs.length ? libs : DEFAULT_SUPPORT_LIBS
  const npm = createNpmContext()

  const results = []
  const libDirs = supportLibs.map((rel) => path.join(root, rel))
  for (const dir of libDirs) {
    if (!fs.existsSync(path.join(dir, 'package.json'))) {
      results.push({ label: dir, status: 'missing-dir', detail: [`支撑库目录缺失: ${dir}`] })
    }
  }
  const pluginDirs = discoverPlugins({ root })
  const usableLibDirs = libDirs.filter((dir) => fs.existsSync(path.join(dir, 'package.json')))
  if (!usableLibDirs.length && !pluginDirs.length) {
    return { ok: false, root, error: '没有可发布的包（全部被发布闸拦下）', results, summary: {} }
  }

  log(`模式: ${dryRun ? 'DRY RUN（execute 才会真正发布）' : '执行发布'}${tag !== 'latest' ? `，dist-tag=${tag}` : ''}`)
  log(`候选: ${usableLibDirs.length} 个支撑库 + ${pluginDirs.length} 个插件\n`)

  /* 本次发布批次 = 候选中 registry 上尚不存在同名版本的包（顺序闸据此放行同批依赖）。 */
  const localMap = new Map()
  for (const dir of [...usableLibDirs, ...pluginDirs]) {
    const pkg = pkgOf(dir)
    localMap.set(pkg.name, { pkg, dir })
  }
  /* alreadyPublished 是异步的：filter 回调里不能 await，改逐包顺序判定
   * （npm view 缓存保证同一 specifier 只查一次，语义与原 filter 链一致）。 */
  const batch = new Set()
  for (const dir of [...usableLibDirs, ...pluginDirs]) {
    const pkg = pkgOf(dir)
    if (only && pkg.name !== only) continue
    if (!(await npm.alreadyPublished(pkg.name, pkg.version))) batch.add(pkg.name)
  }

  const shared = { localMap, batch, only, tag, skipTests, dryRun, npm, log, root }
  // 先库后插件：plugin-kit 等支撑库必须先上 registry，插件发布时依赖才可解析
  for (const dir of usableLibDirs) results.push(await publishOne(dir, { kind: 'lib', ...shared }))
  for (const dir of pluginDirs) results.push(await publishOne(dir, { kind: 'plugin', ...shared }))

  const { done, summary, pending, ok } = summarizePublish(results)
  log(`\n汇总: ${JSON.stringify(summary)}`)
  /* pending 不算「失败」，但也绝不算「通过」：这类包已提交、registry 还没转正
   * （见 PENDING_STATUSES 注释）。ok=false 让调用方必须去看一眼，
   * 而不是像 2026-11-26 那样「全绿但 npm 上查不到」。 */
  if (pending.length) log(`⚠ ${pending.length} 个包仍在 npm staged 管线里待转正：${pending.map((r) => r.label).join(', ')}`)
  return { ok, root, results: done, summary, pending: pending.map((r) => r.label) }
}

/** 契约探针实现。 */
export function capabilities() {
  return {
    contractVersion: '1.0.0',
    tools: ['publisher_whoami', 'publisher_preview', 'publisher_execute', 'publisher_capabilities'],
    defaults: { port: 39700, tag: 'latest' },
  }
}
