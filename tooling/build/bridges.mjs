/**
 * 桥套件视图 —— 从各 app 目录的 `capyclaw.app.json`（经 tooling/build/apps.mjs
 * 发现出的 APPS）派生，不另存一份清单。
 *
 * build-all（并行构建）、e2e L1、check-suite-drift 等构建期脚本仍按
 * `{ id, dir, suite, requiredPublicPackages, hasTools }` 消费；
 * 这些字段只有一个来源：app 自己目录里的声明。
 */
import path from 'node:path'

import { APPS, appById, resolveSuiteDir } from './apps.mjs'

export const BRIDGES = APPS.filter((app) => app.kind === 'bridge').map((app) => ({
  id: app.id,
  /* layers/l3-suites 下的一级目录名（与 id 相同，但从 dir 派生以免两处字符串漂移）。 */
  dir: path.basename(app.dir),
  suite: app.suite,
  requiredPublicPackages: app.requiredPublicPackages || [],
  ...(app.hasTools === false ? { hasTools: false } : {}),
}))

function bridgeEntry(id) {
  const bridge = BRIDGES.find((item) => item.id === id)
  if (!bridge) throw new Error(`未知 bridge: ${id}`)
  return bridge
}

/** 相对仓库根的项目目录。 */
export function bridgeDir(id) {
  return `layers/l3-suites/${bridgeEntry(id).dir}`
}

/** 项目构建产物根（相对仓库根）。 */
export function bridgeArtifactsDir(id) {
  return `${bridgeDir(id)}/artifacts`
}

/** 套件源码目录绝对路径（bridge 形态的 dsh-suite.json 所在目录）。 */
export function bridgeSuiteDir(id) {
  bridgeEntry(id)
  return resolveSuiteDir(appById(id))
}