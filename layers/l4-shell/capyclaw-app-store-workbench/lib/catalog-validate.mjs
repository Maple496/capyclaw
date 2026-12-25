/**
 * 目录条目校验（与 catalog.schema.json 同义，手写实现——不引 ajv，套件保持自包含）。
 * 两级：errors = 形状/必填错误（目录不该这样发）；warnings = 缺建议字段（engines / author / license / permissions 等）。
 * 只报告、不拦截：商店照常展示与安装，appstore_catalog / appstore_detail 把 issues 透给 AI，UI 透给人。
 * 同一文件也供 CI 用：validateCatalogDocument(JSON.parse(readFileSync('catalog.json'))) 的 errorCount 必须为 0。
 */
import { PERMISSIONS } from './permissions.mjs'

export const CATALOG_SCHEMA_ID = 'catalog.schema.json（draft 2020-12；errors=必填/形状，warnings=缺建议字段）'

/* install 不是必填：目录允许「占位条目」（包还没发布，商店报 NO_PACKAGE）——这是现状，不算形状错误，只警告。 */
export const REQUIRED_FIELDS = ['id', 'name', 'package', 'version', 'tagline', 'intro', 'tags', 'capabilities', 'tools']
export const RECOMMENDED_FIELDS = ['engines', 'author', 'license', 'permissions']

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const ID_RE = /^[a-z0-9][a-z0-9-]*$/
/* 必填只看「有没有」；空数组不算缺（只做 UI 的 app 可以没有工具），另报 warning。建议字段空数组算缺。 */
const isMissing = (v) => v === undefined || v === null || v === ''
const isBlank = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)

/** 单条校验：{ ok, errors: string[], warnings: string[] }。 */
export function validateCatalogEntry(app) {
  const errors = []
  const warnings = []
  if (!app || typeof app !== 'object' || Array.isArray(app)) return { ok: false, errors: ['条目不是对象'], warnings }
  for (const f of REQUIRED_FIELDS) if (isMissing(app[f])) errors.push(`缺必填字段 ${f}`)
  for (const f of ['tags', 'capabilities', 'tools']) if (Array.isArray(app[f]) && !app[f].length) warnings.push(`${f} 为空数组`)
  if (app.id !== undefined && (typeof app.id !== 'string' || !ID_RE.test(app.id))) errors.push(`id 只能是小写字母/数字/连字符：${app.id}`)
  if (app.version !== undefined && (typeof app.version !== 'string' || !SEMVER.test(app.version))) errors.push(`version 必须是精确 semver：${app.version}`)
  if (app.package !== undefined && (typeof app.package !== 'string' || !/^@[a-z0-9-]+\/[a-z0-9-]+$/.test(app.package))) errors.push(`package 必须是 scoped 包名：${app.package}`)
  if (app.install !== undefined) {
    if (typeof app.install !== 'object' || app.install === null || Array.isArray(app.install)) errors.push('install 必须是对象')
    else {
      if (app.install.tarball !== undefined && !/^https?:\/\//.test(String(app.install.tarball))) errors.push(`install.tarball 必须是 http(s) 地址：${app.install.tarball}`)
      if (app.install.integrity !== undefined && !/^sha512-[A-Za-z0-9+/=]+$/.test(String(app.install.integrity))) errors.push('install.integrity 必须是 sha512-<base64>')
    }
  }
  for (const f of ['tags', 'tools']) {
    if (app[f] !== undefined && (!Array.isArray(app[f]) || app[f].some((x) => typeof x !== 'string'))) errors.push(`${f} 必须是字符串数组`)
  }
  if (app.capabilities !== undefined && (!Array.isArray(app.capabilities) || app.capabilities.some((c) => !c || typeof c !== 'object' || typeof c.id !== 'string' || !c.id))) {
    errors.push('capabilities 必须是 { id, title?, description? } 数组')
  }
  if (app.permissions !== undefined) {
    if (!Array.isArray(app.permissions)) errors.push('permissions 必须是数组')
    else {
      for (const item of app.permissions) {
        const id = typeof item === 'string' ? item : (item && typeof item === 'object' ? item.id : null)
        if (typeof id !== 'string' || !id) errors.push('permissions 条目缺 id')
        else if (!PERMISSIONS[id]) warnings.push(`permissions 含词表外的 id：${id}（词表见 lib/permissions.mjs）`)
      }
    }
  }
  for (const f of RECOMMENDED_FIELDS) if (isBlank(app[f])) warnings.push(`缺建议字段 ${f}`)
  if (isMissing(app.install)) warnings.push('缺 install（占位条目：没有可安装包，安装会报 NO_PACKAGE）')
  if (app.engines && typeof app.engines === 'object' && !app.engines.dsh) warnings.push('engines 缺 dsh 版本范围')
  if (app.community === true && !(app.install?.tarball || app.install?.file)) warnings.push('社区条目没有可安装包（占位，安装会报 NO_PACKAGE）')
  if (app.install?.tarball && !app.install?.integrity && !app.install?.sha512) warnings.push('有套件包地址但没有 integrity/sha512 校验值')
  return { ok: errors.length === 0, errors, warnings }
}

/** 整份目录：只列出有问题的条目。 */
export function validateCatalog(apps) {
  const list = Array.isArray(apps) ? apps : []
  const issues = []
  let errorCount = 0
  let warningCount = 0
  for (const app of list) {
    const r = validateCatalogEntry(app)
    if (r.errors.length || r.warnings.length) issues.push({ id: app?.id ?? '(无 id)', sourceId: app?.sourceId ?? null, errors: r.errors, warnings: r.warnings })
    errorCount += r.errors.length
    warningCount += r.warnings.length
  }
  return { schema: CATALOG_SCHEMA_ID, entries: list.length, errorCount, warningCount, issues }
}

/** 整份目录文档（{ apps } 形状，本地文件 / CI 用）：多报一层文档级错误（apps 不是数组）。 */
export function validateCatalogDocument(doc) {
  if (!doc || typeof doc !== 'object') return { ok: false, errors: ['文档不是对象'], apps: validateCatalog([]) }
  if (!Array.isArray(doc.apps)) return { ok: false, errors: ['apps 不是数组'], apps: validateCatalog([]) }
  const apps = validateCatalog(doc.apps)
  return { ok: apps.errorCount === 0, errors: [], apps }
}
