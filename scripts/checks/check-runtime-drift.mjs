#!/usr/bin/env node
/**
 * 运行态版本漂移闸：profile **真正加载的那份代码**，必须与锁文件记录的一致。
 *
 * 为什么需要这条闸（2026-11-30 真事故）：
 *   用户的 profile 里 26 个 `@capyclaw/*` 是 `link:`，直接指回本仓工作区；
 *   7 个 suite 指到 `artifacts/suites/<suite>/package`——**gitignore 的构建产物**；
 *   还有 3 个指到 `default-workspace\capyclaw-plugins`（根本不进 git）；
 *   剩下 2 个是 profile 里的 npm 副本。
 *
 *   于是「版本」这个词在运行态根本不存在——**磁盘上现在是什么，跑的就是什么**。
 *   实测事故：`layers/l4-shell/capyclaw-caption-map/client/client.chat.js` 里有一处
 *   11-28 留下的 A/B 开关（`if (window.__CAPYCLAW_CHAT_DOCK !== true) return function(){}`），
 *   它在工作区里躺了两天没人提交，于是左侧聊天窗静默消失——用户重装 DSH 也修不好，
 *   因为安装器只换外壳，外壳加载的是这棵**没提交的树**。
 *
 * 这条闸不试图禁止开发机改代码（那不可能，也不该）。它做的是另一件事：
 *   **让「运行的不是提交过的那份」变成一件必须被看见、必须被确认的事。**
 *   确认的方式只有一个：跑 `npm run drift:record`，把当前状态录成新基线。
 *   任何没录的变化，下次检查就是红的。
 *
 * 指纹只覆盖「加载面」，不覆盖仓库里的一切：
 *   `.js/.mjs/.cjs/.json/.yml/.yaml/.css/.html/.wasm/.node` + 图片/字体，
 *   且跳过 `test/ bench/ docs/ examples/ scripts/` 这些不进运行时的目录。
 *   理由实际：改一个测试就让基线失效，机制三天就会被无视；而测试不参与加载，
 *   它红了由 `npm test` 管，不该由这条闸管。
 *
 * 锁里记什么（都能从文件系统直接算，不需要启动宿主）：
 *   · profile 的 bundle 清单（capyclaw 一键修复会重写它）
 *   · 每个 bundle：解析后的真实路径、链接/副本、版本、所在 git 仓库的 HEAD 与未提交文件
 *   · 每个 bundle 每个可加载文件的 sha256
 *   · cordis.patch.yml 的 sha256
 *
 * 为什么哈希磁盘而不是只比对 git：
 *   `artifacts/` 被 gitignore 了，`git status` 对它永远干净——只比对 git 会把
 *   「suite 产物过期」整条通道整条漏掉。哈希磁盘是唯一诚实的指纹。
 *
 * 为什么**不进 `npm run check`**：它读的是本机 profile 与工作区的对应关系，
 * 别人的 CI 上跑只会红在一个跟他无关的路径上。与 check-profile-hygiene 同一条约定：
 * 机器状态归独立脚本管（`npm run check:drift`），目录不存在时跳过。
 *
 * 用法：
 *   node scripts/checks/check-runtime-drift.mjs                 # 核对（默认）
 *   node scripts/checks/check-runtime-drift.mjs --record        # 把当前状态录成基线
 *   node scripts/checks/check-runtime-drift.mjs --record --allow-dirty
 *                                                               # 明知加载面脏也录（会在基线里留下 dirty 记录）
 *   node scripts/checks/check-runtime-drift.mjs --install-hooks # 装 git 钩子（core.hooksPath）
 *   node scripts/checks/check-runtime-drift.mjs --json          # 机器可读
 *   node scripts/checks/check-runtime-drift.mjs --quiet         # 只在有漂移时出声（钩子用）
 *   公共参数：--profile <dir>  --lock <file>
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { defaultProfileDir } from './check-profile-hygiene.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const LOCK_VERSION = 1

/** 不参与指纹的目录：依赖、VCS、临时产物。 */
const SKIP_DIRS = new Set(['node_modules', '.git', '.tmp', '.cache', 'coverage', '__pycache__', '.zcode', '.nyc_output'])

