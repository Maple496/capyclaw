/**
 * 会话归属端点：`POST <BASE_PATH>/activate`，body `{ sessionId }`。
 *
 * 编辑器页面在加载和重新聚焦时各报一次「我是哪个会话的窗口」。无会话身份的
 * 调用（standalone）靠这个信号决定写入落到哪一份 doc——单人单屏时它等于
 * 「用户正在看的那个会话」。带 /s/<sid> 段的请求由 createSessionDispatch 缝入。
 *
 * 归属即认领（2026-11-27 收口，与 ppt 同一条规则）：这句上报同时也是「这个会话
 * 归这扇工作台」的声明口，在这里就把会话模式锁认领掉，锁随面板出现而落定，不必
 * 等到第一次写——否则「面板挂载 → 第一次写」之间是一段无锁窗口，别的领域工具
 * 都还在工具面上（实测 session-7fa2abbc 有 6 步、占全程 1/3 处于无锁态）。
 */
import { send, readBody } from '../http-utils.mjs'
import { normalizeSessionId } from '../store/sessions.mjs'
import { claimOnActivate } from '@capyclaw/document-workbench/session-mode'

export function createSessionRoutes({ stores, basePath, modeRegistry = null, kind = '' }) {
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
      /* 认领是尽力而为（见 claimOnActivate）：底座缺席 → skipped；已固化为别种 →
       * ok:false + lockedTo。都不影响归属上报本身。 */
      const mode = modeRegistry && kind ? claimOnActivate(sid, kind, modeRegistry) : null
      send(req, res, 200, { ok: true, sessionId: sid, sessions: stores.sessions(), ...(mode ? { mode } : {}) })
      return true
    },
  ]
}