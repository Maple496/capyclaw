/**
 * 会话归属端点：`POST <BASE_PATH>/activate`，body `{ sessionId }`。
 *
 * 编辑器页面在加载和重新聚焦时各报一次「我是哪个会话的窗口」。工具调用不带
 * 会话身份，服务端就靠这个信号决定工具写入落到哪一份 deck——单人单屏时它等于
 * 「用户正在看的那个会话」。
 *
 * 归属即认领（2026-11-27 收口）：这句上报同时也是「这个会话归这扇工作台」的
 * 唯一声明口，所以在这里就把会话模式锁认领掉。此前锁只由工具侧的写闸认领，
 * 于是从「面板挂载」到「第一次写」之间是一段无锁窗口：所有领域的工具都还在
 * 工具面上（实测 session-7fa2abbc：+35s 跨域读了 mail、+66s 第一次写才落锁，
 * 前 6 步占全程 1/3 处于无锁态）。认领提前到面板出现的那一刻，工具面从第一步
 * 就是对的，模型不会先看见一堆别的领域的工具、再被事后收走。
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
       * ok:false + lockedTo。都不影响编辑器的归属上报，只把结果回给前端留痕。 */
      const mode = modeRegistry && kind ? claimOnActivate(sid, kind, modeRegistry) : null
      send(req, res, 200, { ok: true, sessionId: sid, sessions: stores.sessions(), ...(mode ? { mode } : {}) })
      return true
    },
  ]
}