/** 不进运行时的目录（里面改什么都不影响加载，由单测/工具链自己管）。 */
const NON_RUNTIME_DIRS = new Set(['test', 'tests', '__tests__', 'bench', 'benchmark', 'benchmarks', 'docs', 'doc', 'examples', 'scripts', '.github'])

/** 会参与加载的扩展名。其余（.md/.cpuprofile/.map/.tgz…）一律不记。 */
const LOADABLE_EXT = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.json', '.yml', '.yaml',
  '.css', '.html', '.htm', '.wasm', '.node', '.svg',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.woff', '.woff2', '.ttf',
])

/** 单文件哈希上限；超过就只记 size+mtime（本仓所有 bundle 都远小于此）。 */
const MAX_HASH_BYTES = 64 * 1024 * 1024

/** 文件数超过这个阈值就不再逐文件记账（锁会爆），只留整体指纹。 */
const MAX_DETAIL_FILES = 400

/* ----------------------------- 基础工具 ----------------------------- */

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

/**
 * 这些键是「装配留痕」，不是内容：每次重建都变，但代码没变。
 * 不剔掉的话，任何一次正常重建都会让机制误报，几次之后它就没人信了。
 * 只在顶层、只对合法的 JSON 对象生效；其它情况一律按字节算。
 */
const VOLATILE_JSON_KEYS = ['assembledAt', 'builtAt', 'generatedAt', 'compiledAt', 'timestamp']

function fileHash(abs, size, rel = '') {
  if (size > MAX_HASH_BYTES) {
    const st = fs.statSync(abs)
    return `big:${st.size}:${Math.round(st.mtimeMs)}`
  }
  const buf = fs.readFileSync(abs)
  if (rel.toLowerCase().endsWith('.json') && buf.length <= 4 * 1024 * 1024) {
    try {
      const obj = JSON.parse(buf.toString('utf8'))
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        let touched = false
        for (const k of VOLATILE_JSON_KEYS) {
          if (k in obj) { delete obj[k]; touched = true }
        }
        if (touched) return sha256(JSON.stringify(obj))
      }
    } catch { /* 不是合法 JSON：按字节算 */ }
  }
  return sha256(buf)
}

function git(args, cwd) {
  return gitRaw(args, cwd).trim()
}

/**
 * 原样返回 stdout，**不 trim**。
 * `git status --porcelain` 的每一行以两个状态列开头，其中首个字符为空格时
 * 表示「工作区有改动、暂存区干净」——整段 trim 会把那个空格吃掉，
 * 后续按固定偏移取路径就会集体左移一位。
 */
function gitRaw(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 })
}

/** 目录所属的 git 仓库根；不在仓库里返回 null。 */
function repoRootOf(dir) {
  try { return git(['rev-parse', '--show-toplevel'], dir) } catch { return null }
}

/** 这个相对路径会不会参与运行时加载。 */
export function isLoadable(rel) {
  const segments = rel.split('/')
  if (segments.some((seg) => NON_RUNTIME_DIRS.has(seg))) return false
  const base = segments[segments.length - 1]
  if (!base || base.startsWith('.') || base.endsWith('.d.ts')) return false
  return LOADABLE_EXT.has(path.extname(base).toLowerCase())
}

/**
 * 把目录走一遍，产出 `{ relPath: sha256 }`，**只含加载面**。
 * 链接只哈希指向串（不跟进去，避免环与逃逸）。
 */
export function hashDir(dir) {
  const files = {}
  const walk = (abs, rel) => {
    let entries
    try { entries = fs.readdirSync(abs, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const childAbs = path.join(abs, entry.name)
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      let st
      try { st = fs.lstatSync(childAbs) } catch { continue }
      if (st.isSymbolicLink()) {
        if (!isLoadable(childRel)) continue
        let target = '?'
        try { target = fs.readlinkSync(childAbs) } catch { /* 断链 */ }
        files[childRel] = `link:${target}`
        continue
      }
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(childAbs, childRel)
        continue
      }
      if (!st.isFile()) continue
      if (!isLoadable(childRel)) continue
      try { files[childRel] = fileHash(childAbs, st.size, childRel) } catch { files[childRel] = '<unreadable>' }
    }
  }
  walk(dir, '')
  return files
}

