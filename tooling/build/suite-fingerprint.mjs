/**
 * suite 拼装产物的「源指纹」。
 *
 * C 段（build/lib/app-assemble.mjs）在拼装时把源的指纹写进 assemble.json；
 * 之后任何一步（release-all / check）都能重算并比对，判断
 * `dist/suites/<bridge>/package` 是否已经落后于 B 段产物。
 *
 * 为什么需要它：拼装是「拷贝 + 改写路径」的快照操作。如果只跑了 npm run build
 * 而没重跑 assemble，release-all 会把**旧成员**打进的 zip——包能装、能起，
 * 但内容是上一代，属于最难发现的漂移。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本文件在 <repo>/tooling/build 下；基建源码在同仓 layers。 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const INFRA_DIR = join(REPO_ROOT, 'layers')

/** 运行时状态与依赖目录不属于源内容。 */
const SKIP_DIRS = new Set(['node_modules', 'data', '.host', '.git', 'coverage', 'dist', '__pycache__', '.cache'])

/**
 * 工作区元数据不属于套件内容：`capyclaw.app.json` 只描述「目录 → app」的映射。
 * 不剔除它的话，改一处纯展示字段（如 order）就会让全部 direct app 的源指纹变化、
 * `check:assemble` 变红、被迫重拼——而产物其实一个字节都没变。
 */
const SKIP_FILES = new Set(['capyclaw.app.json'])

function walk(dir, base, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || SKIP_FILES.has(entry.name)) continue
    const full = join(dir, entry.name)
    const rel = full.slice(base.length + 1).split('\\').join('/')
    if (entry.isDirectory()) walk(full, base, out)
    else if (entry.isFile()) out.push([rel, full])
  }
}

/** 目录集合 → sha256（路径 + 内容，含成员命名空间，排序后稳定）。 */
export function hashDirs({ baseDir, dirs }) {
  const entries = []
  for (const [namespace, dir] of Object.entries(dirs)) {
    if (!existsSync(dir)) continue
    const files = []
    walk(dir, dir, files)
    for (const [rel, full] of files) entries.push([`${namespace}/${rel}`, full])
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const hash = createHash('sha256')
  for (const [rel, full] of entries) {
    hash.update(rel)
    hash.update('\0')
    hash.update(readFileSync(full))
    hash.update('\0')
  }
  return { hash: hash.digest('hex'), files: entries.length }
}

/**
 * 基建依赖闭包：套件 vendor 进 `node_modules/@capyclaw/*` 的那些包。
 *
 * 以前指纹只算 `manifest.packages[]` 里的成员，于是改了 `@capyclaw/portal`
 * （窗口行为全在里面）之后 `check:assemble` 依旧是绿的——闸证明不了"产物是
 * 最新的"。这里按成员 package.json 的 `@capyclaw/*` 依赖做传递闭包，把
 * `layers` 里的源码目录也纳入指纹。
 */
function infraClosure(manifest, suiteDir) {
  const catalog = new Map()
  if (existsSync(INFRA_DIR)) {
    for (const layer of ['l0-foundation', 'l1-drivers', 'l2-libraries', 'l3-suites', 'l4-shell']) {
      const layerDir = join(INFRA_DIR, layer)
      if (!existsSync(layerDir)) continue
      for (const entry of readdirSync(layerDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const file = join(layerDir, entry.name, 'package.json')
        if (!existsSync(file)) continue
        try {
          const pkg = JSON.parse(readFileSync(file, 'utf8'))
          if (pkg?.name) catalog.set(pkg.name, { dir: join(layerDir, entry.name), deps: pkg.dependencies || {} })
        } catch {
          /* 坏 package.json 跳过：闸不该因为一个文件坏掉而静默变绿，但也别抛 */
        }
      }
    }
  }
  const seed = new Set()
  for (const entry of Object.values(manifest.packages || {})) {
    if (!entry || typeof entry.path !== 'string') continue
    const file = join(resolve(suiteDir, entry.path), 'package.json')
    if (!existsSync(file)) continue
    try {
      const pkg = JSON.parse(readFileSync(file, 'utf8'))
      for (const name of Object.keys(pkg.dependencies || {})) if (catalog.has(name)) seed.add(name)
    } catch {
      /* 同上 */
    }
  }
  const used = new Map()
  const queue = [...seed]
  while (queue.length) {
    const name = queue.pop()
    if (used.has(name)) continue
    const item = catalog.get(name)
    if (!item) continue
    used.set(name, item.dir)
    for (const dep of Object.keys(item.deps || {})) if (catalog.has(dep)) queue.push(dep)
  }
  return used
}

/**
 * 给定一个 **B 段 suite 目录**（projects/<id>/artifacts/plugin/<suite>），
 * 算出「suite 外壳 + 全部成员包 + 被 vendor 的基建依赖」的内容指纹。
 *
 * manifest 里的 packages[].path 相对 suite 目录解析：B 段是 ../capyclaw-xxx，
 * 拼装产物是 ./node_modules/@scope/xxx——两种形态都能算，但只有源目录的指纹
 * 会与 assemble.json 里记录的值一致。
 */
export function fingerprintSuite(suiteDir) {
  const manifestFile = join(suiteDir, 'dsh-suite.json')
  if (!existsSync(manifestFile)) {
    throw new Error(`suite 缺少 dsh-suite.json（先跑 npm run build）: ${suiteDir}`)
  }
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  const members = {}
  for (const [name, entry] of Object.entries(manifest.packages || {})) {
    if (!entry || typeof entry.path !== 'string') continue
    const dir = resolve(suiteDir, entry.path)
    if (existsSync(join(dir, 'package.json'))) members[name] = dir
  }
  const infra = {}
  for (const [name, dir] of infraClosure(manifest, suiteDir).entries()) {
    infra[`infra/${name}`] = dir
  }
  const result = hashDirs({ dirs: { suite: suiteDir, ...members, ...infra } })
  return { ...result, members: Object.keys(members).sort(), infra: Object.keys(infra).map((one) => one.slice(6)).sort() }
}
