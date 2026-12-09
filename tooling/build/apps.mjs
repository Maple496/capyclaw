/**
 * 全部 CapyClaw App 的注册表 —— 由每个 app 自己目录下的 `capyclaw.app.json` 汇总而来。
 *
 * 一个 App = 一个可安装的 suite（dsh-suite.json + 拼装产物 + 可发布包）。
 *
 * 「有哪些 app」不再住在一个中央清单里：每个 app 在自己的项目目录放一份
 * `capyclaw.app.json`（产品声明：kind / title / surface / bridge 的 suite 与
 * 依赖的公共插件 / 排序）。本文件只做发现、校验与派生，所以新增一个 app
 * = 新建它自己的目录与声明，**不需要改任何共享文件**。
 *
 * 为什么不是「扫到目录就算 app」：声明文件是显式的——目录里没有
 * `capyclaw.app.json` 就不会被当成 app（`ink` 占位目录、`rsp-agent-win`
 * 工具包都不受影响）；反过来，有套件形状（`dsh-suite.json` 或
 * `build/build-plugin.mjs`）却没有声明的目录，由 `check-app-standard.mjs`
 * 的 R1 报错，所以「加了套件却忘了声明」不会静默漏出构建与发布。
 *
 * 两种形态（kind）：
 *   direct —— 套件清单直接住在项目目录（layers/l3-suites/<id>/dsh-suite.json），
 *             成员是项目内的子目录（./workbench、./skill、./file-center）。
 *   bridge —— 套件清单是构建产物（artifacts/plugin/<suite>/dsh-suite.json），
 *             由 tooling/build/bridge-build.mjs 从项目声明生成；成员是构建产物里的兄弟目录。
 *
 * 两种形态在标准上是同一个东西：同一个 schema、同一个拼装器、同一道闸。
 * 区别只在「清单从哪来」，不在「怎么装、怎么校验、怎么发布」。
 */
import fs from 'node:fs'
import path from 'node:path'

import { APP_MANIFEST_FILE, validateAppDeclaration } from '../../layers/l0-foundation/capyclaw-foundation/abi/app-manifest.mjs'
import { REPO_ROOT } from './base.mjs'

/** 每个 app 在自己项目目录里放这份声明文件；没有它就不是 app。 */
export const APP_DECLARATION = APP_MANIFEST_FILE

const SUITES_REL = 'layers/l3-suites'
const SUITES_DIR = path.join(REPO_ROOT, SUITES_REL)
const DEFAULT_ORDER = 1000

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @typedef {object} AppEntry
 * @property {string} id            稳定标识（= 项目目录名 = 拼装产物目录名）
 * @property {'direct'|'bridge'} kind
 * @property {string} dir           项目目录（相对仓库根，如 layers/l3-suites/ppt）
 * @property {string} title         人读名称
 * @property {string} surface       该 app 的唯一「表面」成员包（工作台/宿主壳）
 * @property {string} [suite]       bridge 形态的套件产物目录名（direct 不写）
 * @property {string[]} [requiredPublicPackages] 构建期必须组合的公共插件（bridge 用）
 * @property {boolean} [hasTools]   false 表示该 app 不暴露工具面（无工具面的 app 跳过工具面断言）
 * @property {number} [order]       人工排序（缺省 1000，数字小的在前；相同按 id）
 */

function rel(file) {
  return path.relative(REPO_ROOT, file).replace(/\\/g, '/')
}

/**
 * 校验一份声明并派生 app 条目。纯函数：`shape` 由调用方探磁盘后传入，
 * 因此可以脱离文件系统做单元测试（`scripts/test/app-declaration.test.mjs`）。
 *
 * @param {string} dirName 目录名（id 的唯一来源）
 * @param {unknown} raw 声明 JSON
 * @param {{ hasManifest: boolean, hasBuildPlugin: boolean }} shape 磁盘形状
 * @returns {{ app?: AppEntry, errors: string[] }}
 */