/** 由 `{rel: hash}` 归一出一个整体指纹（对顺序不敏感）。 */
export function treeHash(files) {
  const lines = Object.keys(files).sort().map((rel) => `${rel}\0${files[rel]}`)
  return sha256(lines.join('\n'))
}

/* ----------------------------- 扫描运行态 ----------------------------- */

/**
 * 扫描一个 profile 当前**会被加载**的东西。只读，不改任何文件。
 *
 * @param {string} profileDir
 * @returns {object} 快照（可 JSON 化）
 */
export function scanRuntime(profileDir) {
  const pkg = readJson(path.join(profileDir, 'package.json'))
  const names = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles.map(String) : []

  const entries = []
  const roots = new Set()

  for (const name of names) {
    const at = path.join(profileDir, 'node_modules', name)
    let st
    try { st = fs.lstatSync(at) } catch {
      entries.push({ name, mode: 'unresolved', real: null })
      continue
    }
    const mode = st.isSymbolicLink() ? 'link' : 'copy'
    let real = at
    try { real = fs.realpathSync(at) } catch { real = at }
    const meta = readJson(path.join(real, 'package.json')) || {}
    const root = repoRootOf(real)
    if (root) roots.add(root)
    entries.push({ name, mode, real, version: meta.version ?? null, root })
  }

  /* 每个仓库只问一次 git：HEAD + 全部未提交（含未跟踪）路径。 */
  const gitState = new Map()
  for (const root of roots) {
    let head = null
    let dirty = []
    try {
      head = git(['rev-parse', 'HEAD'], root)
      /* quotepath=false：中文文件名不要被转成 \344\275 之类的八进制转义。 */
      dirty = gitRaw(['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'], root)
        .split('\n')
        .map((line) => line.replace(/\r$/, ''))
        .filter(Boolean)
        .map((line) => {
          const code = line.slice(0, 2)
          const p = line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop()
          return { code, p: p.replace(/\\/g, '/') }
        })
    } catch { /* 不是仓库 / 没有提交：留着 null */ }
    gitState.set(root, { head, dirty })
  }

  for (const entry of entries) {
    if (entry.mode === 'unresolved') continue
    const info = gitState.get(entry.root)
    if (info) {
      entry.gitHead = info.head
      const rel = path.relative(entry.root, entry.real).replace(/\\/g, '/')
      const prefix = rel ? `${rel}/` : ''
      const mine = info.dirty.filter((d) => d.p === rel || d.p.startsWith(prefix))
      /* 加载面的脏文件才拦；test/bench/README 之类只作提示。 */
      entry.gitDirtyLoadable = mine
        .filter((d) => isLoadable(d.p.slice(prefix.length)))
        .map((d) => `${d.code.trim() || '?'} ${d.p}`)
      entry.gitDirtyOther = mine
        .filter((d) => !isLoadable(d.p.slice(prefix.length)))
        .map((d) => `${d.code.trim() || '?'} ${d.p}`)
    }
    const files = hashDir(entry.real)
    entry.fileCount = Object.keys(files).length
    entry.tree = treeHash(files)
    entry.files = entry.fileCount > MAX_DETAIL_FILES ? null : files
  }

  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  const patchHash = fs.existsSync(patchPath) ? sha256(fs.readFileSync(patchPath)) : null

  return {
    version: LOCK_VERSION,
    profile: profileDir,
    bundles: names,
    patchHash,
    entries,
  }
}

/* ----------------------------- 比对 ----------------------------- */

/**
 * 把锁与当前快照比对。返回发现项数组（空 = 一致）。
 * `level: 'error'` 表示运行态已经不等于被确认过的那一份。
 */
