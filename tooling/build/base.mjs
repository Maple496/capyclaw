/**
 * 底座（base）唯一登记处 —— 依赖倒置的落点。
 *
 * 规则（由 tooling/build/check-app-standard.mjs 强制）：
 *   1. 套件清单里**只能**通过这里列出的包名依赖基建实现；清单不得把某个
 *      layers/* 的具体目录当作依赖（那是把实现路径焊进产品）。
 *   2. 版本由底座自己拥有：套件只写 range，实际版本从 layers/<包>/package.json 读；
 *      两者不满足时构建闸直接失败，避免 8 个套件各自抄一份版本号、慢慢漂移。
 *   3. 新增基建包必须先在这里登记，否则任何套件引用它都会在闸上失败——
 *      这是「同一套标准底座」的入口，不是可选约定。
 *
 * 为什么是白名单而不是自动扫描 layers：底座是**产品承诺**，不是目录里有什么就用什么。
 * 自动扫描会让「有人往 packages/ 里丢一个实验包」变成事实上的公共 API。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 底座实现根目录（相对仓库根）。 */
export const BASE_ROOT = 'layers'
export const BASE_ROOT_ABS = path.join(REPO_ROOT, BASE_ROOT)

/**
 * 底座所在的层。layers/ 下还有业务套件（l3-suites）与外壳（l4-shell），
 * 判「是不是底座目录」不能只看 layers 前缀，必须看具体层。
 */
export const BASE_LAYERS = Object.freeze(['l0-foundation', 'l1-drivers', 'l2-libraries'])
export const BASE_LAYERS_ABS = BASE_LAYERS.map((layer) => path.join(BASE_ROOT_ABS, layer))

/** layers/ 下全部层级目录（自上而下）。 */
export const LAYERS = Object.freeze(['l0-foundation', 'l1-drivers', 'l2-libraries', 'l3-suites', 'l4-shell'])

const PKG_DIR_CACHE = new Map()

/**
 * npm 包名 → 实际目录（绝对路径）。按层扫描 layers/<layer>/<dirName>，再退 tooling/tools 与 node_modules。
 * 迁移到按层布局后，任何构建/检查脚本都不得再假设「包目录 = layers/<dirName>」。
 */
export function resolvePackageDir(name, root = REPO_ROOT) {
  const cacheKey = root + '::' + name
  if (PKG_DIR_CACHE.has(cacheKey)) return PKG_DIR_CACHE.get(cacheKey)
  const base = name.startsWith('@capyclaw/') ? 'capyclaw-' + name.slice('@capyclaw/'.length) : name
  const candidates = [
    ...LAYERS.map((layer) => path.join(root, 'layers', layer, base)),
    path.join(root, 'tooling', 'tools', base),
    path.join(root, 'node_modules', name),
  ]
  const hit = candidates.find((dir) => fs.existsSync(path.join(dir, 'package.json'))) || null
  PKG_DIR_CACHE.set(cacheKey, hit)
  return hit
}

/** 目录名 → 实际目录（入参是包目录名而不是 npm 名）。 */
export function resolvePackageDirByName(dirName, root = REPO_ROOT) {
  const cacheKey = root + '::dir::' + dirName
  if (PKG_DIR_CACHE.has(cacheKey)) return PKG_DIR_CACHE.get(cacheKey)
  const candidates = [
    ...LAYERS.map((layer) => path.join(root, 'layers', layer, dirName)),
    path.join(root, 'tooling', 'tools', dirName),
  ]
  const hit = candidates.find((dir) => fs.existsSync(path.join(dir, 'package.json'))) || null
  PKG_DIR_CACHE.set(cacheKey, hit)
  return hit
}

/** 绝对路径是否落在底座层内。 */
export function isInsideBaseLayers(absPath) {
  const resolved = path.resolve(absPath)
  return BASE_LAYERS_ABS.some((root) => resolved === root || resolved.startsWith(root + path.sep))
}

/**
 * 包名 → 所在层级目录。
 *
 * 层级是目录布局（layers/l0-foundation …）；底座表是产品承诺（BASE_PACKAGES）。
 * 两张表都只登记「跨套件共享的基建」：宿主服务、工具面、资产、编辑器与库。
 * 业务工作台（workbench）/技能（skill）是各套件自己的成员，永远不进这两张表。
 */
export const BASE_LAYER = Object.freeze({
  '@capyclaw/foundation': 'l0-foundation',
  '@capyclaw/plugin-kit': 'l0-foundation',
  '@capyclaw/service-host': 'l1-drivers',
  '@capyclaw/tool-host': 'l1-drivers',
  '@capyclaw/asset-service': 'l1-drivers',
  '@capyclaw/editor-host': 'l1-drivers',
  '@capyclaw/service-broker': 'l1-drivers',
  '@capyclaw/suite-kit': 'l2-libraries',
  '@capyclaw/document-workbench': 'l2-libraries',
})

/**
 * 包名 → 包目录名（不含层级）。
 */
export const BASE_PACKAGES = Object.freeze({
  '@capyclaw/service-host': 'capyclaw-service-host',
  '@capyclaw/tool-host': 'capyclaw-tool-host',
  '@capyclaw/asset-service': 'capyclaw-asset-service',
  '@capyclaw/editor-host': 'capyclaw-editor-host',
  '@capyclaw/service-broker': 'capyclaw-service-broker',
  '@capyclaw/foundation': 'capyclaw-foundation',
  '@capyclaw/plugin-kit': 'capyclaw-plugin-kit',
  '@capyclaw/suite-kit': 'capyclaw-suite-kit',
  '@capyclaw/document-workbench': 'capyclaw-document-workbench',
})

export function isBasePackage(name) {
  return Object.hasOwn(BASE_PACKAGES, name)
}

/** 底座包的绝对目录；未登记返回 null。 */
export function basePackageDir(name) {
  const dirName = BASE_PACKAGES[name]
  const layer = BASE_LAYER[name]
  if (!dirName || !layer) return null
  return path.join(BASE_ROOT_ABS, layer, dirName)
}

/** 底座包 package.json 里的真实版本；未登记或读不到返回 null。 */
export function basePackageVersion(name) {
  const dir = basePackageDir(name)
  if (!dir) return null
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || null
  } catch {
    return null
  }
}

/** 底座包的清单条目（provides/services 等以组件声明为唯一真源）。 */
export function basePackageManifestEntry(name) {
  const dir = basePackageDir(name)
  if (!dir) return null
  const file = path.join(dir, 'dsh-suite.json')
  if (!fs.existsSync(file)) return null
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
  return manifest.packages?.[name] || null
}