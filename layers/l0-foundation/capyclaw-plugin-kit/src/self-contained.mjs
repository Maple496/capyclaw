/**
 * 自包含打包（vendoring）—— 全流水线唯一实现。
 *
 * 背景：本仓的插件既要走 **zip 分发**（dist/plugins/*.zip），也要走 **npm 分发**
 * （`dsh plugin add @capyclaw/xxx`）。两条通道的「自包含」语义此前不一致：
 *
 *   - zip 通道：plugin-kit 的 packPlugin 会保留 node_modules，产物自带成员 → 自包含；
 *   - npm 通道：`npm pack` / `npm publish` **默认剥离 node_modules**，只有包内
 *     `bundledDependencies` 列出的依赖才会被打进 tarball → 不自包含。
 *
 * 结果：同一个包，zip 装完是自包含的，npm 装完却要回头去 registry 逐个解析依赖。
 * 用户侧表现为「明明包里带了 skill，换个机器 npm 装出来却还要联网拉一堆东西」。
 *
 * 本模块把 npm 语义收敛到与 zip 一致：给定一个 staging 目录，
 *   1. 从根 package.json 的 dependencies 出发求**传递闭包**；
 *   2. 闭包里每个包都解析到实体目录并拷进 `<staging>/node_modules/`；
 *   3. 把闭包写进根 package.json 的 `bundledDependencies`。
 *
 * 三条约束（实测 npm 行为，见 scripts/test 里的用例）：
 *   - `bundledDependencies` 会**覆盖** `files` 白名单：列出的包一定进 tarball；
 *   - 不在 bundledDependencies 里的 node_modules 目录会被**剥离**；
 *   - 必须同时满足「在 bundledDependencies 里」且「在依赖图可达」两个条件，
 *     否则 npm 会丢弃（孤立的 pako 实验即此）。故闭包口径 = 可达 ∩ 有实体。
 *
 * `files` 不需要改：npm 对 bundledDependencies 另有通道。
 * `dependencies` 也不要删：bundledDependencies 要求包在依赖图里可达。
 */
import fs from 'node:fs'
import path from 'node:path'

/** 拷贝依赖时跳过的目录（运行时状态、VCS、测试与非分发内容）。
 *  注意：**不能跳 `dist`**。我们自己的包把源码放 src/，但第三方依赖常常只有 dist/
 *  （pptxgenjs 的 main 就是 `dist/pptxgen.cjs.js`）——跳过它等于把依赖拷成一个空壳，
 *  装出来的包里 `ppt_export_pptx` 会报「没有安装 pptxgenjs」，而目录明明存在。 */
const VENDOR_SKIP_DIRS = new Set([
  'node_modules', '.git', '.github', 'test', 'tests', '__tests__',
  'coverage', '.host', '__pycache__', '.cache', '.temp-pack',
])

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function hasPackage(dir) {
  return Boolean(dir) && fs.existsSync(path.join(dir, 'package.json'))
}

/**
 * 目录里的包是否**真的可用**：package.json 声明的入口文件必须存在。
 *
 * 为什么不能只看 package.json：曾经 `dist` 被当成「非分发内容」跳过，
 * 于是 pptxgenjs 拷进来只有 package.json + types，`hasPackage()` 为真、
 * 拼装闸放行，安装后 `import('pptxgenjs')` 才炸。空壳包必须能被识别出来重拷。
 */
/**
 * 入口是否真实存在：按 Node 的解析规则补扩展名与目录入口。
 *
 * 只判断 `existsSync(path.join(dir, main))` 会把 `main: "./lib/index"` 判成缺入口——
 * Node 会补 `.js`，我们却报「空壳」（jszip 就是这样被误报的）。判定必须与运行时一致。
 */
