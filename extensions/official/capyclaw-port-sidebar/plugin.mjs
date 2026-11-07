/**
 * @capyclaw/port-sidebar：foundation ABI 入口（宿主半）。
 *
 * 启动时解析目标并做 bridge 健康守卫；通过 lifecycleHook.onStart 完成后，
 * 再订阅 webserver/index-inject，把 __DSH_PORT_SIDEBAR__ 注入页面开机表。
 * 浏览器半仍是 client/client.js，由 dsh.client 元数据加载。
 */
import { createPlugin, hostEvent, lifecycleHook } from '@capyclaw/foundation/abi'
import { resolveTarget } from './lib/url.mjs'

export const BOOT_GLOBAL = '__DSH_PORT_SIDEBAR__'

const HEALTH_TIMEOUT_MS = 2500

async function probeOnce(url, expected) {
  const healthUrl = String(url).replace(/\/+$/, '') + '/healthz'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS)
  try {
    const res = await fetch(healthUrl, { signal: controller.signal })
    if (!res.ok) return false
    const body = await res.json()
    return !!body && body.bridge === expected
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/* 启动期 workbench 可能比 web 注入晚就绪：有限重试（~4s）后仍不就绪才拒绝注入。 */
async function probeBridge(url, expected, attempts = 7, delayMs = 600) {
  if (!expected) return true
  for (let i = 0; i < attempts; i++) {
    if (await probeOnce(url, expected)) return true
    if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
  return false
}

const state = { target: undefined, ready: false, config: null }

function injectionRows(table) {
  if (!state.ready || state.target === undefined) return
  table.push({ kind: 'global', name: BOOT_GLOBAL, value: state.target })
}

export const { name, inject, apply } = createPlugin({
  name: 'port-sidebar',
  implements: [
    lifecycleHook({
      async onStart({ config }) {
        state.config = config
        const target = resolveTarget(config)
        if (target === undefined) {
          console.warn('[dsh-port-sidebar] 启动时未能解析目标端口地址，本次注入不生效')
          return
        }
        if (config.requireBridge) {
          const ok = await probeBridge(target.url, String(config.requireBridge))
          if (!ok) {
            console.error(`[dsh-port-sidebar] 目标 ${target.url} 不是 ${config.requireBridge}；拒绝注入（避免侧边栏显示错误实例）`)
            return
          }
        }
        state.target = target
        state.ready = true
        console.log(`[dsh-port-sidebar] 侧边栏目标: ${target.url}（bridge=${config.requireBridge || 'any'}，restoreOnBoot: ${target.restoreOnBoot}）`)
      },
    }),
    hostEvent({
      event: 'webserver/index-inject',
      handler: injectionRows,
    }),
  ],
}, import.meta.url)
