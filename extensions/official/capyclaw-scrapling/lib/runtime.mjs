/**
 * scrapling 纯运行时：不接触 Cordis ctx。
 *
 * 进程内服务走 service-provider；工作台进程走 runtime-driver；
 * 页面注入走 client-panel。工作台固定端口 39640，保证 boot global 先于 broker 就绪。
 */
import { createRequire } from 'node:module'
import { resolveConfig } from '@capyclaw/plugin-kit/config'

import { createCrawler } from './crawler.mjs'
import { createSelectorDocument } from './selectors.mjs'

const requireFromHere = createRequire(import.meta.url)
const { version: PKG_VERSION } = requireFromHere('../package.json')

export const DEFAULT_PORT = 39640

function notImplemented(feature) {
  const error = new Error(
    `[dsh-scrapling] ${feature} 未实现：浏览器渲染与 XPath 依赖外部 Python scrapling 运行时。` +
    '请使用 fetch()/parse()（HTTP 抓取 + CSS 选择器），或另行部署 scrapling 服务后通过 HTTP 调用。',
  )
  error.code = 'NOT_IMPLEMENTED'
  return error
}

export function resolveScraplingConfig(config = {}) {
  const { value: cfg, issues } = resolveConfig(config, {
    envPrefix: 'DSH_SCRAPLING',
    defaults: {
      enabled: true,
      port: DEFAULT_PORT,
      host: '127.0.0.1',
      timeoutMs: 20000,
      workbench: true,
    },
    fields: {
      enabled: { env: 'ENABLED', type: 'boolean' },
      port: { env: 'PORT', type: 'string' },
      host: { env: 'HOST' },
      timeoutMs: { env: 'TIMEOUT_MS', type: 'number' },
      userAgent: { env: 'USER_AGENT' },
      workbench: { env: 'WORKBENCH', type: 'boolean' },
    },
  })
  const port = cfg.port === 'auto' ? 'auto' : Number(cfg.port)
  const servicePort = port === 'auto' || !Number.isInteger(port) || port < 1 || port > 65535
    ? DEFAULT_PORT
    : port
  return { ...cfg, servicePort, issues }
}

export function scraplingEnabled(config = {}) {
  return config.enabled !== false
}

export function scraplingWorkbenchEnabled(config = {}) {
  return config.enabled !== false && config.workbench !== false
}

export function createScraplingRuntime({ config = {}, log }) {
  const cfg = resolveScraplingConfig(config)
  for (const issue of cfg.issues) log?.warn?.(`[dsh-scrapling] 配置: ${issue}`)
  if (cfg.port !== 'auto' && (!Number.isInteger(Number(cfg.port)) || Number(cfg.port) < 1 || Number(cfg.port) > 65535)) {
    log?.warn?.(`[dsh-scrapling] 非法 port=${cfg.port}，回退为默认 ${DEFAULT_PORT}`)
  }
  const crawler = createCrawler({ timeoutMs: cfg.timeoutMs, userAgent: cfg.userAgent })

  const service = {
    async fetch(url, options = {}) {
      const record = await crawler.crawl({
        url,
        timeoutMs: options.timeoutMs,
        userAgent: options.userAgent || options.headers?.['user-agent'],
      })
      if (record.error) {
        const error = new Error(record.error.message)
        error.code = record.error.code
        error.hint = record.error.hint
        throw error
      }
      return { url: record.url, status: record.status, ok: record.ok, headers: {}, html: record.html }
    },
    async fetchWithBrowser() {
      throw notImplemented('fetchWithBrowser')
    },
    parse(html, options = {}) {
      return createSelectorDocument(html, options)
    },
    crawler,
  }

  return {
    cfg,
    service,
    globals: scraplingWorkbenchEnabled(config)
      ? { __DSH_SCRAPLING__: { url: `http://${cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host}:${cfg.servicePort}/`, version: PKG_VERSION } }
      : {},
  }
}

export { PKG_VERSION }
