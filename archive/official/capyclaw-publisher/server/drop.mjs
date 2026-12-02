/**
 * 拖拽发布引擎：压缩包 → 解包目录 → 版本规划 → npm publish。
 *
 * 与 impl.mjs 的分工：impl.mjs 面向「仓库工作区」，按发现集批量发布，负责闸门/顺序/漂移；
 * 这里面向「一个从浏览器拖进来的包」，只有一条路径：预检 → 定版本 → 发布 → 复核。
 * 复数实现（release CLI）不重复：发布闸、密钥扫描直接复用 impl.mjs 的导出。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

import { publishGateErrors } from './impl.mjs'
import { inspectArchive, materialize, storeRoot, unpack } from './archive.mjs'

export const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
export const MAX_ENTRIES = 4096

const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/* 密钥扫描：只扫「作者自己的文件」，跳过 node_modules 与 .git。
 * dist 产物里带着 139 个第三方包，扫它们既慢又会把别人的测试夹具当成本包泄漏。 */
const SECRET_PATTERNS = [
  [/sk-[A-Za-z0-9]{20,}/, 'API key 形态（sk-…）'],
  [/npm_[A-Za-z0-9]{20,}/, 'npm token 形态（npm_…）'],
  [new RegExp('_auth' + 'Token', 'i'), 'npmrc 认证令牌字段'],
  [/[A-Za-z]:\\Users\\/i, '本机绝对路径（盘符 \\Users\\）'],
  [/\/(home|Users)\/[A-Za-z0-9._-]+\//, '本机绝对路径（/home/ 或 /Users/）'],
]

/**
 * 跑一次 npm（异步）；优先用当前 Node 自带的 npm-cli.js，找不到再退回 PATH 上的 npm。
 *
 * 必须是异步的：npm 一次调用要几百毫秒起步，网络差时能挂十几秒。用 spawnSync 会把宿主
 * 整个事件循环钉住——插件页、聊天流、健康探活全部一起卡死。超时会杀掉子进程，返回
 * status -2，调用方按普通失败处理。
 */
export function npmRun(args, options = {}) {
  const { timeout = 180000, cwd, env } = options
  const command = fs.existsSync(NPM_CLI)
    ? { file: process.execPath, args: [NPM_CLI, ...args], shell: false }
    : { file: 'npm', args, shell: process.platform === 'win32' }

  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer = null
    let child = null

    const finish = (status) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({ status, stdout, stderr })
    }

    try {
      child = spawn(command.file, command.args, {
        cwd,
        env: { ...process.env, ...env },
        shell: command.shell,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      /* 先赋值再 finish：finish 会立刻 resolve Promise，后赋值 stderr 就丢了。 */
      stderr = messageOf(error)
      finish(-1)
      return
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      stderr += messageOf(error)
      finish(-1)
    })
    child.on('close', (code) => finish(typeof code === 'number' ? code : -1))

    timer = setTimeout(() => {
      stderr += `npm 调用超过 ${Math.round(timeout / 1000)}s，已终止。`
      try { child.kill() } catch { /* 已经退出 */ }
      finish(-2)
    }, timeout)
  })
}

/* 与 routes.mjs 的 messageOf 同形：spawn 同步抛错与 child 'error' 事件都要用它。 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

// ---------------------------------------------------------------------------
// 版本
// ---------------------------------------------------------------------------

/** 解析 x.y.z[-pre]；非严格语义版本返回 null（预发布段不比较，直接按需升 patch）。 */
export function parseVersion(value) {
  const match = SEMVER_RE.exec(String(value || '').trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  }
}

/** 只比较 x.y.z 三段；预发布段不参与（发布场景只需要「谁更新」）。 */
export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return 0
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1
  }
  return 0
}

/** 补丁位 +1 并丢掉预发布段：0.1.1 → 0.1.2，1.0.0-rc.1 → 1.0.1。 */
export function bumpPatch(version) {
  const parsed = parseVersion(version)
  if (!parsed) throw new Error(`无法递增版本：${version} 不是 x.y.z 形态。`)
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
}

export function maxVersion(versions) {
  let best = null
  for (const version of versions) {
    if (!parseVersion(version)) continue
    if (!best || compareVersions(version, best) > 0) best = version
  }
  return best
}

/**
 * 本次要发布的版本。
 *   first  —— npm 上还没有这个包：按包内版本直接发
 *   ahead  —— 包内版本已经比 npm 最新版更新：按包内版本发
 *   bump   —— 包内版本 ≤ npm 最新版（重复发布同一版本会被 npm 拒）：latest 的 patch + 1
 */
