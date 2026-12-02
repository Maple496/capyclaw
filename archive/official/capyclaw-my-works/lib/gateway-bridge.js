// 我的作品 · 统一入口桥（可选依赖）
//
// 目的：作品地址从 `/my-works/works/<id>/<file>` 收敛到 `/s/my-works/f/<id>/<file>`，
// 这样用户看到的地址里没有端口、也没有插件前缀，和会话产物是同一种形状。
//
// 为什么要软加载：`@capyclaw/gateway` 是可选的。没装它的时候 my-works 必须照旧能用，
// 所以这里用 try/catch 动态 import，失败就把 `gateway` 留成 null，调用方走老路径。
// 反过来也成立：从 profile 里去掉 gateway 后，老地址立刻恢复，不需要改 my-works 一行代码。
//
// 「双写过渡」的意思是：老地址还在（301 过去），新地址同时生效，两边都能访问，
// 等确认没人再用老地址，再把 301 摘掉。

const SID = 'my-works'

let gateway = null
// 失败不永久缓存：网关可能在宿主进程启动之后才装好（比如 profile 里刚加上、
// 或安装目录刚补上 node_modules）。缓存一次失败会让整个进程一直以为没有网关，
// 所以失败后只做短退避，过一会儿再试。
let nextRetryAt = 0
const RETRY_MS = 10_000
// 已经往网关登记过的作品 id：避免每次读 catalog 都重写注册表
const published = new Set()

/** 惰性加载网关库。返回 null 表示没装 gateway（正常降级，不报错）。 */
async function load() {
  if (gateway) return gateway
  if (Date.now() < nextRetryAt) return null
  // 留一个显式开关：有人更习惯老地址时，设 DSH_MYWORKS_GATEWAY=off 就不再 301。
  if (String(process.env.DSH_MYWORKS_GATEWAY || '').toLowerCase() === 'off') {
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

/** 网关是否可用（同步视图；未 load 过时返回 false）。 */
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
 *
 * 登记的是作品的**根目录**而不是单个文件：作品目录里的 style.css、output/*.png
 * 都是相对路径引用的，只发一个文件会让页面掉资源。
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
      sessionLabel: '我的作品',
      workspace: 'my-works',
    })
    published.add(work.id)
    return true
  } catch {
    return false
  }
}

/** 批量登记（catalog 前调用一次）。返回网关是否可用。 */
export async function ensureAll(works) {
  const lib = await load()
  if (!lib) return false
  await Promise.all(works.map((w) => ensurePublished(w)))
  return true
}

/** 从网关注销一个作品（作品被移出作品库时调用）。 */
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
