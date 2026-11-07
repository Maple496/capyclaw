/**
 * @capyclaw/ddr0-client：foundation ABI 入口。
 *
 * 不再自己 createServer/listen：
 * - http-router 把静态单文件页面和 /api 代理挂到共享宿主 /ddr0；
 * - host-event 在页面开机注入表里写入 __DDR0_API_OVERRIDE，让前端把 /
 *   相对接口请求前缀到 /ddr0，避免根路径与共享宿主冲突。
 */
import { fileURLToPath } from 'node:url'
import { createPlugin, hostEvent, httpRouter } from '@capyclaw/foundation/abi'
import { createProxyHandler } from './lib/proxy.mjs'

const MOUNT = '/ddr0'

function resolveConfig(config = {}) {
  return {
    backendUrl: config.backendUrl || process.env.DSH_DDR0_BACKEND_URL || 'https://ddr0.com',
  }
}

export const { name, inject, apply } = createPlugin({
  name: 'ddr0-client',
  requires: ['os.net@^1'],
  implements: [
    hostEvent({
      event: 'webserver/index-inject',
      handler(table) {
        table.push({ kind: 'global', name: '__DDR0_API_OVERRIDE', value: MOUNT })
      },
    }),
    httpRouter({
      mount: MOUNT,
      routes(app, { config, log }) {
        const staticDir = fileURLToPath(new URL('./static', import.meta.url))
        const proxy = createProxyHandler({ backendUrl: resolveConfig(config).backendUrl, log })

        // 静态单文件页面：/ddr0/ 返回 index.html；其余静态资源按目录读取。
        app.static('/', staticDir, { index: 'index.html' })

        app.use((req, res, url) => {
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Session-Token')
          if (req.method === 'OPTIONS') {
            res.writeHead(200)
            res.end()
            return true
          }
          return proxy(req, res, url)
        })
      },
    }),
  ],
}, import.meta.url)
