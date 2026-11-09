/**
 * @capyclaw/launchpad：foundation ABI 入口（宿主半）。
 *
 * 启动时做一次只读清单体检；管理界面 URL 由 client-panel 的 prepare 解析，
 * 再通过 webserver/index-inject 注入 __DSH_LAUNCHPAD__。
 * 完整 API/启停能力仍在独立服务 server.mjs（由 broker 拉起）。
 */
import { createPlugin, clientPanel, lifecycleHook } from '@capyclaw/foundation/abi'
import { scanAndAnalyze } from './lib/index.mjs'
import { loadDiscovery, probeHealth, resolveDiscoveryPath } from './lib/status.mjs'

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 从 config/env/discovery 解析 launchpad 管理界面的 URL；服务未就绪返回 ''。 */
async function resolveLaunchpadUrl(config = {}) {
  const explicit = config.url || process.env.DSH_LAUNCHPAD_URL
  if (explicit) {
    const url = String(explicit)
    return url.endsWith('/') ? url : `${url}/`
  }
  const serviceId = config.service || 'launchpad'
  const resolved = resolveDiscoveryPath({ dshHome: config.dshHome })
  const discovery = await loadDiscovery(resolved.file)
  const row = discovery.data?.services?.[serviceId]
  if (!row || row.state !== 'running' || typeof row.url !== 'string' || !row.url) return ''
  const url = row.url.endsWith('/') ? row.url : `${row.url}/`
  for (let i = 0; i < 3; i += 1) {
    const health = await probeHealth(url, '/healthz', 1500)
    if (health.ok) return url
    if (i < 2) await sleep(300)
  }
  return ''
}

export const { name, inject, apply } = createPlugin({
  name: 'launchpad',
  implements: [
    lifecycleHook({
      async onStart({ config = {} }) {
        const startedAt = Date.now()
        try {
          const { inventory } = await scanAndAnalyze({
            roots: config.roots,
            dshHome: config.dshHome,
            includeProfiles: config.includeProfiles !== false,
          })
          const { errors, warnings, manifests: manifestCount, services: serviceCount } = inventory.summary
          const line = `[dsh-launchpad] 启动清单体检：${errors} errors / ${warnings} warnings`
            + `（${manifestCount} 份清单，${serviceCount} 条服务，${Date.now() - startedAt}ms）`
          if (errors > 0) console.error(line)
          else console.log(line)

          const top = inventory.issues.filter((issue) => issue.severity === 'error').slice(0, 5)
          for (const issue of top) {
            console.error(`[dsh-launchpad] ✗ [${issue.code}] ${issue.message}`)
          }
          if (errors > 5) console.error(`[dsh-launchpad] … 还有 ${errors - 5} 个 error，运行 launchpad scan 查看`)

          if (config.strict && errors > 0) {
            const error = new Error(`启动清单有 ${errors} 个 error（dsh-launchpad strict 模式）`)
            error.code = 'LAUNCHPAD_STRICT'
            throw error
          }
        } catch (error) {
          console.error(`[dsh-launchpad] 启动体检失败: ${error.message}`)
          if (config.strict) throw error
        }
      },
    }),
    clientPanel({
      async prepare({ config = {} }) {
        if (config.ui === false) return { url: '' }
        try {
          const url = await resolveLaunchpadUrl(config)
          if (url) console.log(`[dsh-launchpad] 管理界面已注入: ${url}`)
          else console.warn('[dsh-launchpad] 未找到运行中的 launchpad 服务，跳过管理界面注入')
          return { url }
        } catch (error) {
          console.warn(`[dsh-launchpad] 管理界面注入失败: ${error.message}`)
          return { url: '' }
        }
      },
      bootGlobals({ config = {}, state: prepared }) {
        if (config.ui === false || !prepared?.url) return {}
        return { __DSH_LAUNCHPAD__: { url: prepared.url } }
      },
    }),
  ],
}, import.meta.url)