export function compareRuntime(lock, current) {
  const findings = []
  const push = (level, code, message, extra = {}) => findings.push({ level, code, message, ...extra })

  const lockedNames = new Set(lock.bundles || [])
  const currentNames = new Set(current.bundles || [])

  for (const name of currentNames) {
    if (!lockedNames.has(name)) push('error', 'BUNDLE_ADDED', `新增 bundle：${name}（它现在会被加载，但没被录进基线）`, { bundle: name })
  }
  for (const name of lockedNames) {
    if (!currentNames.has(name)) push('error', 'BUNDLE_REMOVED', `bundle 消失：${name}（能力静默缺席）`, { bundle: name })
  }
  if (findings.length === 0) {
    const a = (lock.bundles || []).join('|')
    const b = (current.bundles || []).join('|')
    if (a !== b) push('warn', 'BUNDLE_ORDER', 'bundle 顺序变了（集合相同，加载顺序变了）')
  }

  if (lock.patchHash !== current.patchHash) {
    push('warn', 'PATCH_CHANGED', 'cordis.patch.yml 与基线不同（patch 层变了，挂载点/参数可能跟着变）')
  }

  const lockedBy = new Map((lock.entries || []).map((e) => [e.name, e]))
  for (const entry of current.entries) {
    const was = lockedBy.get(entry.name)
    if (!was) continue /* 新增 bundle 已在上面报过 */

    if (was.mode !== entry.mode) {
      push('error', 'MODE_CHANGED', `${entry.name}：${was.mode} → ${entry.mode}（链接换成副本或反过来，等于换了实现来源）`, { bundle: entry.name })
      continue
    }
    if (was.mode === 'unresolved' || entry.mode === 'unresolved') continue

    if (was.real !== entry.real) {
      push('error', 'TARGET_MOVED', `${entry.name} 指向变了：\n      ${was.real}\n    → ${entry.real}`, { bundle: entry.name })
      continue
    }
    if (was.version !== entry.version) {
      push('warn', 'VERSION_CHANGED', `${entry.name}：版本 ${was.version ?? '?'} → ${entry.version ?? '?'}`, { bundle: entry.name })
    }
    if (was.gitHead && entry.gitHead && was.gitHead !== entry.gitHead) {
      push('warn', 'GIT_HEAD_MOVED', `${entry.name}：所在仓库 HEAD ${was.gitHead.slice(0, 8)} → ${entry.gitHead.slice(0, 8)}`, { bundle: entry.name })
    }

    if (was.tree === entry.tree) continue

    if (!was.files || !entry.files) {
      push('error', 'TREE_CHANGED', `${entry.name}：目录内容变了（文件数 ${was.fileCount ?? '?'} → ${entry.fileCount ?? '?'}，逐文件明细未记账）`, { bundle: entry.name })
      continue
    }

    const changed = []
    const added = []
    const removed = []
    for (const [rel, hash] of Object.entries(entry.files)) {
      const old = was.files[rel]
      if (old === undefined) added.push(rel)
      else if (old !== hash) changed.push(rel)
    }
    for (const rel of Object.keys(was.files)) {
      if (!(rel in entry.files)) removed.push(rel)
    }

    const cap = 12
    const fmt = (list) => list.slice(0, cap).map((f) => `      · ${f}`).join('\n')
      + (list.length > cap ? `\n      · …还有 ${list.length - cap} 个` : '')

    if (changed.length) {
      push('error', 'FILES_CHANGED', `${entry.name}：${changed.length} 个可加载文件与基线不同\n${fmt(changed)}`, { bundle: entry.name, files: changed })
    }
    if (added.length) {
      push('error', 'FILES_ADDED', `${entry.name}：${added.length} 个新文件会参与加载\n${fmt(added)}`, { bundle: entry.name, files: added })
    }
    if (removed.length) {
      push('error', 'FILES_REMOVED', `${entry.name}：${removed.length} 个文件不见了\n${fmt(removed)}`, { bundle: entry.name, files: removed })
    }
  }

  /* 基线是在「加载面脏」的状态下录的：那些文件从来不是任何一次提交的内容。
     这条必须每次都说，否则「录过一次」就把问题永久洗白了。
     合成一条：逐文件刷五十行只会让人学会无视整段输出。 */
  const dirtyBaseline = lock.recordedDirty || []
  if (dirtyBaseline.length) {
    const cap = 5
    const sample = dirtyBaseline.slice(0, cap).map((d) => `      · ${d}`).join('\n')
      + (dirtyBaseline.length > cap ? `\n      · …还有 ${dirtyBaseline.length - cap} 个` : '')
    push('warn', 'BASELINE_DIRTY',
      `基线录制时有 ${dirtyBaseline.length} 个可加载文件不在任何一次提交里——它们只存在于本机工作区，别人复现不出来：\n${sample}\n      提交它们，再跑 npm run drift:record 换一份干净基线。`,
      { files: dirtyBaseline })
  }

  return findings
}

