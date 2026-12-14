/**
 * own-server@1 适配器：托管一个 HTTP 面。
 *
 * 宿主提供 `web()`（dsh 即 `ctx.webServer`）时，这个面挂到宿主网页端口的路径前缀
 * （`impl.mount`，默认 `/plugins/<id>`）下，**不再新起端口**；只有拿不到 web() 的
 * 宿主才退回 service-host 的独立 loopback origin（凭据中转等必须独立 origin 的场景）。
 *
 * 应用只提供 handler(req,res,api) 与可选 start/stop；监听、端口、锁、健康检查、
 * 关闭全部由宿主 service-host 负责。
 *
 * 多前缀形态（`mounts: [{ path, handler }]`，2026-12-02）：一个插件拥有多条互不嵌套的
 * 宿主前缀时（gateway 的 `/s` 与 `/__gateway__`），不需要再走 raw 拿完整 webServer。
 * 多前缀**只支持嵌入宿主网页端口**（独立 origin 只对应单个 app/listen），每前缀直接
 * `webServer.register({ kind:'prefix', path, handler })`，handler 收到完整 req.url；
 * 不依赖 serviceHost 应用对象。没有 webServer 的宿主会明确报 E_CAP_MISSING。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

export const kind = 'own-server@1'

/* 错误响应必须防 write-after-end：handler 已 res.end() 后再失败（流式响应后
 * 异步出错是常见形态）时，再写会抛 ERR_STREAM_WRITE_AFTER_END——在 .catch 回调
 * 里就是未捕获 rejection，可拖垮整个宿主。已结束只记日志；写本身也包 try/catch。 */
function makeFailResponse(spec, log) {
  return (res, error) => {
    log?.error?.(`[foundation] ${spec.name} own-server handler 失败：${error?.message || error}`)
    try {
      if (res.writableEnded || res.destroyed) return
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'handler failed' }))
    } catch (writeError) {
      log?.error?.(`[foundation] ${spec.name} own-server 错误响应写入失败：${writeError?.message || writeError}`)
    }
  }
}

/* 把一次 handler 调用收口成 http 回调：同步抛错与异步 rejection 都走同一个错误响应，
 * 绝不让异常逃出 webServer 的请求分发。 */
function watchHandler(handler, failResponse) {
  return (req, res) => {
    try {
      const result = handler(req, res)
      if (result && typeof result.then === 'function') result.catch((error) => failResponse(res, error))
    } catch (error) {
      failResponse(res, error)
    }
  }
}

function resolvePort(impl, spec, config, fallback) {
  const value = typeof impl.port === 'function' ? impl.port({ spec, config }) : impl.port
  if (value === 'auto') return 0
  if (Number.isInteger(value) && value >= 0 && value <= 65535) return value
  throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE,
    `own-server port 必须是 0-65535 整数或 "auto"，收到 ${String(value)}`,
    { plugin: spec.name, id: impl.id, port: value, fallback })
}