export function validateDeclaration(dirName, raw, shape) {
  const label = `${SUITES_REL}/${dirName}/${APP_DECLARATION}`
  const errors = []
  if (!isPlainObject(raw)) {
    return { errors: [`${label}: 必须是一个 JSON 对象`] }
  }
  /* 字段集合与类型只由 ABI 的 app 清单契约定义（capyclaw-foundation/abi/app-manifest.mjs），
   * 这里不再抄一份——随包清单与工作区声明的字段必须同源。 */
  for (const error of validateAppDeclaration(raw).errors) errors.push(`${label}: ${error}`)
  for (const key of ['kind', 'title', 'surface']) {
    if (raw[key] === undefined) errors.push(`${label}: 缺少必填字段 ${key}`)
  }

  /* id 只有一个来源：目录名。声明里可省略；写了必须一致。 */
  if (raw.id !== undefined && raw.id !== dirName) {
    errors.push(`${label}: id=${JSON.stringify(raw.id)} 与目录名 ${dirName} 不一致（id 只有一个来源：目录名，可省略）`)
  }

  /* kind 与磁盘形状必须一致：声明说 direct 就得有手写清单，说 bridge 就得有构建声明。 */
  if (raw.kind === 'direct') {
    if (raw.suite !== undefined) errors.push(`${label}: direct app 不写 suite（清单就在项目目录）`)
    if (!shape.hasManifest) {
      errors.push(`${label}: direct app 的项目目录里必须有 dsh-suite.json（手写清单）`)
    }
  } else if (raw.kind === 'bridge') {
    if (typeof raw.suite !== 'string' || !raw.suite.trim()) {
      errors.push(`${label}: bridge app 必须写 suite（构建产物目录名，如 capyclaw-ppt-suite）`)
    }
    if (!shape.hasBuildPlugin) {
      errors.push(`${label}: bridge app 必须有 build/build-plugin.mjs（构建声明）`)
    }
  }

  if (errors.length) return { errors }
  return {
    app: {
      id: dirName,
      kind: raw.kind,
      dir: `${SUITES_REL}/${dirName}`,
      title: raw.title,
      surface: raw.surface,
      ...(raw.suite === undefined ? {} : { suite: raw.suite }),
      requiredPublicPackages: raw.requiredPublicPackages || [],
      ...(raw.hasTools === false ? { hasTools: false } : {}),
      order: raw.order === undefined ? DEFAULT_ORDER : raw.order,
    },
    errors: [],
  }
}

/**
 * 读并校验一份 app 声明。返回 `{ app, errors }`（不抛，便于一次报全）。
 * @returns {{ app?: AppEntry, errors: string[] }}
 */
function readApp(dirName, projectDir) {
  const file = path.join(projectDir, APP_DECLARATION)
  let raw
  try {
    /* 容忍 BOM：Windows 上手工新建的 JSON 很容易带 BOM，而 JSON.parse 不接受。
     * 这不是「宽容错误」——同一份文件在编辑器里看起来完全正常，报错只会浪费排查时间。 */
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    return { errors: [`${rel(file)}: 不是合法 JSON（${error.message}）`] }
  }
  return validateDeclaration(dirName, raw, {
    hasManifest: fs.existsSync(path.join(projectDir, 'dsh-suite.json')),
    hasBuildPlugin: fs.existsSync(path.join(projectDir, 'build', 'build-plugin.mjs')),
  })
}

/**
 * 扫描 layers/l3-suites 下带声明的目录。声明有错时一次报全并终止。
 * 导出给需要「此刻的磁盘」的调用方（测试/闸）；一般调用方用下面的 APPS 缓存即可。
 */
export function discoverApps() {
  if (!fs.existsSync(SUITES_DIR)) return []
  const errors = []
  const apps = []
  const entries = fs.readdirSync(SUITES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const projectDir = path.join(SUITES_DIR, entry.name)
    if (!fs.existsSync(path.join(projectDir, APP_DECLARATION))) continue
    const result = readApp(entry.name, projectDir)
    /* 空数组是真值——这里必须看长度，否则合法的 app 会被当成「有错误」跳过（静默消失）。 */
    if (result.errors.length) errors.push(...result.errors)
    else apps.push(result.app)
  }
  if (errors.length) {
    throw new Error(
      `app 声明校验失败（${errors.length} 个问题）：\n${errors.map((item) => `  - ${item}`).join('\n')}\n`
      + '见 docs/APP-STANDARD.md 与 tooling/build/app-declaration.schema.json',
    )
  }
  return apps.sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id))
}

/** @type {AppEntry[]} */
export const APPS = discoverApps()

export function appById(id) {
  const app = APPS.find((entry) => entry.id === id)
  if (!app) {
    throw new Error(`未知 app: ${id}（已声明：${APPS.map((entry) => entry.id).join(', ')}）`)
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