/**
 * 跨套件调度：经 HTTP MCP tools/call 调提供方套件（标准 §C.2 步骤同构）。
 * 只认描述符条目 {descriptor, baseUrl}，不 import 提供方代码——套件间零耦合。
 * 提供方 MCP 约定：tools/call 的 content[0].text 是可解析 JSON（tool-host 统一序列化）。
 */
export function createDispatcher({ fetchImpl = globalThis.fetch, timeoutMs = 30000 } = {}) {
  function fail(message, cause) {
    const e = new Error(message)
    e.code = 'DISPATCH_FAILED'
    if (cause) e.cause = cause
    return e
  }

  async function callCapability(entry, args = {}) {
    if (!entry?.descriptor) throw fail('缺少能力描述符条目')
    if (!entry.baseUrl) throw fail(`能力 ${entry.descriptor.name} 缺少 baseUrl（提供方未上报调用地址）`)
    const tool = entry.descriptor.tool || entry.descriptor.name
    const url = String(entry.baseUrl).replace(/\/+$/, '') + '/mcp'
    let res
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name: tool, arguments: args } }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      throw fail(`调用 ${tool} 失败（${url}）：${err.message}`, err)
    }
    const data = await res.json().catch(() => null)
    if (!res.ok || !data) throw fail(`调用 ${tool} 返回 HTTP ${res.status}`)
    if (data.error) throw fail(`调用 ${tool} 协议错误：${data.error.message || JSON.stringify(data.error)}`)
    const result = data.result || {}
    const text = (result.content || []).find((c) => c.type === 'text')?.text ?? ''
    if (result.isError) throw fail(`调用 ${tool} 失败：${text || '未知错误'}`)
    let payload
    try { payload = JSON.parse(text) } catch { payload = text }
    if (payload && typeof payload === 'object' && payload.ok === false) {
      throw fail(`调用 ${tool} 失败：${payload.error || 'ok:false'}`)
    }
    return payload
  }

  return { callCapability }
}
