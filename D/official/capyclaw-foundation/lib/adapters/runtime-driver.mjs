/**
 * runtime-driver@1 适配器：把描述符翻译成 broker 的服务规格。
 *
 * 应用侧不 spawn、不管重试、不做健康检查；这些由 service-broker 的 engine 负责。
 * 端口由描述符或内核配置决定，应用不自己选端口。
 */
import { fileURLToPath } from 'node:url'

import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

export const kind = 'runtime-driver@1'

export function createRuntimeDriverAdapter({ host, config, log }) {
  const defaultPort = config.driverPort ?? 'auto'

  return {
    kind,
    compile(impl, mountContext) {
      let enabled = true
      if (typeof impl.when === 'function') {
        try {
          enabled = impl.when({ spec: mountContext.spec, config: mountContext.config }) !== false
        } catch (error) {
          throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
            `runtime-driver when() 失败：${error.message}`, { plugin: mountContext.spec.name, id: impl.id, cause: error })
        }
      }
      if (!enabled) {
        log?.info?.(`[foundation] ${mountContext.spec.name} 跳过 runtime-driver ${impl.id}（when=false）`)
        return { skipped: true, dispose() {} }
      }

      const broker = host.proc()
      if (!broker?.start || !broker?.stop) {
        throw new AbiError(ERROR_CODES.E_CAP_MISSING,
          'ctx.serviceBroker 不可用：无法拉起长驻进程',
          { plugin: mountContext.spec.name, capability: 'os.proc' })
      }
      if (!mountContext?.context?.baseUrl) {
        throw new AbiError(ERROR_CODES.E_BASE_URL_MISSING,
          `插件 ${mountContext.spec.name} 缺少 baseUrl，无法解析 ${impl.entry}`,
          { plugin: mountContext.spec.name })
      }

      const entryPath = fileURLToPath(new URL(impl.entry, mountContext.context.baseUrl))
      const resolvedPort = typeof impl.port === 'function'
        ? impl.port({ spec: mountContext.spec, config: mountContext.config })
        : impl.port
      if (resolvedPort !== undefined && resolvedPort !== 'auto'
        && !(Number.isInteger(resolvedPort) && resolvedPort > 0 && resolvedPort <= 65535)) {
        throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE,
          `runtime-driver port 必须是 1-65535 整数或 "auto"，收到 ${String(resolvedPort)}`,
          { plugin: mountContext.spec.name, id: impl.id, port: resolvedPort })
      }
      const port = resolvedPort ?? defaultPort
      const portArg = impl.portArg || '--port'
      const cmd = [
        process.execPath,
        entryPath,
        portArg,
        port === 'auto' ? '${PORT}' : String(port),
        ...(impl.args || []),
      ]

      /* keepAlive 由声明推导：restart.max===0 表示「不要自动重启」，对应 keepAlive:false。
       * 旧实现恒 true，应用声明 restart:{max:0} 仍被 broker 拉起，切换/回收行为与声明不符。 */
      const keepAlive = !(impl.restart && impl.restart.max === 0)
      const serviceSpec = {
        id: impl.id,
        cmd,
        ports: { main: port },
        url: 'http://127.0.0.1:${PORT}/',
        keepAlive,
      }
      if (impl.health?.path) serviceSpec.healthPath = impl.health.path
      /* 声明的健康期望/超时与重启策略必须透传给 broker，不能被静默丢弃。 */
      if (impl.health?.expect && typeof impl.health.expect === 'object') serviceSpec.expect = impl.health.expect
      if (impl.health?.timeoutMs) serviceSpec.waitMs = impl.health.timeoutMs
      if (impl.restart) serviceSpec.restart = impl.restart
      if (impl.dir) {
        serviceSpec.cwd = fileURLToPath(new URL(impl.dir, mountContext.context.baseUrl))
      }
      const env = impl.env?.({
        spec: mountContext.spec,
        config: mountContext.config,
        os: mountContext.context?.os,
      })
      if (env && typeof env === 'object') serviceSpec.env = env

      let entered = false
      let stopPromise
      return {
        serviceSpec,
        async start({ signal } = {}) {
          entered = true
          const result = await broker.start(serviceSpec, { signal })
          const failure = (result?.errors || []).find((item) => item.id === impl.id)
          if (failure) {
            throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
              `长驻进程 ${impl.id} 启动失败：${failure.error}`, { plugin: mountContext.spec.name, id: impl.id })
          }
          log?.info?.(`[foundation] ${impl.id} 已由 broker 拉起（port ${port}）`)
        },
        dispose() {
          if (!entered) return
          if (!stopPromise) stopPromise = Promise.resolve().then(async () => {
            const result = await broker.stop(impl.id)
            if (result?.stopped === false) {
              throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
                `长驻进程 ${impl.id} 未停止：${result.reason || 'broker rejected stop'}`,
                { plugin: mountContext.spec.name, id: impl.id, result })
            }
            return result
          })
          return stopPromise
        },
      }
    },
  }
}
