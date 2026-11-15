/**
 * 上游解析：把「服务 id」换成「此刻真的在服务的 origin」。
 *
 * 关键取舍：URL 里永远不出现端口，注册表里也**不存端口**，只存服务 id。
 * 端口是服务进程的私事（broker 每次启动都可能换号），存下来必然过期；
 * 每次请求现查 `$DSH_HOME/services.json` 才是唯一不会漂的做法。
 * 唯一需要的缓存是为了避免同一页面几十个资源请求打几十次盘——5 秒 TTL
 * 足够吞掉一轮页面加载，又短到「重启服务后刷新一次就生效」。
 */
import fs from 'node:fs'
import path from 'node:path'

import { gatewayHome } from './store.mjs'

const TTL_MS = 5000
let cache = { at: 0, services: null, file: '' }

export function servicesPath() {
  return process.env.DSH_SERVICES_STORE || path.join(gatewayHome(), 'services.json')
}

/** 读 broker 的发现表，容错两种形状（`{services:{}}` 与裸对象）。 */
function readServices(file) {
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const bag = parsed.services && typeof parsed.services === 'object' ? parsed.services : parsed
  const out = {}
  for (const [id, value] of Object.entries(bag)) {
    if (!value || typeof value !== 'object') continue
    const url = typeof value.url === 'string' ? value.url : ''
    if (!url) continue
    out[id] = {
      state: String(value.state || ''),
      url,
      healthPath: typeof value.healthPath === 'string' ? value.healthPath : '/healthz',
      pid: Number(value.pid || 0) || 0,
    }
  }
  return out
}

export function listServices({ fresh = false } = {}) {
  const file = servicesPath()
  const now = Date.now()
  if (!fresh && cache.services && cache.file === file && now - cache.at < TTL_MS) return cache.services
  const services = readServices(file) || {}
  cache = { at: now, services, file }
  return services
}

/** 测试/诊断用：清掉缓存。 */
export function clearServiceCache() {
  cache = { at: 0, services: null, file: '' }
}

/**
 * 服务 id → origin（形如 `http://127.0.0.1:39321`，**不带尾斜杠**）。
 *
 * 只接受 loopback 地址：网关自己就是本机入口，转发到外网等于把本机变成
 * 开放代理，一旦有人能写注册表就是 SSRF。
 *
 * @returns {{ok:true, origin:string, service:object}|{ok:false, status:number, error:string}}
 */
export function resolveService(serviceId) {
  const id = String(serviceId || '').trim()
  if (!id) return { ok: false, status: 500, error: '条目没有绑定服务 id' }
  const services = listServices()
  const service = services[id]
  if (!service) {
    return { ok: false, status: 503, error: `服务 ${id} 不在发现表里（可能还没启动，或已被卸载）` }
  }
  if (service.state && service.state !== 'running') {
    return { ok: false, status: 503, error: `服务 ${id} 当前状态是 ${service.state}，不是 running` }
  }
  let url
  try {
    url = new URL(service.url)
  } catch {
    return { ok: false, status: 503, error: `服务 ${id} 的地址不可解析：${service.url}` }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, status: 502, error: `服务 ${id} 的协议不受支持：${url.protocol}` }
  }
  if (!isLoopbackHost(url.hostname)) {
    return { ok: false, status: 502, error: `服务 ${id} 指向非本机地址（${url.hostname}），网关不转发到外部` }
  }
  return { ok: true, origin: url.origin, service }
}

export function isLoopbackHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host === '::1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

/** 探活（转发失败时给一句能看懂的话，而不是干瘪的 ECONNREFUSED）。 */
export async function probeOrigin(origin, timeoutMs = 1500) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${origin}/healthz`, { signal: controller.signal, redirect: 'manual' })
    return { ok: true, status: res.status }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  } finally {
    clearTimeout(timer)
  }
}
