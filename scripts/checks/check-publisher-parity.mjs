#!/usr/bin/env node
/**
 * 发现集 / 发布闸 等价性检查。
 *
 * 背景：`@capyclaw/publisher` 跑在 dsh 进程内，不能 import 仓内 `C/tools/` 的实现，
 * 所以 `discoverPlugins` / `publishGateErrors` / 支撑库清单在两侧各有一份代码
 * （impl.mjs 注释自认“移植”）。跨进程边界复制是合理的，但**没有约束就会漂移**：
 * 一旦两边判定不同，registry / bump 集合与真正能发布的集合就会分叉。
 *
 * 本闸不比对源码文本（注释与排版会误报），而是**比行为**：
 *   1. 两侧 discoverPlugins 的目录集合、跳过项与原因一致；
 *   2. 两侧 publishGateErrors 对同一组样例包给出同样的报错序列；
 *   3. 两侧支撑库清单一致；
 *   4. 两侧 includeNotReady 的结果一致。
 *
 * 用法：node scripts/checks/check-publisher-parity.mjs
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  discoverPlugins as releaseDiscover,
  publishGateErrors as releaseGate,
} from '../../C/tools/capyclaw-plugin-release/lib/index.mjs'
import { SUPPORT_LIBS } from '../lib/publish-set.mjs'
import {
  DEFAULT_SUPPORT_LIBS,
  discoverPlugins as publisherDiscover,
  publishGateErrors as publisherGate,
} from '../../B/official/capyclaw-publisher/server/impl.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const rel = (dir) => path.relative(ROOT, dir).split(path.sep).join('/')
const names = (entries) => entries.map((entry) => entry.name).sort()

/** 发布闸样例：覆盖 private / access / engines.dsh / patch / 本地路径依赖。 */
export function gateSamples() {
  const base = {
    name: '@capyclaw/parity-sample',
    version: '1.2.3',
    publishConfig: { access: 'public' },
    engines: { dsh: '^0.2.0' },
    dsh: { bundle: { patch: './package.json' } },
  }
  return {
    valid: { ...base },
    private: { ...base, private: true },
    noAccess: { ...base, publishConfig: undefined },
    noEngines: { ...base, engines: {} },
    noPatch: { ...base, dsh: {} },
    patchMissing: { ...base, dsh: { bundle: { patch: './missing.yml' } } },
    patchArray: { ...base, dsh: { bundle: { patch: ['./package.json', './missing.yml'] } } },
    linkDep: { ...base, dependencies: { dep: 'link:../dep' } },
    fileDep: { ...base, optionalDependencies: { dep: 'file:../dep' } },
    peerDep: { ...base, peerDependencies: { dep: 'link:../dep' } },
  }
}

export function checkParity({ root = ROOT } = {}) {
  const problems = []

  const releaseDirs = releaseDiscover({ root }).map(rel).sort()
  const publisherDirs = publisherDiscover({ root }).map(rel).sort()
  if (JSON.stringify(releaseDirs) !== JSON.stringify(publisherDirs)) {
    const onlyRelease = releaseDirs.filter((dir) => !publisherDirs.includes(dir))
    const onlyPublisher = publisherDirs.filter((dir) => !releaseDirs.includes(dir))
    problems.push(`discoverPlugins 结果不一致：仅 release 侧 [${onlyRelease.join(', ')}]；仅 publisher 侧 [${onlyPublisher.join(', ')}]`)
  }

  const releaseReady = releaseDiscover({ root, includeNotReady: true }).map(rel).sort()
  const publisherReady = publisherDiscover({ root, includeNotReady: true }).map(rel).sort()
  if (JSON.stringify(releaseReady) !== JSON.stringify(publisherReady)) {
    problems.push('discoverPlugins(includeNotReady) 结果不一致')
  }

  const releaseSkipped = names(releaseDiscover.lastSkipped || [])
  const publisherSkipped = names(publisherDiscover.lastSkipped || [])
  if (JSON.stringify(releaseSkipped) !== JSON.stringify(publisherSkipped)) {
    problems.push(`未就绪集合不一致：release [${releaseSkipped.join(', ')}] vs publisher [${publisherSkipped.join(', ')}]`)
  }

  for (const [id, pkg] of Object.entries(gateSamples())) {
    const a = releaseGate(pkg, root)
    const b = publisherGate(pkg, root)
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      problems.push(`publishGateErrors(${id}) 不一致：release ${JSON.stringify(a)} vs publisher ${JSON.stringify(b)}`)
    }
  }

  const libsA = [...SUPPORT_LIBS].sort()
  const libsB = [...DEFAULT_SUPPORT_LIBS].sort()
  if (JSON.stringify(libsA) !== JSON.stringify(libsB)) {
    problems.push(`支撑库清单不一致：scripts/lib/publish-set.mjs [${libsA.join(', ')}] vs publisher [${libsB.join(', ')}]`)
  }

  return { ok: problems.length === 0, problems, plugins: releaseDirs.length }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const result = checkParity()
  if (!result.ok) {
    console.error('✗ 仓内发布工具与 @capyclaw/publisher 已漂移：')
    for (const problem of result.problems) console.error(`  - ${problem}`)
    process.exitCode = 1
  } else {
    console.log(`✓ 发布工具与 publisher 等价（${result.plugins} 个可发布插件；发现集 / 发布闸 / 支撑库清单一致）`)
  }
}