function entryExists(dir, rel) {
  const target = path.join(dir, rel.replace(/^\.\//, ''))
  if (fs.existsSync(target)) return true
  for (const ext of ['.js', '.mjs', '.cjs', '.json', '.node']) {
    if (fs.existsSync(`${target}${ext}`)) return true
  }
  for (const ext of ['.js', '.mjs', '.cjs', '.json']) {
    if (fs.existsSync(path.join(target, `index${ext}`))) return true
  }
  return false
}

export function isUsablePackage(dir) {
  if (!hasPackage(dir)) return false
  let pkg
  try { pkg = readJson(path.join(dir, 'package.json')) } catch { return false }
  const entries = []
  const exportsField = pkg.exports
  if (typeof exportsField === 'string') entries.push(exportsField)
  else if (exportsField && typeof exportsField === 'object') {
    const root = exportsField['.'] ?? exportsField
    if (typeof root === 'string') entries.push(root)
    else if (root && typeof root === 'object') {
      for (const value of Object.values(root)) {
        if (typeof value === 'string') entries.push(value)
        else if (value && typeof value === 'object') {
          for (const deep of Object.values(value)) if (typeof deep === 'string') entries.push(deep)
        }
      }
    }
  }
  if (typeof pkg.main === 'string') entries.push(pkg.main)
  if (typeof pkg.module === 'string') entries.push(pkg.module)
  /* 没有入口声明（纯资源包）：只要目录里有文件就算可用。 */
  if (!entries.length) {
    try {
      return fs.readdirSync(dir).some((name) => name !== 'package.json')
    } catch { return false }
  }
  return entries.some((rel) => entryExists(dir, rel))
}

/**
 * 工作区包解析器：按本仓布局把包名解析到实体目录。
 *
 * 查找顺序（先近后远，staging 内已有的优先，避免重复劳动）：
 *   1. `<staging>/node_modules/<name>`  —— 已拼装/已 vendor 的成员
 *   2. `<root>/node_modules/<name>`     —— 仓库已安装的第三方依赖与 workspace 链接
 *   3. `<root>/packages/<dir名>`        —— 公共基建包
 *   4. `<root>/layers/l4-shell/<dir名>`
 *   5. `<root>/projects/<项目>/artifacts/plugin/<dir名>` —— 各项目的构建产物
 *
 * `@scope/name` → 目录名候选 `@scope/name` 与 `scope-name` 两种形态都试。
 */
export function createWorkspaceResolver({ root, stagingDir, skipStaging = false }) {
  const dirNameCandidates = (name) => {
    const out = new Set([name])
    if (name.startsWith('@') && name.includes('/')) {
      const [scope, base] = name.slice(1).split('/')
      out.add(`${scope}-${base}`)
      out.add(base)
    }
    return [...out]
  }

  /** 项目产物目录：projects/<任意>/artifacts/plugin。 */
  const projectArtifactDirs = () => {
    const out = []
    const projectsDir = path.join(root, 'layers/l3-suites')
    let projects = []
    try { projects = fs.readdirSync(projectsDir, { withFileTypes: true }) } catch { return out }
    for (const entry of projects) {
      if (!entry.isDirectory()) continue
      out.push(path.join(projectsDir, entry.name, 'artifacts', 'plugin'))
    }
    return out
  }

  return function resolve(name) {
    for (const candidate of dirNameCandidates(name)) {
      const direct = [
        ...(skipStaging ? [] : [path.join(stagingDir, 'node_modules', candidate)]),
        path.join(root, 'node_modules', candidate),
        ...['l0-foundation', 'l1-drivers', 'l2-libraries', 'l3-suites', 'l4-shell'].map((layer) => path.join(root, 'layers', layer, candidate)),
      ]
      for (const dir of direct) {
        if (hasPackage(dir)) return dir
      }
      for (const base of projectArtifactDirs()) {
        const dir = path.join(base, candidate)
        if (hasPackage(dir)) return dir
      }
    }
    return null
  }
}

/**
 * 从根 package.json 求**可达依赖闭包**，并标注每个包是否已有实体。
 *
 * @returns {{names:string[], present:string[], missing:string[]}}
 */
export function computeDependencyClosure(pkg, resolve) {
  const present = []
  const missing = []
  const seen = new Set()
  const queue = [
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.optionalDependencies || {}),
  ]

  while (queue.length) {
    const name = queue.shift()
    if (seen.has(name)) continue
    seen.add(name)

    const dir = resolve(name)
    if (!dir) { missing.push(name); continue }

    present.push(name)
    let depPkg = {}
    try { depPkg = readJson(path.join(dir, 'package.json')) } catch { /* 坏清单：仍保留实体，不阻断 */ }
    for (const dep of Object.keys(depPkg.dependencies || {})) {
      if (!seen.has(dep)) queue.push(dep)
    }
    for (const dep of Object.keys(depPkg.optionalDependencies || {})) {
      if (!seen.has(dep)) queue.push(dep)
    }
    /* peerDependencies 不作为传递展开项：npm 语义里 peer 由上层提供，
     * 但若上层确实装了实体，它已在 dependencies 链路里；不额外强拉。 */
  }

  return { names: [...seen].sort(), present: present.sort(), missing: [...new Set(missing)].sort() }
}

/** 把目录内容递归拷到目标（跳过 VENDOR_SKIP_DIRS）。返回拷贝的文件数。 */
export function copyDirContents(srcDir, destDir) {
  let count = 0
  const walk = (from, to) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (VENDOR_SKIP_DIRS.has(entry.name)) continue
      const s = path.join(from, entry.name)
      const d = path.join(to, entry.name)
      if (entry.isDirectory()) {
        fs.mkdirSync(d, { recursive: true })
        walk(s, d)
      } else if (entry.isFile()) {
        fs.mkdirSync(path.dirname(d), { recursive: true })
        fs.copyFileSync(s, d)
        count++
      }
    }
  }
  walk(srcDir, destDir)
  return count
}

