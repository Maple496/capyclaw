/**
 * HTTP 共享宿主：内核持有的唯一监听面。
 *
 * 惰性：第一次有插件挂路由时才创建共享宿主并 listen，
 * 只注册 skill 的插件不会因为装了 foundation 就占一个端口。
 *
 * 优先同源：宿主提供 `web()`（dsh 即 `ctx.webServer`）时，共享宿主挂到该端口的
 * `http.basePath` 前缀下，**不再新起端口**；只有拿不到 web() 的宿主才独立监听。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

export const DEFAULT_WEB_BASE_PATH = '/plugins/foundation-shared'

/** 等宿主网页端口出现的上限：插件比 webserver fiber 早 settle 时不至于永久独占端口。
 *  这个等待会阻塞插件的 start()，所以刻意保持短；更晚出现的端口由 watchForLateWeb() 补挂。 */
export const WEB_WAIT_MS = Number(process.env.DSH_FOUNDATION_WEB_WAIT_MS) || 4000
const WEB_POLL_MS = 100
/** 独立监听之后再等宿主网页端口的时长：桌面宿主是「先加载全部插件、最后起网页端口」，
 *  它姗姗来迟时要把同一套路由补挂上去，否则站点永远只在自己那个端口上可达。 */
export const WEB_LATE_WAIT_MS = Number(process.env.DSH_FOUNDATION_WEB_LATE_WAIT_MS) || 60000
const WEB_LATE_POLL_MS = 250

