/**
 * D 集总检查：四个源码工程各自跑 package.json 里的 check（构建防漂移 + 测试），
 * 最后跑交付自检（公共行唯一性 + validator）。
 *
 * 用法：node mirror/scripts/check.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const D = path.resolve(HERE, '..')
const PROJECTS = path.join(D, 'projects')

const projects = fs.readdirSync(PROJECTS)
  .filter((name) => {
    const file = path.join(PROJECTS, name, 'package.json')
    if (!fs.existsSync(file)) return false
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Boolean(pkg.scripts?.check)
  })
  .sort()

const failures = []
for (const name of projects) {
  const cwd = path.join(PROJECTS, name)
  process.stdout.write(`\n▶ ${name}\n`)
  try {
    // 不用 npm：Windows 上从别的工作目录 spawn npm.cmd 会去 cwd/node_modules 里找 npm-cli.js。
    // Node ≥22 的 `node --run` 直接执行 package.json 里的 script，正好够用。
    execFileSync(process.execPath, ['--run', 'check'], { cwd, stdio: 'inherit' })
  } catch {
    failures.push(name)
  }
}

process.stdout.write('\n▶ 交付自检\n')
await import(pathToFileURL(path.join(HERE, 'verify.mjs')).href)

if (failures.length) {
  console.error(`\n✗ ${failures.length}/${projects.length} 个工程失败：${failures.join(', ')}`)
  process.exit(1)
}
console.log(`\n✓ ${projects.length} 个工程全绿 + 交付自检通过`)
