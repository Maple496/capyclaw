/**
 * App 清单契约：一个 app（可安装套件）的机器可读描述。
 *
 * 同一份字段定义服务两个形态，避免「作者写一份、安装侧猜一份」：
 *   - 工作区声明 `layers/l3-suites/<id>/capyclaw.app.json`：作者写，构建/注册表读；
 *   - 随包清单 `<suite>/capyclaw.app.json`：assemble 生成，安装侧（市场/宿主）读。
 *
 * 两者的差别只有少量「工作区才有」的字段：
 *   - 工作区：$schema / suite（bridge 构建目录）/ requiredPublicPackages / order
 *   - 随包：  schemaVersion / version / runtime（suite 包名、mountPath）
 * 字段集合与校验只在这里定义一处；apps.mjs、assemble、capyclaw 运行时都 import 本模块。
 *
 * 不变量：
 *   - 不出现绝对路径或 `..`：dataDirs 只能是相对某个根（home/profile）的路径，
 *     卸载时的删除范围由这个约定兜住；
 *   - id 只有一个来源（目录名），随包清单把它固化下来供安装侧识别；
 *   - version 是套件包版本，不是 app 源码版本。
 */

/** 随包/工作区清单共用文件名。 */
export const APP_MANIFEST_FILE = 'capyclaw.app.json'

/** 随包清单的 schema 版本（字段变更时递增，安装侧按此判断兼容）。 */
export const APP_MANIFEST_SCHEMA_VERSION = 1

/** app 形态：direct（手写清单）/ bridge（构建产物清单）。 */
export const APP_KINDS = Object.freeze(['direct', 'bridge'])

/** 可清理数据目录的根：home = $DSH_HOME，profile = 当前 profile 目录。 */
export const APP_DATA_SCOPES = Object.freeze(['home', 'profile'])

/** 工作区声明允许的字段（闭集）。 */
export const APP_DECLARATION_FIELDS = Object.freeze([
  '$schema',
  'id',
  'kind',
  'title',
  'surface',
  'suite',
  'requiredPublicPackages',
  'hasTools',
  'order',
  'description',
  'categories',
  'homepage',
  'publisher',
  'license',
  'icon',
  'lifecycle',
  'supersedes',
])

/** 随包清单允许的字段（闭集）。 */
export const APP_RUNTIME_FIELDS = Object.freeze([
  'schemaVersion',
  'id',
  'kind',
  'title',
  'surface',
  'version',
  'hasTools',
  'description',
  'categories',
  'homepage',
  'publisher',
  'license',
  'icon',
  'lifecycle',
  'supersedes',
  'runtime',
])

const SCOPE_NAME = /^@[^/\s]+\/[^/\s]+$/
const PACKAGE_NAME = /^(@[^/\s]+\/)?[^/\s@][^/\s]*$/
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const MOUNT_PATH = /^\/[A-Za-z0-9._~/-]*$/

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function unknownFields(raw, allowed) {
  const allowedSet = new Set(allowed)
  return Object.keys(raw).filter((key) => !allowedSet.has(key))
}

/**
 * 数据目录路径：必须是相对路径，且不能逃出所属根。
 * 允许 `a/b`、`a\b` 两种分隔符（Windows 作者习惯），统一归一成 `/`。
 */
export function normalizeDataDirPath(value) {
  if (!nonEmptyString(value)) return { ok: false, error: 'path 必须是非空字符串' }
  const raw = value.trim()
  if (raw.includes('\0')) return { ok: false, error: 'path 不能包含 NUL' }
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/') || raw.startsWith('\\\\')) {
    return { ok: false, error: `path 必须是相对路径（收到 ${JSON.stringify(value)}）` }
  }
  const parts = raw.split(/[\\/]+/).filter((part) => part.length > 0)
  if (!parts.length) return { ok: false, error: 'path 不能是空路径或根目录' }
  if (parts.some((part) => part === '.' || part === '..')) {
    return { ok: false, error: `path 不能包含 . 或 ..（收到 ${JSON.stringify(value)}）` }
  }
  return { ok: true, path: parts.join('/') }
}

function validateDataDirs(value, label, errors) {
  if (value === undefined) return
  if (!Array.isArray(value)) {
    errors.push(`${label}: lifecycle.dataDirs 必须是数组`)
    return
  }
  const seen = new Set()
  value.forEach((item, index) => {
    const at = `${label}: lifecycle.dataDirs[${index}]`
    if (!isPlainObject(item)) {
      errors.push(`${at} 必须是 { scope, path } 对象`)
      return
    }
    const extra = unknownFields(item, ['scope', 'path'])
    if (extra.length) errors.push(`${at} 有未知字段 ${extra.join(', ')}`)
    if (!APP_DATA_SCOPES.includes(item.scope)) {
      errors.push(`${at}.scope 必须是 home 或 profile（当前 ${JSON.stringify(item.scope)}）`)
    }
    const normalized = normalizeDataDirPath(item.path)
    if (!normalized.ok) errors.push(`${at}.${normalized.error}`)
    else {
      const key = `${item.scope}:${normalized.path}`
      if (seen.has(key)) errors.push(`${at} 重复（${key}）`)
      seen.add(key)
    }
  })
}