export function planVersion(manifestVersion, published) {
  const versions = Array.isArray(published?.versions) ? published.versions : []
  const latest = published?.latest || maxVersion(versions)
  if (versions.length === 0) return { mode: 'first', version: manifestVersion, latest: null }
  if (compareVersions(manifestVersion, latest) > 0) return { mode: 'ahead', version: manifestVersion, latest }
  return { mode: 'bump', version: bumpPatch(latest), latest }
}

/**
 * registry 版本查询缓存。
 *
 * 一次「拖入 → 预检 → 发布」会两次问 npm（prepare 里规划版本，publish 前重跑闸门），
 * 每次 `npm view` 在 Windows 上要 1–3 秒。缓存 15 秒既让第二次几乎瞬回，又短到
 * 不会把「刚发的版本」藏住；发布成功与失败都会主动失效该包。
 */
const PUBLISHED_TTL_MS = 15000
const publishedCache = new Map()

/** 清掉某个包（或全部）的版本缓存；发布前后各调一次。 */
export function forgetPublished(name) {
  if (name) publishedCache.delete(name)
  else publishedCache.clear()
}

/** 读 npm 上的版本集合；包不存在不算错误（第一次发布）。 */
export async function readPublished(name, { timeout = 60000, npm = npmRun, cacheTtlMs = PUBLISHED_TTL_MS } = {}) {
  const cached = publishedCache.get(name)
  if (cached && Date.now() - cached.at < cacheTtlMs) return cached.value

  const value = await queryPublished(name, { timeout, npm })
  if (value.ok) publishedCache.set(name, { at: Date.now(), value })
  return value
}

async function queryPublished(name, { timeout, npm }) {
  const result = await npm(['view', name, 'versions', 'dist-tags', '--json'], { timeout })
  if (result.status === 0) {
    try {
      const parsed = JSON.parse(String(result.stdout || '{}'))
      const versions = Array.isArray(parsed?.versions)
        ? parsed.versions
        : parsed?.versions
          ? [parsed.versions]
          : []
      const latest = parsed?.['dist-tags']?.latest || null
      return { ok: true, found: true, versions, latest }
    } catch {
      return { ok: false, found: false, versions: [], latest: null, message: 'npm view 输出不可解析。' }
    }
  }
  const stderr = String(result.stderr || result.stdout || '')
  if (/E404|404 Not Found|is not in this registry/i.test(stderr)) {
    return { ok: true, found: false, versions: [], latest: null }
  }
  return { ok: false, found: false, versions: [], latest: null, message: firstLine(stderr) }
}

// ---------------------------------------------------------------------------
// staging
// ---------------------------------------------------------------------------

/** 上传字节 → 解包 → 落到本机 staging，返回包目录与事实。 */
export async function stageUpload(buffer, filename) {
  const entries = unpack(buffer, filename)
  if (entries.length === 0) throw new Error('压缩包里没有任何文件。')
  if (entries.length > MAX_ENTRIES) {
    throw new Error(`压缩包里的文件太多（${entries.length} 个），上限 ${MAX_ENTRIES}。`)
  }
  const fact = inspectArchive(entries)
  const dir = await materialize(entries, fact.dir)
  try {
    /* package.json 能解析、能读出来，才算一次成功的 prepare；
     * 读失败就地回收，否则 staging 会变成一个没人认领的目录。 */
    return { dir, entries, manifest: readManifest(dir), name: fact.name }
  } catch (error) {
    cleanupStage({ dir })
    throw error
  }
}

