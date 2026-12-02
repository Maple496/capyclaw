/**
 * 会话上下文（共享单一真源）：把「这次请求属于哪个会话」带到不经过 HTTP 的深处。
 *
 * 为什么需要它：工作台不再是一份全局 store，而是每会话一份。路由在装配时
 * 只拿到 store 门面，真正用哪一份必须等到**请求发生时**才知道；而桥 / 稿件 /
 * 导入 / 领域 shim 之间的调用链全在同一个请求里。AsyncLocalStorage 让这条链上
 * 的每一层都能读到同一个会话 id，不需要把 sid 逐层透传。
 *
 * 除 HTTP 之外还有一个入口：工具调用。DSH 同进程注册的工具会拿到执行上下文
 * （`exec.agent.session.id`），`bindToolsToCallerSession` 就借它把「调用者会话」
 * 缝进来——工具永远改调用它的那个会话，而不是"用户此刻在看的那个窗口"。
 * 只有在拿不到执行上下文（MCP 传输形态）时，才回落到最近聚焦的窗口。
 *
 * 三个 bridge（ppt/canvas/browser）共用本模块：embedded 形态同进程，ALS 单例
 * 天然按异步链隔离各自的会话上下文，互不串扰。
 */
import { AsyncLocalStorage } from 'node:async_hooks'

const storage = new AsyncLocalStorage()

/** 在指定会话的上下文里跑一段逻辑（await 链与定时器都会继承）。
 *  payload 是对象而非裸字符串：除会话 id 外还携带一个「本请求已钉住的 store」槽位，
 *  让 store 门面在请求内首次访问时解析一次并复用，避免请求中途 active 被别的窗口
 *  /activate 翻转后，同一请求的后续写入改向到另一个会话（跨会话写）。 */
export function runWithSession(sessionId, fn) {
  return storage.run({ sid: String(sessionId || ''), pinned: null }, fn)
}

/** 当前请求所属的会话 id；不在请求里时返回空串。 */
export function currentSession() {
  const value = storage.getStore()
  return value && typeof value.sid === 'string' ? value.sid : ''
}

/** 当前请求的会话上下文对象（{sid, pinned}）；不在请求里时返回 null。
 *  store 门面用它把「本请求用哪一份 store」钉住一次，整个请求复用。 */
export function sessionContext() {
  const value = storage.getStore()
  return value && typeof value === 'object' ? value : null
}

/**
 * 从原生工具调用的执行上下文里取「调用者会话」。
 *
 * DSH 同进程注册的工具会拿到 `exec`（`ctx.tools.register({ execute(args, exec) })`），
 * 其中 `exec.agent.session.id` 就是发起这次工具调用的会话。有了它，工具写入不再
 * 依赖「用户此刻在看哪个窗口」，而是落到**调用它的那个会话**自己的文档上。
 *
 * 拿不到（MCP 传输形态、旧宿主）返回空串，由 store 门面回落到最近聚焦的窗口。
 */
export function sessionFromExec(exec) {
  const sid = exec && exec.agent && exec.agent.session ? exec.agent.session.id : ''
  return typeof sid === 'string' ? sid.trim() : ''
}

/**
 * 把工具实现包一层：有调用者会话就在它的上下文里跑，没有就按原样跑。
 *
 * 为什么包在实现层而不是路由层：工具不经过 HTTP，store 门面拿不到 `req.sessionId`，
 * 只能靠 ALS 把会话缝进去。包装后所有工具都不用改签名。
 */
export function bindToolsToCallerSession(registry) {
  const impls = registry && registry.TOOL_IMPL
  if (!impls || typeof impls !== 'object') return registry
  for (const name of Object.keys(impls)) {
    const impl = impls[name]
    if (typeof impl !== 'function' || impl.__sessionBound) continue
    const bound = (args, exec) => {
      const sid = sessionFromExec(exec)
      /* exec 原样透传：今天的实现体只用 args，但未来若有工具要执行上下文
       * （进度/中止等），不能在这层被静默丢掉。
       * 即使拿不到调用者会话（MCP 传输形态）也建立上下文：store 门面会在本次调用
       * 首次访问时把「最近聚焦窗口」钉住，整个工具执行期间不再随 active 翻转改向。 */
      return runWithSession(sid, () => impl(args, exec))
    }
    bound.__sessionBound = true
    impls[name] = bound
  }
  return registry
}

/**
 * 把所有路由包成一条：先定会话，再按原顺序跑到第一个接手的路由。
 *
 * 顺序必须保持（mcp → assets → editor → import → manuscript → bridge），
 * 否则 bridge 会先把 POST 当桥协议读走。
 */
export function createSessionDispatch(handlers, stores) {
  return async function dispatchSession(req, res, u) {
    const sessionId = String((req && req.sessionId) || (u && u.sessionId) || '')
    /* 打开/刷新某会话的编辑器页面本身就是「用户现在在这个会话里」的信号。
     * 轮询（/watch）不参与，否则两扇窗会互相抢「当前会话」。 */
    if (sessionId && stores && (u.pathname === '/' || u.pathname === '/index.html')) {
      stores.setActive(sessionId)
    }
    return runWithSession(sessionId, async () => {
      for (const handler of handlers) {
        if (await handler(req, res, u)) return true
      }
      return false
    })
  }
}