/* ----------------------------- 入口 ----------------------------- */

/** 按 bundle 分组，每组最多 `perGroup` 条，末尾给总数。 */
function groupLines(rows, perGroup = 4) {
  const byBundle = new Map()
  for (const { bundle, line } of rows) {
    if (!byBundle.has(bundle)) byBundle.set(bundle, [])
    byBundle.get(bundle).push(line)
  }
  const out = []
  for (const [bundle, lines] of byBundle) {
    out.push(`  ${bundle}  (${lines.length})`)
    for (const line of lines.slice(0, perGroup)) out.push(`    · ${line}`)
    if (lines.length > perGroup) out.push(`    · …还有 ${lines.length - perGroup} 个`)
  }
  return out
}

/**
 * 生成锁对象。加载面脏且未 `--allow-dirty` 时抛错（带 dirty 明细）。
 */
export function recordRuntime(profileDir, { allowDirty = false } = {}) {
  const current = scanRuntime(profileDir)
  const dirty = []
  const other = []
  for (const entry of current.entries) {
    for (const line of entry.gitDirtyLoadable || []) dirty.push({ bundle: entry.name, line })
    for (const line of entry.gitDirtyOther || []) other.push({ bundle: entry.name, line })
  }
  if (dirty.length && !allowDirty) {
    const err = new Error('加载面里有用到但没提交的文件，拒绝录制基线')
    err.dirty = dirty
    err.other = other
    throw err
  }
  return {
    version: LOCK_VERSION,
    recordedAt: new Date().toISOString(),
    profile: profileDir,
    ...current,
    recordedDirty: dirty.map((d) => `${d.bundle}  ${d.line}`),
    recordedDirtyOther: other.length,
  }
}

