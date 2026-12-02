/**
 * 全部 CapyClaw App 的唯一注册表。
 *
 * 一个 App = 一个可安装的 suite（dsh-suite.json + 拼装产物 + 可发布包）。
 * 在此之前，「有哪些 app」散落在三处：bridges.mjs（4 个桥套件）、package.json 的
 * assemble:xxx 脚本（4 个直接源码套件）、发布工具的目录约定里。新增一个 app 要改多处，
 * 漏一处就是「构建了但没人拼装 / 拼装了但发布工具不认识」。
 *
 * 现在只有一个来源：本文件。其余消费方一律从这里派生：
 *   - tooling/build/bridges.mjs          桥套件视图（构建流水线用）
 *   - tooling/build/assemble-app.mjs     拼装 CLI（--all / --app <id>）
 *   - tooling/build/check-app-standard.mjs 标准闸
 *   - scripts/release/*            发布面
 *
 * 两种形态（kind）：
 *   direct —— 套件清单直接住在项目目录（layers/l3-suites/<id>/dsh-suite.json），
 *             成员是项目内的子目录（./workbench、./skill、./file-center）。
 *   bridge —— 套件清单是构建产物（layers/l3-suites/<id>/artifacts/plugin/<suite>/dsh-suite.json），
 *             由 tooling/build/bridge-build.mjs 从项目声明生成；成员是构建产物里的兄弟目录。
 *
 * 两种形态在标准上是同一个东西：同一个 schema、同一个拼装器、同一道闸。
 * 区别只在「清单从哪来」，不在「怎么装、怎么校验、怎么发布」。
 */
import path from 'node:path'
import fs from 'node:fs'

import { REPO_ROOT } from './base.mjs'

/**
 * @typedef {object} AppEntry
 * @property {string} id            稳定标识（= 拼装产物目录名 = npm 脚本后缀）
 * @property {'direct'|'bridge'} kind
 * @property {string} dir           项目目录（相对仓库根，如 layers/l3-suites/ppt）
 * @property {string} title         人读名称
 * @property {string} surface       该 app 的唯一「表面」成员包（工作台/宿主壳）
 * @property {string} [suite]       bridge 形态的套件产物目录名（direct 可省，默认取清单）
 * @property {string[]} [requiredPublicPackages] 构建期必须组合的公共插件（bridge 用）
 * @property {boolean} [hasTools]   该 app 是否暴露工具面（无工具面的 app 跳过工具面断言）
 */

/** @type {AppEntry[]} */
export const APPS = [
  {
    id: 'capyclaw',
    kind: 'direct',
    dir: 'layers/l3-suites/capyclaw',
    title: 'CapyClaw 宿主',
    /* 宿主壳：没有 mountPath 行（它自己就是整个界面），surface 仍唯一。 */
    surface: '@capyclaw/capyclaw-workbench',
  },
  {
    id: 'rsp',
    kind: 'direct',
    dir: 'layers/l3-suites/rsp',
    title: 'RSP 屏幕操控',
    surface: '@capyclaw/rsp-workbench',
  },
  {
    id: 'mail',
    kind: 'direct',
    dir: 'layers/l3-suites/mail',
    title: '邮件工作台',
    surface: '@capyclaw/mail-workbench',
  },
  {
    id: 'unkernel',
    kind: 'direct',
    dir: 'layers/l3-suites/unkernel',
    title: 'Linux 沙箱',
    surface: '@capyclaw/unkernel-workbench',
  },
  {
    id: 'ppt',
    kind: 'bridge',
    dir: 'layers/l3-suites/ppt',
    suite: 'capyclaw-ppt-suite',
    title: 'PPT 工作台',
    surface: '@capyclaw/ppt-workbench',
    requiredPublicPackages: [
      'capyclaw-service-host',
      'capyclaw-tool-host',
      'capyclaw-asset-service',
      'capyclaw-editor-host',
    ],
  },
  {
    id: 'canvas',
    kind: 'bridge',
    dir: 'layers/l3-suites/canvas',
    suite: 'capyclaw-canvas-suite',
    title: 'Canvas 文档',
    surface: '@capyclaw/canvas-workbench',
    requiredPublicPackages: [],
  },
  {
    id: 'browser',
    kind: 'bridge',
    dir: 'layers/l3-suites/browser',
    suite: 'capyclaw-browser-suite',
    title: '浏览器操控',
    surface: '@capyclaw/browser-workbench',
    requiredPublicPackages: [],
  },
  {
    id: 'wall',
    kind: 'bridge',
    dir: 'layers/l3-suites/wall',
    suite: 'capyclaw-wall-suite',
    title: '展示墙',
    surface: '@capyclaw/wall-workbench',
    requiredPublicPackages: [],
    hasTools: false,
  },
]

export function appById(id) {
  const app = APPS.find((entry) => entry.id === id)
  if (!app) {
    throw new Error(`未知 app: ${id}（已注册：${APPS.map((entry) => entry.id).join(', ')}）`)
  }
  return app
}

/** 项目目录绝对路径。 */
export function appProjectDir(app) {
  return path.join(REPO_ROOT, app.dir)
}

/**
 * 套件源码目录：direct 就是项目目录；bridge 是构建产物目录。
 * 未构建时返回路径但不保证存在——由调用方给出「先跑 npm run build」的准确提示。
 */
export function resolveSuiteDir(app) {
  if (app.kind === 'direct') return appProjectDir(app)
  const suite = app.suite
  if (!suite) throw new Error(`bridge app ${app.id} 缺少 suite 字段`)
  return path.join(appProjectDir(app), 'artifacts', 'plugin', suite)
}

/** 该 app 的清单文件是否存在（bridge 需先构建）。 */
export function suiteManifestExists(app) {
  return fs.existsSync(path.join(resolveSuiteDir(app), 'dsh-suite.json'))
}