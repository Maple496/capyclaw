#!/usr/bin/env node
/**
 * 表面可见性生命周期标准一致性检查（跨 app，阶段3 注册契约闸）。
 *
 * 「哪些 app 要查」只有一个来源：app 注册表（layers/l3-suites/<id>/capyclaw.app.json，
 * 经 tooling/build/apps.mjs 汇总）。所以新增一个 app 会自动进入本闸，不需要改这里。
 *
 * 判定分三步，全部是可复现的静态证据：
 *   1. 表面入口用 workbench(（workbench@1，嵌入宿主工作台）⇒ 该 app 有可嵌入渲染面：
 *      a. 工作台成员必须在 provides.capabilities 里声明 <app.id>.surfaceLifecycle，
 *         版本 === SURFACE_LIFECYCLE_VERSION；
 *      b. 必须带 surfaceLifecycle 块（hooks + headlessObservation），
 *         且四钩子齐全、headlessObservation === true（editor-gated 观察必须有无头兜底）。
 *   2. 表面入口用 ownServer(（own-server@1，自带独立服务）⇒ 没有可嵌入渲染面：
 *      打印说明后跳过（capyclaw 宿主壳属于这一种，它自己的页面由宿主负责）。
 *   3. kind=direct 的 app，ui/index.html 就是随包分发的渲染面 ⇒ 还必须有可见性接线证据
 *      （visibility.js 脚本 / CapyclawVisibility / 协议常量 / 自带 ui/visibility.js）。
 *      bridge app 的 UI 在构建期注入，不在本闸的文本检查范围（由各自构建产物负责）。
 *
 * 缺清单 / 缺声明 / 版本不符 / 钩子不齐 / direct UI 没接线 → issues 非空，退出码 1。
 * 协议真源：layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs（只读）。
 *
 * 用法：node tooling/build/check-visibility-conformance.mjs
 * 退出码 0 = 一致；1 = 有偏差。
 */
import fs from 'node:fs'
import path from 'node:path'

import { APPS, resolveSuiteDir } from './apps.mjs'
import { readSurfaceEntry } from './lib/app-shape.mjs'
import {
  SURFACE_LIFECYCLE_VERSION, SURFACE_LIFECYCLE_CAPABILITY_SUFFIX,
  assertSurfaceLifecycle,
} from '../../layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs'
import { REPO_ROOT } from './base.mjs'

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const rel = (file) => path.relative(REPO_ROOT, file).replace(/\\/g, '/')

const issues = []
const notes = []

/** 对一份清单的工作台成员跑同一套断言（direct 与 bridge 共用）。 */
function checkEntry(app, manifest) {
  const entry = manifest.packages?.[app.surface]
  if (!entry) {
    issues.push(`${app.id}: 清单里没有表面包 ${app.surface}`)
    return
  }

  /* 1. 注册能力：<app.id>.surfaceLifecycle 版本必须与标准一致。 */
  const capName = `${app.id}.${SURFACE_LIFECYCLE_CAPABILITY_SUFFIX}`
  const caps = entry.provides?.capabilities || {}
  if (caps[capName] !== SURFACE_LIFECYCLE_VERSION) {
    issues.push(`${app.id}: 未声明 ${capName}@${SURFACE_LIFECYCLE_VERSION}（实际 ${caps[capName] || '无'}）`)
  }

  /* 2. 声明块：surfaceLifecycle（hooks + headlessObservation）必须齐且合标准。 */
  const decl = entry.surfaceLifecycle
  if (!decl || typeof decl !== 'object') {
    issues.push(`${app.id}: 清单工作台条目缺少 surfaceLifecycle 声明块（hooks + headlessObservation）`)
    return
  }
  const result = assertSurfaceLifecycle(decl)
  if (!result.ok) {
    issues.push(...result.issues.map((issue) => `${app.id}: ${issue}`))
    return
  }
  notes.push(`${app.id}: ${capName}@${caps[capName]} 钩子齐全（${decl.hooks.length}）+ 无头观察兜底`)
}

/** direct app 的渲染面就在 ui/ 里：必须有可见性接线的硬证据（文本级，确定可复现）。 */
function checkDirectUi(app, packageDir) {
  const uiDir = path.join(packageDir, 'ui')
  const indexFile = path.join(uiDir, 'index.html')
  if (!fs.existsSync(indexFile)) {
    notes.push(`${app.id}: 没有 ui/index.html（无渲染面），可见性接线检查跳过`)
    return
  }
  const html = fs.readFileSync(indexFile, 'utf8')
  const hasClient = fs.existsSync(path.join(uiDir, 'visibility.js'))
  const wired = /visibility\.js|CapyclawVisibility|capyclaw:workbench:visibility/.test(html)
  if (hasClient || wired) {
    notes.push(`${app.id}: ui/index.html 已接可见性（${hasClient ? '自带 ui/visibility.js' : '引用内核订阅器'}）`)
    return
  }
  issues.push(
    `${app.id}: ui/index.html 没有任何可见性接线（需要 <script src="visibility.js"></script> + `
    + 'window.CapyclawVisibility.attach({…四钩子})，或自带 ui/visibility.js）',
  )
}

for (const app of APPS) {
  const suiteDir = resolveSuiteDir(app)
  const manifestFile = path.join(suiteDir, 'dsh-suite.json')
  if (!fs.existsSync(manifestFile)) {
    issues.push(`${app.id}: 缺少 suite 清单 ${rel(manifestFile)}${app.kind === 'bridge' ? '（先跑 npm run build）' : ''}`)
    continue
  }
  const manifest = readJson(manifestFile)
  const entry = manifest.packages?.[app.surface]
  if (!entry) {
    issues.push(`${app.id}: 清单里没有表面包 ${app.surface}`)
    continue
  }
  const packageDir = path.resolve(suiteDir, entry.path || '.')
  if (!fs.existsSync(path.join(packageDir, 'package.json'))) {
    issues.push(`${app.id}: 表面包目录不存在 ${rel(packageDir)}${app.kind === 'bridge' ? '（先跑 npm run build）' : ''}`)
    continue
  }

  let shape
  try {
    shape = readSurfaceEntry({ packageDir })
  } catch (error) {
    issues.push(`${app.id}: 读表面入口失败（${error.message}）`)
    continue
  }
  if (!shape.abis.includes('workbench')) {
    notes.push(
      `${app.id}: 表面入口是 ${shape.abis.join('/') || '未知接口'}，没有可嵌入渲染面 ⇒ 可见性契约不适用`,
    )
    continue
  }

  checkEntry(app, manifest)
  if (app.kind === 'direct') checkDirectUi(app, packageDir)
}

for (const note of notes) console.log(`· ${note}`)
if (issues.length) {
  console.error('✗ 表面可见性生命周期标准不一致:\n- ' + issues.join('\n- '))
  process.exit(1)
}
console.log(`✓ 表面可见性生命周期标准一致：${APPS.length} 个 app 已按注册表逐一核对`
  + '（注册能力 / 声明块四钩子 + 无头兜底 / direct UI 接线）')