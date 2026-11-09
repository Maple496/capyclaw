// 把 6 个公共基础组件从 C/packages 同步成 D 类的成品。
// D 只放「大家共用的基础组件」：六个 provider + 一个把它们装齐的 @capyclaw/core。
// 组件自身仍带着「声明自己那一行」的 patch（单独安装也成立）；core 再声明一遍整组，
// 两处 id+name 完全一致，Loader 按 id 去重，只会挂一个实例。
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const SRC = path.join(ROOT, 'C', 'packages')
const OUT = path.join(ROOT, 'D', 'official')

/** 目录名 → npm 包名 */
const COMPONENTS = [
  ['capyclaw-foundation', '@capyclaw/foundation'],
  ['capyclaw-tool-host', '@capyclaw/tool-host'],
  ['capyclaw-service-host', '@capyclaw/service-host'],
  ['capyclaw-asset-service', '@capyclaw/asset-service'],
  ['capyclaw-service-broker', '@capyclaw/service-broker'],
  ['capyclaw-editor-host', '@capyclaw/editor-host'],
]

function copyRecursive(from, to) {
  const st = fs.statSync(from)
  if (st.isDirectory()) {
    fs.mkdirSync(to, { recursive: true })
    for (const child of fs.readdirSync(from)) copyRecursive(path.join(from, child), path.join(to, child))
  } else {
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to)
  }
}

/** files 里可能带尾斜杠（目录）或通配（locale/*.json），统一展开 */
function expand(dir, spec) {
  if (!spec.includes('*')) {
    const full = path.join(dir, spec)
    return fs.existsSync(full) ? [spec] : []
  }
  const [head, tail] = spec.split('*')
  const base = path.join(dir, head)
  if (!fs.existsSync(base)) return []
  return fs
    .readdirSync(base, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join('/'))
    .filter((rel) => rel.startsWith(head) && rel.endsWith(tail.replace(/^\//, '')))
}

let count = 0
for (const [dir, name] of COMPONENTS) {
  const pkgPath = path.join(SRC, dir, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  if (pkg.name !== name) throw new Error(`${dir}: package.json 里是 ${pkg.name}，期望 ${name}`)

  const target = path.join(OUT, dir)
  fs.rmSync(target, { recursive: true, force: true })

  const files = new Set(['package.json'])
  for (const spec of pkg.files ?? ['README.md', 'cordis.patch.yml']) {
    for (const rel of expand(path.join(SRC, dir), spec)) files.add(rel)
  }
  for (const rel of ['README.md', 'LICENSE']) {
    if (fs.existsSync(path.join(SRC, dir, rel))) files.add(rel)
  }

  for (const rel of files) {
    const from = path.join(SRC, dir, rel)
    if (!fs.existsSync(from)) throw new Error(`${dir}: 缺文件 ${rel}`)
    copyRecursive(from, path.join(target, rel))
  }

  const patch = fs.readFileSync(path.join(target, 'cordis.patch.yml'), 'utf8')
  const rowName = new RegExp(`name:\\s*["']${name.replace(/[/@.]/g, (m) => '\\' + m)}["']`)
  if (!rowName.test(patch)) throw new Error(`${dir}: patch 里没有声明 ${name} 这一行`)

  const size = [...files].reduce((sum, rel) => sum + fs.statSync(path.join(target, rel)).size, 0)
  console.log(`✓ ${name} ${pkg.version} → D/official/${dir}（${files.size} 个顶层条目）`)
  count++
}

console.log(`\n共 ${count} 个基础组件已同步。下一步：node D/scripts/release.mjs`)