export function readManifest(dir) {
  const file = path.join(dir, 'package.json')
  if (!fs.existsSync(file)) throw new Error('解包后找不到 package.json。')
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** 读 staging 目录的事实与预检结果（不改文件）。 */
export async function previewStage(stage, { npm = npmRun, cacheTtlMs } = {}) {
  const pkg = readManifest(stage.dir)
  const published = await readPublished(pkg.name, cacheTtlMs === undefined ? { npm } : { npm, cacheTtlMs })
  if (!published.ok) {
    return {
      ok: false,
      error: 'registry-unreachable',
      message: `读不到 npm 上 ${pkg.name} 的版本：${published.message || '未知错误'}`,
    }
  }

  const plan = planVersion(String(pkg.version || ''), published)
  const blocking = publishGateErrors(pkg, stage.dir)
  const warnings = []

  if (plan.mode === 'bump') {
    warnings.push(`包内版本 ${pkg.version} 与 npm 最新版相同或更旧，本次按 ${plan.version} 发布（patch +1）。`)
  }
  if (compareVersions(plan.version, published.latest || '0.0.0') <= 0 && plan.mode !== 'first') {
    blocking.push(`目标版本 ${plan.version} 不高于 npm 最新版 ${published.latest}，npm 会拒绝重复发布。`)
  }
  const hasNodeModules = fs.existsSync(path.join(stage.dir, 'node_modules'))
  if (!hasNodeModules && pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
    warnings.push('压缩包里没有 node_modules：发布后使用方安装时会从 registry 解析依赖（不是自包含产物）。')
  }
  for (const hit of scanOwnFiles(stage.dir)) blocking.push(`疑似密钥/本机信息：${hit}`)

  return {
    ok: true,
    token: stage.token,
    name: pkg.name,
    version: String(pkg.version || ''),
    plan,
    latest: published.latest || null,
    versions: published.versions.length,
    files: stage.entries.filter((entry) => !entry.dir).length,
    private: pkg.private === true,
    hasNodeModules,
    blocking,
    warnings,
    description: typeof pkg.description === 'string' ? pkg.description : '',
  }
}

/**
 * 落地并规划：浏览器一次拖拽 = 一次 prepare。
 * token 是后续 publish 的唯一句柄，客户端不需要知道本机路径。
 */
export async function prepareUpload({ token, buffer, filename }, { npm = npmRun, cacheTtlMs } = {}) {
  const stage = await stageUpload(buffer, filename)
  stage.token = token
  try {
    const preview = await previewStage(stage, cacheTtlMs === undefined ? { npm } : { npm, cacheTtlMs })
    return { stage, preview }
  } catch (error) {
    cleanupStage(stage)
    throw error
  }
}

/** 写回目标版本（只改 version 字段，保留其余字段与缩进风格）。 */
export function applyVersion(dir, version) {
  const pkg = readManifest(dir)
  pkg.version = version
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  return pkg
}

/**
 * 真发布：写版本 → npm publish → 回读 registry 复核。
 * 不可撤销，所以任何一步失败都原样带回 npm 的 stderr 尾巴。
 */
export async function publishStage(stage, {
  version, tag = 'latest', dryRun = false, npm = npmRun, verifyAttempts = 10, verifyDelayMs = 1500,
} = {}) {
  const pkg = applyVersion(stage.dir, version)
  forgetPublished(pkg.name)
  const args = ['publish', '--tag', tag, '--json']
  if (String(pkg.name).startsWith('@') || pkg.publishConfig?.access) args.push('--access', pkg.publishConfig?.access || 'public')
  if (dryRun) args.push('--dry-run')

  const startedAt = Date.now()
  const result = await npm(args, { cwd: stage.dir })
  if (result.status !== 0) {
    const raw = String(result.stderr || result.stdout || '')
    const friendly = friendlyNpmFailure(raw)
    return {
      ok: false,
      error: dryRun ? 'dry-run-failed' : (friendly?.error || 'publish-failed'),
      message: friendly?.message || firstLine(raw) || `npm publish 退出码 ${result.status}`,
      detail: tailLines(raw, 12),
      elapsedMs: Date.now() - startedAt,
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      name: pkg.name,
      version,
      tag,
      elapsedMs: Date.now() - startedAt,
    }
  }

  for (let attempt = 0; attempt < verifyAttempts; attempt += 1) {
    const check = await npm(['view', `${pkg.name}@${version}`, 'version'], { timeout: 30000 })
    /* 精确匹配：startsWith 会把 1.0.10 当成 1.0.1 回读成功（与 impl.mjs alreadyPublished 同形）。 */
    if (check.status === 0 && String(check.stdout).trim() === version) {
      forgetPublished(pkg.name)
      return {
        ok: true,
        name: pkg.name,
        version,
        tag,
        verified: true,
        url: `https://www.npmjs.com/package/${pkg.name}/v/${version}`,
        elapsedMs: Date.now() - startedAt,
      }
    }
    await delay(verifyDelayMs)
  }

  /*
   * npm 退出码 0 = registry 已经收下这个 tarball。回读只是「顺手复核」，
   * 节点同步慢时查不到并不代表发布失败——所以这里报成功 + 未核实，别吓用户。
   */
  forgetPublished(pkg.name)
  return {
    ok: true,
    name: pkg.name,
    version,
    tag,
    verified: false,
    url: `https://www.npmjs.com/package/${pkg.name}/v/${version}`,
    warning: `${pkg.name}@${version} 已提交发布，但 registry 暂时还查不到（同步通常要几十秒）。稍后用 npm view 复核即可。`,
    elapsedMs: Date.now() - startedAt,
  }
}

/**
 * 发布完成（成功或彻底失败）后回收 staging 目录。
 *
 * 包目录可能只是 staging 的子目录（压缩包里带一层 `pkg/` 时就是这样），
 * 所以这里删的是「staging 根下那一次上传」而不是包目录本身，否则时间戳目录会留下来。
 */
export function cleanupStage(stage) {
  const target = stage?.base || stageBaseOf(stage?.dir)
  if (!target) return
  try {
    fs.rmSync(target, { recursive: true, force: true })
  } catch { /* 回收失败不影响结论 */ }
}

/** 沿着 dir 往上找，直到父目录就是 staging 根；返回那一次上传的目录。 */
function stageBaseOf(dir) {
  if (!dir) return null
  const root = path.resolve(storeRoot())
  let current = path.resolve(dir)
  if (current !== root && !current.startsWith(root + path.sep)) return current
  while (current !== root && path.dirname(current) !== root) {
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return current === root ? null : current
}

/**
 * 回收「进程里已经没有记录」的 staging 目录。
 *
 * 崩溃或重启之后 stages 这张表是空的，磁盘上那些时间戳目录就再也没人认领，
 * 会一直堆在 %LOCALAPPDATA%\capyclaw-publisher\drop 里。这里按目录 mtime 判断年龄，
 * 只删超过 ttl 且不在 keep 列表里的。
 */
export async function sweepOrphans(keep = new Set(), ttlMs = 2 * 60 * 60 * 1000) {
  const root = path.resolve(storeRoot())
  const keepSet = new Set([...keep].map((item) => path.resolve(item)))
  let names
  try {
    names = await fs.promises.readdir(root)
  } catch {
    return 0
  }
  const cutoff = Date.now() - ttlMs
  let removed = 0
  for (const name of names) {
    const full = path.join(root, name)
    if (keepSet.has(full)) continue
    let stat
    try {
      stat = await fs.promises.stat(full)
    } catch {
      continue
    }
    if (stat.mtimeMs > cutoff) continue
    try {
      await fs.promises.rm(full, { recursive: true, force: true })
      removed += 1
    } catch { /* 删不掉就算了，下次再说 */ }
  }
  return removed
}

function scanOwnFiles(root) {
  const hits = []
  const skip = new Set(['node_modules', '.git'])
  const walk = (dir, depth) => {
    if (depth > 8) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (skip.has(entry.name)) continue
        walk(path.join(dir, entry.name), depth + 1)
        continue
      }
      const file = path.join(dir, entry.name)
      let text = null
      try { text = fs.readFileSync(file, 'utf8') } catch { continue }
      for (const [pattern, label] of SECRET_PATTERNS) {
        if (pattern.test(text)) hits.push(`${path.relative(root, file)}: ${label}`)
      }
    }
  }
  walk(root, 0)
  return [...new Set(hits)]
}

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/).filter(Boolean)[0] || ''
}

