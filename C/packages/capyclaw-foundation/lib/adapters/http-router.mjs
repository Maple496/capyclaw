/**
 * http-router@1 适配器：routes(app) 往子 app 上挂路由，内核把子 app 挂到共享宿主的前缀下。
 *
 * 前缀冲突由 service-host 的 sharedHost.mount 检测（重复前缀直接抛错），
 * 应用侧不接触 server、不选端口。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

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
      try {
        impl.routes(app, { spec, config, log, os: context?.os })
      } catch (error) {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          `路由注册失败：${error.message}`, { plugin: spec.name, cause: error })
      }

      let unmount
      try {
        unmount = net.mount(impl.mount, app)
      } catch (error) {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          `挂载前缀 ${impl.mount} 失败：${error.message}`, { plugin: spec.name, prefix: impl.mount, cause: error })
      }

      log?.debug?.(`[foundation] ${spec.name} 路由挂到 ${impl.mount}`)
      return {
        app,
        start: () => net.ready(),
        dispose: () => {
          if (typeof unmount === 'function') unmount()
        },
      }
    },
  }
}
