// 歸藏设计 · 统一入口桥（可选依赖）
//
// 目的：作品地址从 `/guizang-design/works/<id>/<file>` 收敛到
// `/s/guizang-design/f/<id>/<file>`，和其他会话产物同一种形状：没有端口、
// 没有插件前缀。
//
// 为什么软加载 `@capyclaw/gateway/lib`：网关是可选的。没装它时本插件必须
// 照旧可用，所以失败就把 `gateway` 留成 null、调用方走老路径；从 profile
// 去掉 gateway 后老地址立刻恢复，不需要改这里一行代码。
// 另有显式开关 DSH_GUIZANG_GATEWAY=off，给习惯老地址的人用。

const SID = 'guizang-design'

let gateway = null
// 失败不永久缓存：网关可能在宿主进程启动之后才装好（比如 profile 里刚加上、
// 或者安装目录刚补上 node_modules）。缓存一次失败会让整个进程带着「没网关」
// 的结论跑下去，所以只做短退避重试。
let nextRetryAt = 0
const RETRY_MS = 10_000
const published = new Set()

async function load() {
  if (gateway) return gateway
  if (Date.now() < nextRetryAt) return null
  if (String(process.env.DSH_GUIZANG_GATEWAY || '').toLowerCase() === 'off') {
    nextRetryAt = Date.now() + RETRY_MS
    return null
  }
  try {
    gateway = await import('@capyclaw/gateway/lib')
  } catch {
    gateway = null
    nextRetryAt = Date.now() + RETRY_MS
  }
  return gateway
}

export const gatewayReady = () => Boolean(gateway)

/** 作品在网关里的地址。rel 省略时给入口文件。网关未加载时返回 ''。 */
export function gatewayUrl(work, rel = work.entry) {
  if (!gateway || !work?.id) return ''
  const base = gateway.itemUrl(SID, `f/${work.id}`, { dir: true })
  const tail = String(rel || '')
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/')
  return `${base}${tail}`
}

/**
 * 把作品登记进网关（幂等）。返回是否成功；失败不影响老路径。
 * 登记的是作品根目录——作品里的 style.css、output/*.png 都是相对引用。
 */
export async function ensurePublished(work) {
  const lib = await load()
  if (!lib || !work?.root || !work?.id) return false
  if (published.has(work.id)) return true
  try {
    lib.publishStaticItem({
      sid: SID,
      name: work.id,
      dirPath: work.root,
      label: work.title || work.id,
      sessionLabel: '歸藏设计作品',
      workspace: 'guizang-design',
    })
    published.add(work.id)
    return true
  } catch {
    return false
  }
}

export async function ensureAll(works) {
  const lib = await load()
  if (!lib) return false
  await Promise.all(works.map((w) => ensurePublished(w)))
  return true
}

export async function unpublish(id) {
  const lib = await load()
  published.delete(id)
  if (!lib) return false
  try {
    lib.deleteEntry(SID, `f/${id}`)
    return true
  } catch {
    return false
  }
}

/** 仅供测试：重置模块内缓存。 */
export function __reset() {
  gateway = null
  nextRetryAt = 0
  published.clear()
}
