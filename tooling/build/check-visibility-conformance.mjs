#!/usr/bin/env node
/**
 * 表面可见性生命周期标准一致性检查（跨 suite，阶段3 注册契约闸）：
 *
 *   每个被注册的工作台类型（bridge-build 产物 + 源码形态分发）都必须用同一套逻辑声明表面生命周期：
 *   1. 注册能力：workbench 必须在 provides.capabilities 里声明
 *      <ns>.surfaceLifecycle，且版本 === SURFACE_LIFECYCLE_VERSION。
 *   2. 声明块：清单 workbench 条目必须带 surfaceLifecycle 块（hooks +
 *      headlessObservation），并通过 assertSurfaceLifecycle——四个渲染面钩子
 *      （onVisibility/suspendRender/resumeRender/rehydrate）齐全，且
 *      headlessObservation === true（editor-gated 观察必须有无头兜底）。
 *
 *   缺声明 / 版本不符 / 钩子不齐 → issues 非空，退出码 1。
 *   协议真源：layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs（只读）。
 *
 * 用法：node tooling/build/check-visibility-conformance.mjs
 * 退出码 0 = 一致；1 = 有偏差。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { BRIDGES } from './bridges.mjs'
import {
  SURFACE_LIFECYCLE_VERSION, SURFACE_LIFECYCLE_CAPABILITY_SUFFIX,
  assertSurfaceLifecycle,
} from '../../layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

const issues = []
const notes = []

/** 对一份清单的 workbench 条目跑同一套断言（桥产物与源码形态共用）。 */
function checkEntry(ns, manifest) {
  const workbenchName = `@capyclaw/${ns}-workbench`
  const entry = manifest.packages?.[workbenchName]
  if (!entry) {
    issues.push(`${ns}: 清单里没有 ${workbenchName} 条目`)
    return
  }

  /* 1. 注册能力：<ns>.surfaceLifecycle 版本必须与标准一致。 */
  const capName = `${ns}.${SURFACE_LIFECYCLE_CAPABILITY_SUFFIX}`
  const caps = entry.provides?.capabilities || {}
  if (caps[capName] !== SURFACE_LIFECYCLE_VERSION) {
    issues.push(`${ns}: 未声明 ${capName}@${SURFACE_LIFECYCLE_VERSION}（实际 ${caps[capName] || '无'}）`)
  }

  /* 2. 声明块：surfaceLifecycle（hooks + headlessObservation）必须齐且合标准。 */
  const decl = entry.surfaceLifecycle
  if (!decl || typeof decl !== 'object') {
    issues.push(`${ns}: 清单 workbench 条目缺少 surfaceLifecycle 声明块（hooks + headlessObservation）`)
  } else {
    const result = assertSurfaceLifecycle(decl)
    if (!result.ok) issues.push(...result.issues.map((issue) => `${ns}: ${issue}`))
    else notes.push(`${ns}: ${capName}@${caps[capName]} 钩子齐全（${decl.hooks.length}）+ 无头观察兜底`)
  }
}

/* 走 bridge-build 的类型：读构建产物清单（缺清单 = 先跑构建）。 */
for (const bridge of BRIDGES) {
  const suiteDir = path.join(ROOT, 'layers/l3-suites', bridge.dir, 'artifacts', 'plugin', bridge.suite)
  const manifestFile = path.join(suiteDir, 'dsh-suite.json')
  if (!fs.existsSync(manifestFile)) {
    issues.push(`${bridge.id}: 缺少 suite 清单（先跑构建）`)
    continue
  }
  checkEntry(bridge.id, readJson(manifestFile))
}

/* 源码形态分发的类型（无构建步骤，清单手工维护）：读源码清单，同一套逻辑。
   rsp：UI 内联订阅器 + 渲染循环起停；AI 采集由服务端常驻 screen.ws 驱动，
   与 UI 可见性无关（headlessObservation 的事实依据，见 workbench/test/ui-visibility.test.mjs）。
   mail：ui/visibility.js 订阅器 + app.js 四钩子（挂起在途请求与正文 iframe，回前台 rehydrate）；
   AI 读写走服务端 mail_* 工具（Himalaya），与 UI 可见性无关（同上的事实依据）。 */
const SOURCE_SUITES = [
  { id: 'rsp', manifest: 'layers/l3-suites/rsp/dsh-suite.json' },
  { id: 'mail', manifest: 'layers/l3-suites/mail/dsh-suite.json' },
]
for (const suite of SOURCE_SUITES) {
  const manifestFile = path.join(ROOT, suite.manifest)
  if (!fs.existsSync(manifestFile)) {
    issues.push(`${suite.id}: 缺少 suite 清单（${suite.manifest}）`)
    continue
  }
  checkEntry(suite.id, readJson(manifestFile))
}

for (const note of notes) console.log(`· ${note}`)
if (issues.length) {
  console.error('✗ 表面可见性生命周期标准不一致:\n- ' + issues.join('\n- '))
  process.exit(1)
}
console.log('✓ 表面可见性生命周期标准一致：注册能力 / 声明块（四钩子 + 无头兜底）全部对齐')