function validateLifecycle(value, label, errors) {
  if (value === undefined) return
  if (!isPlainObject(value)) {
    errors.push(`${label}: lifecycle 必须是对象`)
    return
  }
  const extra = unknownFields(value, ['dataDirs'])
  if (extra.length) errors.push(`${label}: lifecycle 有未知字段 ${extra.join(', ')}`)
  validateDataDirs(value.dataDirs, label, errors)
}

function validateProductFields(raw, label, errors) {
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    errors.push(`${label}: description 必须是字符串`)
  }
  if (raw.categories !== undefined) {
    if (!Array.isArray(raw.categories) || raw.categories.some((item) => !nonEmptyString(item))) {
      errors.push(`${label}: categories 必须是非空字符串数组`)
    } else {
      const seen = new Set()
      for (const item of raw.categories) {
        if (seen.has(item)) errors.push(`${label}: categories 重复（${item}）`)
        seen.add(item)
      }
    }
  }
  for (const key of ['homepage', 'publisher', 'license', 'icon']) {
    if (raw[key] !== undefined && !nonEmptyString(raw[key])) {
      errors.push(`${label}: ${key} 必须是非空字符串`)
    }
  }
  if (raw.supersedes !== undefined) {
    if (!Array.isArray(raw.supersedes) || raw.supersedes.some((item) => !PACKAGE_NAME.test(String(item)))) {
      errors.push(`${label}: supersedes 必须是包名数组`)
    }
  }
  validateLifecycle(raw.lifecycle, label, errors)
}

/**
 * 校验工作区声明（作者写的那份）。只做字段/类型校验，不做磁盘形状校验
 * （id 是否等于目录名、bridge 是否真有构建产物，由 tooling/build/apps.mjs 负责）。
 *
 * @param {unknown} raw
 * @returns {{ errors: string[], declaration: object|null }}
 */
export function validateAppDeclaration(raw) {
  const errors = []
  if (!isPlainObject(raw)) return { errors: ['必须是一个 JSON 对象'], declaration: null }
  const extra = unknownFields(raw, APP_DECLARATION_FIELDS)
  if (extra.length) errors.push(`未知字段 ${extra.join(', ')}（可用：${APP_DECLARATION_FIELDS.join(', ')}）`)
  if (raw.kind !== undefined && !APP_KINDS.includes(raw.kind)) {
    errors.push(`kind 必须是 direct 或 bridge（当前 ${JSON.stringify(raw.kind)}）`)
  }
  if (raw.title !== undefined && !nonEmptyString(raw.title)) errors.push('title 必须是非空字符串')
  if (raw.surface !== undefined && !SCOPE_NAME.test(String(raw.surface))) {
    errors.push(`surface 必须是包名（@scope/name），当前 ${JSON.stringify(raw.surface)}`)
  }
  if (raw.requiredPublicPackages !== undefined) {
    if (!Array.isArray(raw.requiredPublicPackages) || raw.requiredPublicPackages.some((item) => !nonEmptyString(item))) {
      errors.push('requiredPublicPackages 必须是字符串数组')
    }
  }
  if (raw.hasTools !== undefined && typeof raw.hasTools !== 'boolean') {
    errors.push('hasTools 必须是布尔值')
  }
  if (raw.order !== undefined && !Number.isFinite(raw.order)) {
    errors.push('order 必须是数字')
  }
  validateProductFields(raw, 'declaration', errors)
  return { errors, declaration: errors.length ? null : { ...raw } }
}

/**
 * 校验随包清单（assemble 生成、安装侧读取的那份）。
 *
 * @param {unknown} raw
 * @returns {{ errors: string[], manifest: object|null }}
 */
