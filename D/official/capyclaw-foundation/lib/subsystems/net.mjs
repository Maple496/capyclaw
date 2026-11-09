/**
 * HTTP 共享宿主：内核持有的唯一监听面。
 *
 * 惰性：第一次有插件挂路由时才创建共享宿主并 listen，
 * 只注册 skill 的插件不会因为装了 foundation 就占一个端口。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

export function createNet(host, config = {}) {
  const http = config.http || {}
  let sharedHost = null
  let listening = null
  let closed = false
  let disposal = null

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
      try {
        listening = Promise.resolve(sharedHost.listen({ port: http.port ?? 0 }))
      } catch (error) {
        listening = Promise.reject(error)
      }
      // compile 阶段就可能开始监听；立即观察拒绝，但 ready 仍返回原始失败。
      void listening.catch(() => {})
    }
    return sharedHost
  }

  function close() {
    if (disposal) return disposal
    closed = true
    disposal = (async () => {
      if (!sharedHost) return
      // listen 失败由 ready/start 报告；清理仍需执行，且 close 失败不能被吞掉。
      await listening.catch(() => {})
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
    ready() {
      ensure()
      return listening
    },
    close,
    dispose: close,
  }
}