export function createOwnServerAdapter({ host, log }) {
  /* 多前缀：每条前缀直接挂宿主 webServer，不经过 service-host 应用对象。
   * 与单挂载共享同一失败响应约定与释放顺序（stop → 逆序 unmount）。 */
  function compileMultiMount({ impl, mounts, spec, config, context }) {
    const web = typeof host.web === 'function' ? host.web() : null
    if (!web || typeof web.register !== 'function') {
      throw new AbiError(ERROR_CODES.E_CAP_MISSING,
        'ctx.webServer 不可用：多前缀 own-server 只能嵌入宿主网页端口',
        { plugin: spec.name, capability: 'os.web' })
    }
    const failResponse = makeFailResponse(spec, log)
    const paths = mounts.map((mount) => mount.path)
    const unmounts = []
    let started = false
    let stopped = false
    const unmountAll = () => {
      const errors = []
      for (let index = unmounts.length - 1; index >= 0; index -= 1) {
        try { unmounts[index]?.() } catch (error) { errors.push(error) }
      }
      unmounts.length = 0
      return errors
    }
    return {
      app: null,
      embedded: true,
      mounts: paths,
      async start() {
        started = true
        for (const mount of mounts) {
          const dispose = web.register({
            kind: 'prefix',
            path: mount.path,
            /* 与 service-host 同一原因：DSH 0.2.2-rc.2 起路由默认 required，
             * 无桌面会话 cookie 的本地客户端（AI 侧桥、宿主内自检）会被 401。
             * 本面是本地 app 面，显式声明 anonymous（见 service-host 同一处注释）。 */
            auth: 'anonymous',
            handler: watchHandler((req, res) => mount.handler(req, res, {
              spec, config, log, os: context?.os, url: req.url, mount: mount.path, embedded: true,
            }), failResponse),
          })
          if (typeof dispose !== 'function') {
            throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
              `own-server 多前缀注册 ${mount.path} 后没有拿到卸载函数`, { plugin: spec.name, id: impl.id })
          }
          unmounts.push(dispose)
        }
        try {
          if (typeof impl.start === 'function') {
            await impl.start({
              app: null, info: { mode: 'embedded-multi', mounts: paths },
              spec, config, log, os: context?.os, embedded: true, mounts: paths, webServer: web,
            })
          }
        } catch (error) {
          unmountAll()
          throw error
        }
        log?.info?.(`[foundation] ${spec.name} own-server ${impl.id} 多前缀挂载 ${paths.join(', ')}`)
      },
      async dispose() {
        if (stopped) return
        stopped = true
        const errors = []
        if (started) {
          try {
            if (typeof impl.stop === 'function') {
              await impl.stop({
                app: null, info: { mode: 'embedded-multi', mounts: paths },
                spec, config, log, os: context?.os, embedded: true, mounts: paths, webServer: web,
              })
            }
          } catch (error) {
            errors.push(error)
          } finally {
            errors.push(...unmountAll())
          }
        }
        if (errors.length > 1) {
          log?.error?.(`[foundation] ${spec.name} own-server dispose 多个错误：${errors.map((e) => e?.message || e).join('；')}`)
        }
        if (errors.length) throw errors[0]
      },
    }
  }

  return {
    kind,
    compile(impl, { spec, config, context }) {
      const mounts = Array.isArray(impl.mounts) ? impl.mounts : []
      if (mounts.length) return compileMultiMount({ impl, mounts, spec, config, context })

      const serviceHost = host.http()
      if (!serviceHost?.createApp) {
        throw new AbiError(ERROR_CODES.E_CAP_MISSING,
          'ctx.serviceHost 不可用：无法托管自有 origin',
          { plugin: spec.name, capability: 'os.net' })
      }

      const app = serviceHost.createApp({ id: impl.id, title: spec.name })
      const web = typeof host.web === 'function' ? host.web() : null
      const canEmbed = !!(web && typeof web.register === 'function')
      const mount = typeof impl.mount === 'string' && impl.mount
        ? impl.mount
        : `/plugins/${impl.id}`
      const failResponse = makeFailResponse(spec, log)
      app.use((req, res, url) => {
        try {
          const result = impl.handler(req, res, {
            spec, config, log, os: context?.os, url, mount, embedded: canEmbed,
          })
          if (result && typeof result.then === 'function') {
            result.catch((error) => failResponse(res, error))
          }
        } catch (error) {
          failResponse(res, error)
        }
        return true
      })

      let info
      let started = false
      let stopped = false
      return {
        app,
        /** true = 挂在宿主网页端口的前缀下，没有新起端口。 */
        embedded: canEmbed,
        mount,
        async start() {
          started = true
          info = await app.listen(canEmbed
            ? { webServer: web, basePath: mount }
            : { port: resolvePort(impl, spec, config), host: impl.host })
          if (typeof impl.start === 'function') {
            await impl.start({ app, info, spec, config, log, os: context?.os, embedded: canEmbed, mount })
          }
          log?.info?.(`[foundation] ${spec.name} own-server ${impl.id} ${canEmbed ? '挂载' : '监听'} ${info.url}`)
        },
        async dispose() {
          if (stopped) return
          stopped = true
          /* 资源闭合必须在 finally：impl.stop 抛错不能跳过 app.close，否则端口/
           * 监听器永久泄漏且 stopped=true 使重试 no-op（HMR 重挂 EADDRINUSE）。
           * 与 service-provider 的 try{stop}finally{withdraw} 同构。错误仍上抛，
           * 让 loader 记 cleanupErrors（保留所有权语义），但资源已经释放。 */
          const errors = []
          try {
            if (typeof impl.stop === 'function') {
              await impl.stop({ app, info, spec, config, log, os: context?.os, embedded: canEmbed, mount })
            }
          } catch (error) {
            errors.push(error)
          } finally {
            if (started) {
              try { await app.close() } catch (error) { errors.push(error) }
            }
          }
          if (errors.length > 1) {
            log?.error?.(`[foundation] ${spec.name} own-server dispose 多个错误：${errors.map((e) => e?.message || e).join('；')}`)
          }
          if (errors.length) throw errors[0]
        },
      }
    },
  }
}
