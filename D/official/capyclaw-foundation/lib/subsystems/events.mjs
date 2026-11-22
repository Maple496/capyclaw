/**
 * 进程内事件总线：插件之间唯一的广播通道。
 *
 * 约定：emit 永不因订阅者抛错而中断；错误交给 onError 记录。
 */
export function createEvents({ onError } = {}) {
  const listeners = new Map()

  function on(topic, handler) {
    if (typeof handler !== 'function') throw new TypeError('events.on 需要函数')
    if (!listeners.has(topic)) listeners.set(topic, [])
    listeners.get(topic).push(handler)
    return () => off(topic, handler)
  }

  function once(topic, handler) {
    const dispose = on(topic, (...args) => {
      dispose()
      handler(...args)
    })
    return dispose
  }

  function off(topic, handler) {
    const bucket = listeners.get(topic)
    if (!bucket) return
    const index = bucket.indexOf(handler)
    if (index >= 0) bucket.splice(index, 1)
    if (!bucket.length) listeners.delete(topic)
  }

  function emit(topic, payload) {
    const bucket = listeners.get(topic)
    if (!bucket) return 0
    let delivered = 0
    for (const handler of [...bucket]) {
      try {
        const result = handler(payload)
        delivered++
        /* async 订阅者的 rejection 也要接住：旧实现只 catch 同步抛错，
         * async handler 的 rejected promise 无人处理 → unhandledRejection。 */
        if (result && typeof result.then === 'function') {
          result.catch((error) => onError?.(error, topic))
        }
      } catch (error) {
        onError?.(error, topic)
      }
    }
    return delivered
  }

  return {
    on,
    once,
    off,
    emit,
    topics: () => [...listeners.keys()],
    clear: () => listeners.clear(),
  }
}
