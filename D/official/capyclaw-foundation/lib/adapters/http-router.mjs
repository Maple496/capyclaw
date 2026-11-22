/**
 * http-router@1 适配器：routes(app) 往子 app 上挂路由，内核把子 app 挂到共享宿主的前缀下。
 *
 * 前缀冲突由 service-host 的 sharedHost.mount 检测（重复前缀直接抛错），
 * 应用侧不接触 server、不选端口。
 *
 * 增量（STANDARD v2 V2-1/V2-4 配套，纯向后兼容）：
 *   - routes 第二参新增 service(name)：跨隔离探测公共服务（getService），
 *     让路由插件拿到 ctx.workStore 这类驱动提供的服务，而不必私开句柄；
 *   - routes() 返回函数时登记为 disposer：dispose 先 unmount 再调用，
 *     路由层起的定时器/句柄有官方回收点。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'
import { getService } from '../ctx-service.mjs'

export const kind = 'http-router@1'

export function createHttpRouterAdapter({ host, net, log }) {
  return {
    kind,
    compile(impl, { spec, config, context }) {
      const serviceHost = host.http()
      if (!serviceHost?.createApp) {
        throw new AbiError(ERROR_CODES.E_CAP_MISSING,
          'ctx.serviceHost 不可用：无法创建子 app', { plugin: spec.name, capability: 'os.net' })
      }

      const app = serviceHost.createApp({ id: spec.name, title: spec.name })
      const service = (name) => getService(context?.ctx, name)
      let cleanup
      try {
        const returned = impl.routes(app, { spec, config, log, os: context?.os, service })
        if (typeof returned === 'function') cleanup = returned
      } catch (error) {
        /* routes 抛错时 app 已创建：此 entry 尚未入 loader entries，编译回滚够不到，
         * 必须就地回收，否则子 app/句柄泄漏。 */
        try { app.close?.() } catch { /* 尽力回收 */ }
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          `路由注册失败：${error.message}`, { plugin: spec.name, cause: error })
      }

      let unmount
      try {
        unmount = net.mount(impl.mount, app)
      } catch (error) {
        /* mount 失败同样回收已建的 app 与 routes 返回的 cleanup。 */
        try { if (cleanup) cleanup() } catch { /* 尽力回收 */ }
        try { app.close?.() } catch { /* 尽力回收 */ }
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          `挂载前缀 ${impl.mount} 失败：${error.message}`, { plugin: spec.name, prefix: impl.mount, cause: error })
      }

      log?.debug?.(`[foundation] ${spec.name} 路由挂到 ${impl.mount}`)
      return {
        app,
        start: () => net.ready(),
        dispose: () => {
          /* unmount 与 cleanup 都要执行；cleanup 错误不再吞掉（旧实现 log.warn 后
           * 假装成功，loader 会释放 claims 但定时器/句柄实际泄漏）。错误上抛进
           * loader cleanupErrors，保留「失败保留所有权」语义。 */
          const errors = []
          try { if (typeof unmount === 'function') unmount() } catch (error) { errors.push(error) }
          if (cleanup) { try { cleanup() } catch (error) { errors.push(error) } }
          if (errors.length) throw errors[0]
        },
      }
    },
  }
}
