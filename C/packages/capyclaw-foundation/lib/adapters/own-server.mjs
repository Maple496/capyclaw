/**
 * own-server@1 适配器：通过 Host 的 service-host 托管独立 loopback origin。
 *
 * 应用只提供 handler(req,res,api) 与可选 start/stop；监听、端口、锁、健康检查、
 * 关闭全部由宿主 service-host 负责。适合必须有独立 origin 的凭据中转/代理。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

export const kind = 'own-server@1'

function resolvePort(impl, spec, config, fallback) {
  const value = typeof impl.port === 'function' ? impl.port({ spec, config }) : impl.port
  if (value === 'auto') return 0
  if (Number.isInteger(value) && value >= 0 && value <= 65535) return value
  throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE,
    `own-server port 必须是 0-65535 整数或 "auto"，收到 ${String(value)}`,
    { plugin: spec.name, id: impl.id, port: value, fallback })
}

export function createOwnServerAdapter({ host, log }) {
  return {
    kind,
    compile(impl, { spec, config, context }) {
      const serviceHost = host.http()
      if (!serviceHost?.createApp) {
        throw new AbiError(ERROR_CODES.E_CAP_MISSING,
          'ctx.serviceHost 不可用：无法托管自有 origin',
          { plugin: spec.name, capability: 'os.net' })
      }

      const app = serviceHost.createApp({ id: impl.id, title: spec.name })
      app.use((req, res, url) => {
        try {
          const result = impl.handler(req, res, {
            spec, config, log, os: context?.os, url,
          })
          if (result && typeof result.then === 'function') {
            result.catch((error) => {
              log?.error?.(`[foundation] ${spec.name} own-server handler 失败：${error.message}`)
              if (!res.headersSent) res.writeHead(500)
              res.end(JSON.stringify({ error: 'handler failed' }))
            })
          }
        } catch (error) {
          log?.error?.(`[foundation] ${spec.name} own-server handler 失败：${error.message}`)
          if (!res.headersSent) res.writeHead(500)
          res.end(JSON.stringify({ error: 'handler failed' }))
        }
        return true
      })

      let info
      let started = false
      let stopped = false
      return {
        app,
        async start() {
          started = true
          info = await app.listen({
            port: resolvePort(impl, spec, config),
            host: impl.host,
          })
          if (typeof impl.start === 'function') {
            await impl.start({ app, info, spec, config, log, os: context?.os })
          }
          log?.info?.(`[foundation] ${spec.name} own-server ${impl.id} 监听 ${info.url}`)
        },
        async dispose() {
          if (stopped) return
          stopped = true
          if (typeof impl.stop === 'function') {
            await impl.stop({ app, info, spec, config, log, os: context?.os })
          }
          if (started) await app.close()
        },
      }
    },
  }
}