export function validateRuntimeManifest(raw) {
  const errors = []
  if (!isPlainObject(raw)) return { errors: ['必须是一个 JSON 对象'], manifest: null }
  const extra = unknownFields(raw, APP_RUNTIME_FIELDS)
  if (extra.length) errors.push(`未知字段 ${extra.join(', ')}（可用：${APP_RUNTIME_FIELDS.join(', ')}）`)
  if (raw.schemaVersion !== APP_MANIFEST_SCHEMA_VERSION) {
    errors.push(`schemaVersion 必须是 ${APP_MANIFEST_SCHEMA_VERSION}（当前 ${JSON.stringify(raw.schemaVersion)}）`)
  }
  if (!nonEmptyString(raw.id)) errors.push('id 必须是非空字符串')
  if (!APP_KINDS.includes(raw.kind)) errors.push(`kind 必须是 direct 或 bridge（当前 ${JSON.stringify(raw.kind)}）`)
  if (!nonEmptyString(raw.title)) errors.push('title 必须是非空字符串')
  if (!SCOPE_NAME.test(String(raw.surface))) {
    errors.push(`surface 必须是包名（@scope/name），当前 ${JSON.stringify(raw.surface)}`)
  }
  if (!VERSION.test(String(raw.version))) {
    errors.push(`version 必须是精确版本（当前 ${JSON.stringify(raw.version)}）`)
  }
  if (raw.hasTools !== undefined && typeof raw.hasTools !== 'boolean') {
    errors.push('hasTools 必须是布尔值')
  }
  if (!isPlainObject(raw.runtime)) {
    errors.push('runtime 必须是对象（安装侧据此定位套件包与挂载点）')
  } else {
    const runtimeExtra = unknownFields(raw.runtime, ['suite', 'mountPath'])
    if (runtimeExtra.length) errors.push(`runtime 有未知字段 ${runtimeExtra.join(', ')}`)
    if (!PACKAGE_NAME.test(String(raw.runtime.suite))) {
      errors.push('runtime.suite 必须是套件包名')
    }
    if (raw.runtime.mountPath !== undefined && !MOUNT_PATH.test(String(raw.runtime.mountPath))) {
      errors.push(`runtime.mountPath 必须以 / 开头且不含空白（当前 ${JSON.stringify(raw.runtime.mountPath)}）`)
    }
  }
  validateProductFields(raw, 'manifest', errors)
  return { errors, manifest: errors.length ? null : { ...raw } }
}

/**
 * 由工作区声明 + 套件事实生成随包清单。构建期唯一入口。
 *
 * @param {object} options
 * @param {object} options.declaration  工作区声明原文
 * @param {string} options.id           app id（目录名）
 * @param {'direct'|'bridge'} options.kind
 * @param {string} options.version      套件包版本（精确版本）
 * @param {string} options.suiteName    套件包名（@scope/name）
 * @param {string} [options.mountPath]  工作台挂载前缀（没有工作台面的 app 不写）
 * @param {boolean} [options.hasTools]
 * @param {string} [options.description] 套件清单里的描述（assemble 从 dsh-suite.json 取）
 * @returns {{ errors: string[], manifest: object|null }}
 */
export function buildRuntimeManifest({ declaration, id, kind, version, suiteName, mountPath, hasTools, description }) {
  const errors = []
  if (!isPlainObject(declaration)) errors.push('缺少工作区声明（capyclaw.app.json）')
  if (!nonEmptyString(id)) errors.push('缺少 app id')
  if (!APP_KINDS.includes(kind)) errors.push(`kind 非法：${JSON.stringify(kind)}`)
  if (!VERSION.test(String(version))) errors.push(`套件版本不是精确版本：${JSON.stringify(version)}`)
  if (!PACKAGE_NAME.test(String(suiteName))) errors.push(`套件包名非法：${JSON.stringify(suiteName)}`)
  if (mountPath !== undefined && !MOUNT_PATH.test(String(mountPath))) {
    errors.push(`mountPath 非法：${JSON.stringify(mountPath)}`)
  }
  if (errors.length) return { errors, manifest: null }

  const resolvedDescription = declaration.description ?? description
  const manifest = {
    schemaVersion: APP_MANIFEST_SCHEMA_VERSION,
    id,
    kind,
    title: declaration.title,
    surface: declaration.surface,
    version,
    ...(resolvedDescription ? { description: resolvedDescription } : {}),
    ...(declaration.categories ? { categories: [...declaration.categories] } : {}),
    ...(declaration.homepage ? { homepage: declaration.homepage } : {}),
    ...(declaration.publisher ? { publisher: declaration.publisher } : {}),
    ...(declaration.license ? { license: declaration.license } : {}),
    ...(declaration.icon ? { icon: declaration.icon } : {}),
    ...(declaration.lifecycle ? { lifecycle: { ...declaration.lifecycle } } : {}),
    ...(declaration.supersedes ? { supersedes: [...declaration.supersedes] } : {}),
    ...(hasTools === false || declaration.hasTools === false ? { hasTools: false } : {}),
    runtime: {
      suite: suiteName,
      ...(mountPath ? { mountPath } : {}),
    },
  }
  const checked = validateRuntimeManifest(manifest)
  return checked.errors.length ? { errors: checked.errors, manifest: null } : { errors: [], manifest }
}

/**
 * 数据目录的根。scope=home 用 DSH_HOME；profile 用当前 profile 目录。
 * 调用方负责传入真实路径；拿不到根时返回 null（卸载计划据此判 blocker）。
 */
export function dataDirRoot(scope, roots = {}) {
  if (scope === 'home') return roots.home || null
  if (scope === 'profile') return roots.profile || null
  return null
}