export function createNet(host, config = {}) {
  const http = config.http || {}
  let sharedHost = null
  let listening = null
  let closed = false
  let disposal = null
  let embedded = false
  /** listen 的返回值：{ url, port, mode }，说明这次到底挂在哪里。 */
  let info = null
  /** 迟到补挂的轮询是否已启动，以及补挂成功后的 disposer（close 时撤掉）。 */
  let lateWatching = false
  let lateDispose = null
  /** 迟到补挂成功时宿主网页端口的端口号（describe().port 以它为准）。 */
  let webPort = 0

  /** 宿主的网页端口；没有就不返回，调用方一律退化成独立监听。 */
  function webServer() {
    const web = typeof host.web === 'function' ? host.web() : null
    return web && typeof web.register === 'function' ? web : null
  }

  function basePath() {
    const value = http.basePath ?? DEFAULT_WEB_BASE_PATH
    return typeof value === 'string' ? value : DEFAULT_WEB_BASE_PATH
  }

  /** 只有真宿主才值得等：内存宿主（测试）本来就没有网页端口，等只是拖慢启动。 */
  function shouldWaitForWeb() {
    return typeof host.web === 'function' && host.kind !== 'memory'
  }

  /** 诊断用：这次到底把站点挂在了哪里（桌面宿主的 stdout 能在启动日志里看到）。 */
  function logDecision() {
    try {
      console.log(`[foundation] net ${info?.mode || 'unknown'} port=${Number(info?.port) || 0}`
        + ` url=${info?.url || ''} embedded=${embedded} host.web=${typeof host.web === 'function'}`)
    } catch { /* 日志失败不影响监听 */ }
  }

  /**
   * 网页端口迟到时的补救：独立端口已经在跑，但宿主的网页端口随后出现，
   * 就把同一套子 app 再挂到它的 `basePath` 前缀上（同源，浏览器半用相对路径即可）。
   * 只注册一次；注册失败（重复/宿主拒收）只记一笔，不打扰已经可用的独立端口。
   */
  function watchForLateWeb() {
    if (!shouldWaitForWeb() || closed || lateWatching) return
    lateWatching = true
    const deadline = Date.now() + WEB_LATE_WAIT_MS
    void (async () => {
      while (!closed && Date.now() < deadline) {
        const web = webServer()
        if (web) {
          try {
            const prefix = basePath()
            const app = sharedHost?.app
            if (typeof web.register === 'function' && typeof app?.dispatch === 'function') {
              lateDispose = web.register({
                kind: 'prefix',
                path: prefix,
                /* DSH 0.2.2-rc.2 起路由默认 required；本地 app 面无桌面 cookie 会被 401。 */
                auth: 'anonymous',
                handler: (req, res) => app.dispatch(req, res, prefix),
              })
              embedded = true
              webPort = Number(web.port) || 0
              info = { ...(info || {}), mode: 'embedded-late', url: `http://127.0.0.1:${webPort || Number(info?.port) || 0}${prefix}` }
              logDecision()
            }
          } catch (error) {
            console.warn?.(`[foundation] net 补挂 ${basePath()} 失败：${error?.message || error}`)
          }
          return
        }
        await new Promise((resolve) => {
          /* unref：迟到补挂的轮询定时器不得拖住进程退出（最长 60s 的尾延迟）。 */
          const timer = setTimeout(resolve, WEB_LATE_POLL_MS)
          timer.unref?.()
        })
      }
    })().catch(() => {})
  }

  let listeningFailed = false
  let listenOnce = null

  function ensure() {
    if (closed) {
      throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
        '共享 HTTP 宿主已关闭，不能重新挂载或监听', { capability: 'os.net' })
    }
    if (!sharedHost) {
      const serviceHost = host.http()
      if (!serviceHost?.createSharedHost) {
        throw new AbiError(ERROR_CODES.E_CAP_MISSING,
          'ctx.serviceHost 不可用：无法挂载 HTTP 路由', { capability: 'os.net' })
      }
      sharedHost = serviceHost.createSharedHost({ id: http.hostId || 'foundation-shared' })
      // 宿主网页端口可能比本插件晚 settle（cordis 只在服务 fiber 处于 active 时
      // 才把它暴露给 ctx.get），此时立刻退回独立监听会让站点永久脱离同源前缀。
      // 先短暂等待它出现，再决定嵌入还是独立端口；listen 之前挂上的路由不受影响。
      listenOnce = () => {
        listeningFailed = false
        listening = (async () => {
          let web = webServer()
          if (!web && shouldWaitForWeb()) {
            const deadline = Date.now() + WEB_WAIT_MS
            while (!web && Date.now() < deadline && !closed) {
              await new Promise((resolve) => {
                const timer = setTimeout(resolve, WEB_POLL_MS)
                timer.unref?.()
              })
              web = webServer()
            }
          }
          embedded = !!web
          info = await sharedHost.listen(
            web ? { webServer: web, basePath: basePath() } : { port: http.port ?? 0 },
          )
          if (!embedded) watchForLateWeb()
          logDecision()
          return info
        })().catch((error) => {
          /* 一次瞬时 listen 失败不等于永久失败：记下失败态，下一次 ensure/ready 重试
           * 同一个 sharedHost（之前挂上的路由还在），而不是把 rejected promise 永久缓存。 */
          listeningFailed = true
          throw error
        })
        // compile 阶段就可能开始监听；立即观察拒绝，但 ready 仍返回原始失败。
        void listening.catch(() => {})
      }
      listenOnce()
    } else if (listeningFailed && listenOnce && !closed) {
      listenOnce()
    }
    return sharedHost
  }

  function close() {
    if (disposal) return disposal
    closed = true
    disposal = (async () => {
      if (!sharedHost) return
      // listen 失败由 ready/start 报告；清理仍需执行，且 close 失败不能被吞掉。
      // 注意：dispose 在 listen 失败时仍 RESOLVE（错误经 ready/start 上报）——这是
      // 被 network-lifecycle 测试固化的契约，close 不再二次上抛 listen 错，避免
      // 破坏「清理成功即 dispose 成功」的语义。
      await listening.catch(() => {})
      // 迟到补挂的路由要一起撤掉，否则共享宿主关了、宿主网页端口上还留着分发器。
      try {
        lateDispose?.()
      } catch { /* 撤不掉也不能挡住关闭 */ }
      lateDispose = null
      try {
        await sharedHost.close()
      } finally {
        sharedHost = null
      }
    })()
    return disposal
  }

  return {
    ensure,
    mount(prefix, child) {
      return ensure().mount(prefix, child)
    },
    children: () => (sharedHost ? sharedHost.children() : []),
    /** 是否挂到了宿主网页端口（true = 没有新起端口）。 */
    embedded: () => embedded,
    /**
     * 本次监听的实情，供插件拼自己的对外地址：
     *   embedded → origin = `http://host:port/plugins/...`（可与 location.origin 拼相对路径）
     *   独立端口 → origin = `http://127.0.0.1:<port>`（插件的路由挂在它的 MOUNT 上）
     */
    describe() {
      return {
        embedded,
        basePath: basePath(),
        origin: info?.url || '',
        // 迟到补挂时站点实际归宿主网页端口，独立端口只是兜底，不应再报给插件。
        port: embedded && webPort ? webPort : Number(info?.port) || 0,
        mode: info?.mode || '',
      }
    },
    ready() {
      ensure()
      return listening
    },
    close,
    dispose: close,
  }
}
