/**
 * 展示墙的显式认领端点：POST /claim {sid?, kind}。
 *
 * 墙自己零工具、不走懒认领写闸；用户在页面上点选类型时由这里代为认领
 * （explicit:true —— 宿主半据此豁免内容闸，全新会话也能立刻摆出真实工作台）。
 *
 * sid 优先取 body：retarget 之后 iframe 的 URL 可能还带着旧会话段，
 * 页面总是把当前 sid 放进 body；URL 的 /s/<sid> 段（u.sessionId）作兜底。
 *
 * work-store 底座缺席时降级 skipped（不启用模式锁），与
 * @capyclaw/document-workbench/session-mode 的 createSessionModeRegistry 同语义。
 * 认领结果原样回给页面：ok:false 带 lockedTo（已固化）也由页面提示，HTTP 仍 200。
 */
import { readBody } from '../shared/kit/service/http.mjs'

const KIND_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

function replyJson(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

export function createClaimRoute(ctx) {
  return async (req, res, u) => {
    if (req.method !== 'POST' || u.pathname !== '/claim') return false
    let body
    try {
      body = await readBody(req, 64 * 1024)
    } catch (error) {
      replyJson(res, error && error.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: '请求体不是合法 JSON' })
      return true
    }
    const kind = String((body && body.kind) || '')
    if (!KIND_RE.test(kind)) {
      replyJson(res, 400, { ok: false, error: 'kind 必须是 kebab-case 的工作台种类' })
      return true
    }
    const sid = String((body && body.sid) || u.sessionId || '')
    const ws = typeof ctx.getWorkStore === 'function' ? ctx.getWorkStore() : null
    const result = (!ws || typeof ws.claimSessionMode !== 'function')
      ? { ok: true, kind, skipped: true }
      : ws.claimSessionMode(sid, kind, 'wall-workbench', { explicit: true })
    replyJson(res, 200, result)
    return true
  }
}