#!/usr/bin/env node
/**
 * 组合锁一致性闸：产物里每个包的 composition.lock.json 必须与产物实际字节一致。
 *
 * 为什么需要它：锁是安装期唯一能验证「包被替换/改动」的证据（suite-kit 在 strict 下拒装）。
 * 锁由 tooling/build/lib/app-assemble.mjs 在装配时写入（产物侧唯一真源）；桥构建在源码目录
 * 也写过一份布局不同的锁，拷进产物后会被装配覆盖——如果哪天覆盖失效或有人手改产物，
 * 这里就会红，而不是等到用户装机时才抛「composition.lock 校验失败」。
 *
 * 算法必须与 suite-kit 的 manifestHash 逐字节一致：eol 归一后的 package.json 文本
 * +（存在时）dsh-suite.json 文本的 sha256。
 *
 * 产物不存在时跳过（构建前不应误报）；存在产物就逐个校验，缺锁也报错。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SUITES_ROOT = path.join(ROOT, 'artifacts/suites')

const eolNormalized = (text) => text.replaceAll('\r\n', '\n')

function manifestHash(dir) {
  const pkgText = fs.readFileSync(path.join(dir, 'package.json'), 'utf8')
  const suiteFile = path.join(dir, 'dsh-suite.json')
  const extra = fs.existsSync(suiteFile) ? fs.readFileSync(suiteFile, 'utf8') : ''
  return crypto.createHash('sha256').update(eolNormalized(pkgText) + eolNormalized(extra)).digest('hex')
}

function main() {
  if (!fs.existsSync(SUITES_ROOT)) {
    console.log('组合锁闸跳过：没有 artifacts/suites（先跑 npm run assemble）')
    return
  }
  const errors = []
  let suites = 0
  let packages = 0

  for (const entry of fs.readdirSync(SUITES_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const pkgDir = path.join(SUITES_ROOT, entry.name, 'package')
    if (!fs.existsSync(path.join(pkgDir, 'package.json'))) continue
    suites++
    const lockPath = path.join(pkgDir, 'composition.lock.json')
    if (!fs.existsSync(lockPath)) {
      errors.push(`${entry.name}: 产物缺 composition.lock.json（installSuites 无从校验内容）`)
      continue
    }
    let lock
    try {
      lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    } catch (error) {
      errors.push(`${entry.name}: composition.lock.json 不是合法 JSON（${error.message}）`)
      continue
    }
    const suiteName = JSON.parse(fs.readFileSync(path.join(pkgDir, 'dsh-suite.json'), 'utf8')).name
    if (lock.suite !== suiteName) {
      errors.push(`${entry.name}: 锁的 suite=${lock.suite} 与 dsh-suite.json 的 name=${suiteName} 不一致`)
    }
    for (const [name, locked] of Object.entries(lock.packages || {})) {
      packages++
      const dir = path.resolve(pkgDir, locked.path || `node_modules/${name}`)
      if (!fs.existsSync(path.join(dir, 'package.json'))) {
        errors.push(`${entry.name}: 锁里 ${name} 的 path（${locked.path}）在产物里不存在`)
        continue
      }
      if (!locked.sha256) {
        errors.push(`${entry.name}: 锁里 ${name} 没有 sha256（安装期无法验证内容）`)
        continue
      }
      const actual = manifestHash(dir)
      if (actual !== locked.sha256) {
        errors.push(`${entry.name}: ${name} 内容与锁不一致（lock=${String(locked.sha256).slice(0, 12)}… actual=${actual.slice(0, 12)}…）`)
      }
    }
  }

  if (errors.length) {
    console.error(`组合锁闸失败（${errors.length}）：`)
    for (const error of errors) console.error(`- ${error}`)
    process.exitCode = 1
    return
  }
  console.log(`组合锁闸通过：${suites} 个套件 / ${packages} 个包的锁与产物一致`)
}

main()