function formatFindings(findings) {
  const errors = findings.filter((f) => f.level === 'error')
  const warns = findings.filter((f) => f.level === 'warn')
  const lines = []
  for (const f of errors) lines.push(`  ✗ ${f.message}`)
  for (const f of warns) lines.push(`  ! ${f.message}`)
  return { errors, warns, text: lines.join('\n') }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const argv = process.argv.slice(2)
  const flag = (name) => argv.includes(name)
  const opt = (name, dflt) => {
    const at = argv.indexOf(name)
    return at >= 0 && argv[at + 1] ? argv[at + 1] : dflt
  }

  const profileDir = path.resolve(opt('--profile', process.env.CAPYCLAW_PROFILE_DIR || defaultProfileDir()))
  const lockPath = path.resolve(opt('--lock', path.join(profileDir, '.runtime-lock.json')))
  const asJson = flag('--json')
  const quiet = flag('--quiet')

  if (flag('--install-hooks')) {
    try {
      execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
      console.log('[check-drift] 已把 core.hooksPath 指向本仓 .githooks（git 钩子从现在开始生效）')
      console.log('[check-drift] 撤销：git config --unset core.hooksPath')
      process.exit(0)
    } catch (err) {
      console.error(`[check-drift] 安装钩子失败：${err.message}`)
      process.exit(1)
    }
  }

  if (!fs.existsSync(profileDir)) {
    if (!quiet) console.log(`[check-drift] 跳过：没有这个 profile 目录 ${profileDir}`)
    process.exit(0)
  }

  if (flag('--record')) {
    let lock
    try {
      lock = recordRuntime(profileDir, { allowDirty: flag('--allow-dirty') })
    } catch (err) {
      if (!err.dirty) throw err
      console.error('[check-drift] 拒绝录制基线：下面这些**会被加载**的文件不在任何一次提交里。')
      console.error('')
      for (const line of groupLines(err.dirty)) console.error(line)
      console.error('')
      if (err.other?.length) {
        console.error(`  （另有 ${err.other.length} 个测试/基准/文档文件也是脏的，但它们不进运行时，不拦。）`)
        console.error('')
      }
      console.error('  处置二选一：')
      console.error('    a) 先提交（推荐）：git add -A && git commit -m "..."  然后 npm run drift:record')
      console.error('    b) 明知是临时调试也录：npm run drift:record:dirty')
      console.error('       （会在基线里留下 dirty 记录，此后每次检查都会提醒你它没被提交）')
      process.exit(1)
    }
    fs.writeFileSync(`${lockPath}.tmp`, JSON.stringify(lock, null, 2))
    fs.renameSync(`${lockPath}.tmp`, lockPath)
    const files = lock.entries.reduce((n, e) => n + (e.fileCount || 0), 0)
    const dirtyNote = lock.recordedDirty.length ? `，其中 ${lock.recordedDirty.length} 个加载面文件未提交（已记入基线）` : ''
    console.log(`[check-drift] 基线已写入 ${lockPath}`)
    console.log(`[check-drift] ${lock.bundles.length} 个 bundle / ${files} 个可加载文件，记录于 ${lock.recordedAt}${dirtyNote}`)
    process.exit(0)
  }

  if (!fs.existsSync(lockPath)) {
    if (asJson) {
      console.log(JSON.stringify({ ok: false, reason: 'no-lock', lockPath, profileDir }, null, 2))
    } else if (!quiet) {
      console.log(`[check-drift] 还没有基线：${lockPath}`)
      console.log('[check-drift] 先跑一次 npm run drift:record 把当前状态录成基线。')
    }
    process.exit(quiet ? 0 : 1)
  }

  const lock = readJson(lockPath)
  if (!lock) {
    console.error(`[check-drift] 锁文件读不了：${lockPath}`)
    process.exit(1)
  }

  const current = scanRuntime(profileDir)
  const findings = compareRuntime(lock, current)
  const { errors, warns, text } = formatFindings(findings)

  if (asJson) {
    console.log(JSON.stringify({ ok: errors.length === 0, profile: profileDir, lockPath, findings }, null, 2))
    process.exit(errors.length ? 1 : 0)
  }

  /* 钩子模式（--quiet）只报真正的漂移。
     BASELINE_DIRTY 这类提示会在每条 git 命令后重复一遍，
     天天刷就没人看了——宁可只在真的对不上时响。 */
  if (quiet && errors.length === 0) process.exit(0)

  if (errors.length === 0 && warns.length === 0) {
    if (!quiet) {
      console.log(`[check-drift] OK：${current.bundles.length} 个 bundle 与基线一致（基线记录于 ${lock.recordedAt}）`)
    }
    process.exit(0)
  }

  const head = errors.length ? '✗ 运行态与基线不一致' : '! 有提示项（运行态一致，但基线本身有瑕疵）'
  console.error(`[check-drift] ${head}`)
  console.error(`  profile: ${profileDir}`)
  console.error(`  基线:    ${lockPath}（${lock.recordedAt}）`)
  /* 钩子模式下只摆错误：提示项在每一条 git 命令后面重复，等同于噪声。 */
  console.error(quiet ? formatFindings(errors).text : text)
  console.error('')
  if (errors.length) {
    console.error(`[check-drift] ${errors.length} 个错误 / ${warns.length} 个提示。`)
    console.error('  确认这些改动是你想要的之后，跑 npm run drift:record 更新基线；')
    console.error('  不是你要的，就 git checkout 回到基线那份（或把构建产物重新构建一遍）。')
    process.exit(1)
  }
  process.exit(0)
}

export { ROOT }