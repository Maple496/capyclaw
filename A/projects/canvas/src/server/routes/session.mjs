/**
 * 会话归属端点：`POST <BASE_PATH>/activate`，body `{ sessionId }`。
 *
 * 编辑器页面在加载和重新聚焦时各报一次「我是哪个会话的窗口」。无会话身份的
 * 调用（standalone）靠这个信号决定写入落到哪一份 doc——单人单屏时它等于
 * 「用户正在看的那个会话」。带 /s/<sid> 段的请求由 createSessionDispatch 缝入。
 */
import { send, readBody } from '../http-utils.mjs'
import { normalizeSessionId } from '../store/sessions.mjs'

export function createSessionRoutes({ stores, basePath }) {
  return [
    async (req, res, u) => {
      if (u.pathname !== `${basePath}/activate`) return false
      if (req.method !== 'POST') {
        send(req, res, 405, { ok: false, error: 'POST only' })
        return true
      }
      let body = {}
      try {
        body = await readBody(req, 64 * 1024)
      } catch {
        body = {}
      }
      /* 校验会话 id：空/非法直接 400，不再静默回落旧 active 假装激活成功。 */
      const candidate = body.sessionId || body.session || req.sessionId || ''
      if (!normalizeSessionId(candidate)) {
        send(req, res, 400, { ok: false, error: 'sessionId 必填且需为合法会话 id' })
        return true
      }
      const sid = stores.setActive(candidate)
      send(req, res, 200, { ok: true, sessionId: sid, sessions: stores.sessions() })
      return true
    },
  ]
}