/*
 * npm 的原始报错对用户太吵：几种最常见的失败换成能直接照做的话，
 * 其余保持原样（stderr 首行 + detail 里的尾巴仍然给出来）。
 */
function friendlyNpmFailure(raw) {
  const text = String(raw || '')
  if (/cannot publish over the previously published versions|previously published version/i.test(text)) {
    return {
      error: 'version-exists',
      message: '这个版本号已经在 npm 上了。把包里的 version 改高一点，或重新拖进来让发布器自动 +1。',
    }
  }
  if (/one-time password|EOTP|two-factor/i.test(text)) {
    return {
      error: 'otp-required',
      message: 'npm 要求两步验证码。到 npm 账号设置里开启 2FA 后，用带 OTP 的终端发布，或先关掉该包的 2FA 要求。',
    }
  }
  if (/ENEEDAUTH|need auth|not authenticated/i.test(text)) {
    return {
      error: 'not-authenticated',
      message: 'npm 不认当前身份。在宿主机执行 npm login，或设置 NODE_AUTH_TOKEN 后重启 DSH。',
    }
  }
  if (/EPUBLISHCONFLICT/i.test(text)) {
    return {
      error: 'version-exists',
      message: '这个版本号已经被占用（可能是别人刚发的）。换一个更高的版本再试。',
    }
  }
  return null
}

function tailLines(text, count) {
  const lines = String(text || '').trim().split(/\r?\n/).filter(Boolean)
  return lines.slice(-count).join('\n')
}