/** 覆写根 package.json 的 bundledDependencies（数组已排序、去重）。 */
export function writeBundledDependencies(pkgFile, names) {
  const pkg = readJson(pkgFile)
  const unique = [...new Set(names)].sort()
  pkg.bundledDependencies = unique
  fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`)
  return unique
}

/**
 * 让一个 staging 目录变成自包含包。
 *
 * 幂等：已存在于 `<staging>/node_modules/<name>` 的包不会被重复拷贝，
 *       因此对 C 段拼装产物（成员已就位）调用只是补第三方依赖 + 写清单。
 *
 * @param {{stagingDir:string, root:string, verbose?:boolean}} options
 * @returns {{bundled:string[], missing:string[], copied:number}}
 */
export function makeSelfContained({ stagingDir, root, verbose = false }) {
  const pkgFile = path.join(stagingDir, 'package.json')
  if (!fs.existsSync(pkgFile)) throw new Error(`自包含打包缺少 package.json: ${stagingDir}`)

  const pkg = readJson(pkgFile)
  const resolve = createWorkspaceResolver({ root, stagingDir })
  const closure = computeDependencyClosure(pkg, resolve)

  const modulesDir = path.join(stagingDir, 'node_modules')
  /* 重拷空壳时不能再解析到 staging 自己（否则解析回来的还是那个空壳）。 */
  const resolveOutside = createWorkspaceResolver({ root, stagingDir, skipStaging: true })
  let copied = 0
  let repaired = 0
  for (const name of closure.present) {
    const dest = path.join(modulesDir, name)
    /* 已存在且入口完整 → 跳过。 */
    if (isUsablePackage(dest)) continue
    const src = resolveOutside(name)
    if (!src) continue
    /* 源自己也「没入口」= 上游本来就是占位包（如 npm 上的 https@1.0.0，只有一个
     * package.json）。这不是我们拷贝时丢了文件，忠实复制即可；否则每次拼装都会把它
     * 删掉重拷一遍，日志刷「重拷空壳依赖」，实际什么都没修好。 */
    if (!isUsablePackage(src)) {
      if (!hasPackage(dest)) {
        copied += copyDirContents(src, dest)
        if (verbose) console.log(`    + vendor ${name} ← ${path.relative(root, src).replace(/\\/g, '/')}（上游无入口，占位包）`)
      }
      continue
    }
    if (hasPackage(dest)) {
      fs.rmSync(dest, { recursive: true, force: true })
      repaired++
      if (verbose) console.log(`    ~ 重拷空壳依赖 ${name}`)
    }
    copied += copyDirContents(src, dest)
    if (verbose) console.log(`    + vendor ${name} ← ${path.relative(root, src).replace(/\\/g, '/')}`)
  }

  const bundled = writeBundledDependencies(pkgFile, closure.present)
  return { bundled, missing: closure.missing, copied, repaired }
}

/**
 * 校验闸：给定 staging 目录，断言它「自包含」——
 * 根依赖闭包里每个包都能在**包内** node_modules 解析到实体，
 * 且 bundledDependencies 与之一致。返回错误数组（空数组 = 通过）。
 */
export function selfContainedErrors({ stagingDir, root }) {
  const errors = []
  const pkgFile = path.join(stagingDir, 'package.json')
  if (!fs.existsSync(pkgFile)) return [`缺少 package.json: ${stagingDir}`]
  const pkg = readJson(pkgFile)

  const declared = Array.isArray(pkg.bundledDependencies)
    ? pkg.bundledDependencies
    : Array.isArray(pkg.bundleDependencies) ? pkg.bundleDependencies : []

  const declaredDeps = Object.keys(pkg.dependencies || {})
  if (!declaredDeps.length) return [] // 无运行时依赖：天然自包含

  if (!declared.length) {
    errors.push('缺少 bundledDependencies：npm/pnpm 打包会剥离 node_modules，安装后需回 registry 逐个解析')
    return errors
  }

  /* 包内实体必须齐：这是「解压即用」的硬条件。
   * 注意要查**整个闭包**而非只有直接依赖——传递依赖缺一个，安装后照样要联网。
   * 解析器会回退到仓库根目录，所以这里必须显式只看包内 node_modules。 */
  const resolve = createWorkspaceResolver({ root, stagingDir })
  const closure = computeDependencyClosure(pkg, resolve)
  if (closure.missing.length) {
    errors.push(`依赖闭包无法解析到实体（会迫使安装侧联网）: ${closure.missing.join(', ')}`)
  }

  const missingInPackage = closure.present.filter(
    (name) => !hasPackage(path.join(stagingDir, 'node_modules', name)),
  )
  if (missingInPackage.length) {
    errors.push(`依赖未随包携带（安装后需从 registry 拉取）: ${missingInPackage.join(', ')}`)
  }

  /* 有目录但没入口 = 空壳：比缺目录更隐蔽，必须单独报。
   * 但如果**源**本身也没有入口（上游占位包，如 https@1.0.0），那是忠实的复制，
   * 不是我们丢了文件——报出来只会让人去修一个修不了的东西。 */
  const resolveOutside = createWorkspaceResolver({ root, stagingDir, skipStaging: true })
  const hollow = closure.present.filter((name) => {
    const dir = path.join(stagingDir, 'node_modules', name)
    if (!hasPackage(dir) || isUsablePackage(dir)) return false
    const src = resolveOutside(name)
    return Boolean(src) && isUsablePackage(src)
  })
  if (hollow.length) {
    errors.push(`依赖是空壳（package.json 在、入口文件缺）: ${hollow.join(', ')}`)
  }

  /* bundledDependencies 必须覆盖闭包。 */
  const notBundled = closure.present.filter((name) => !declared.includes(name))
  if (notBundled.length) {
    errors.push(`传递依赖未列入 bundledDependencies（npm 会丢弃）: ${notBundled.join(', ')}`)
  }

  return errors
}
