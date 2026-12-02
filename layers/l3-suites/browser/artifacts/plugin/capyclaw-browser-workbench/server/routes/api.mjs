/**
 * 工作台 API（/api/*）：可视化工作台的数据面。
 *
 * F2 每会话隔离：getEngine(req) 按请求所属会话（/s/<sid> 段，由 createSessionDispatch
 * 缝入 req.sessionId）现场解析到那个会话自己的引擎；兼容旧 {engine} 单实例注入。
 * 只暴露观察、实时画面与轻控制：状态 / 实时帧（SSE）/ 快照 / 标签页 / 导航 / 远端输入 / 关闭。
 *
 * /api/live 是本轮新增的关键一条：它把当前活动页的 JPEG 帧用 SSE 推给侧栏，
 * 侧栏再把鼠标键盘经 /api/input 回放成真实输入——于是「浏览器在 DSH 侧栏里」
 * 是真的可交互，不再是一张 1.2s 刷新一次的截图。
 */
import { readBody, send } from '../http-utils.mjs'

function sendEngineError(req, res, error) {
  const status = error?.code === 'ENGINE_LAUNCH_FAILED' ? 503 : 400
  send(req, res, status, {
    ok: false,
    error: { code: error?.code || 'INTERNAL', message: error?.message || String(error), hint: error?.hint || '' },
  })
}

/** SSE 一条消息：JS 里的 JSON，避免帧里出现裸换行把事件流切坏。 */
function sseFrame(frame) {
  return `data: ${JSON.stringify({ t: frame.tab, w: frame.width, h: frame.height, img: frame.data })}\n\n`
}

export function createApiRoutes({ engine: fallbackEngine, getEngine, embedded }) {
  /* 每请求解析引擎：getEngine 缺省回落到注入的单实例（兼容旧装配/测试）。 */
  const resolveEngine = typeof getEngine === 'function' ? getEngine : () => fallbackEngine
  return [
    /* GET /api/status —— 引擎状态 + 最近动作（工作台轮询数据源）。 */
    async (req, res, u) => {
      if (u.pathname !== '/api/status' || req.method !== 'GET') return false
      try {
        const engine = await resolveEngine(req)
        /* embedded 旗标给 UI：嵌入式强制无头（见 engine.mjs resolveHeadlessPolicy），
         * 「切到有头」按钮在嵌入式隐藏，避免承诺一个不会发生的弹窗。 */
        send(req, res, 200, { ok: true, status: { ...engine.status(), embedded: !!embedded }, actions: engine.actionLog().slice(0, 20) })
      } catch (error) {
        sendEngineError(req, res, error)
      }
      return true
    },

    /* GET /api/live —— 活动页实时帧（text/event-stream）。
     * 客户端一断开就退订，引擎随即停掉 screencast，不会在没人看时白烧 CPU。 */
    async (req, res, u) => {
      if (u.pathname !== '/api/live' || req.method !== 'GET') return false
      /* 引擎解析（可能触发懒创建/启动）必须包在 try 里：失败时回结构化错误，
         而不是让拒绝冒泡成未处理异常把整个服务进程打崩。 */
      let engine
      try { engine = await resolveEngine(req) } catch (error) { sendEngineError(req, res, error); return true }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-cache, must-revalidate',
        'x-content-type-options': 'nosniff',
        'x-accel-buffering': 'no',
        connection: 'keep-alive',
      })
      res.write(': live\n\n')

      /* 背压：上一次写没冲干净就丢掉这一帧（视频流丢帧不丢语义）。 */
      let blocked = false
      const onFrame = (frame) => {
        if (blocked || res.writableEnded || res.destroyed) return
        blocked = true
        try {
          if (res.write(sseFrame(frame))) blocked = false
          else res.once('drain', () => { blocked = false })
        } catch {
          blocked = true
        }
      }

      const unwatch = engine.watchFrames(onFrame)
      /* 心跳：切到后台标签页时浏览器会节流，长连接需要定期有字节，否则被判定空闲。 */
      const heartbeat = setInterval(() => {
        if (res.writableEnded || res.destroyed) return
        try { res.write(': ping\n\n') } catch { /* 已断开 */ }
      }, 15000)
      heartbeat.unref?.()

      let closed = false
      const stop = () => {
        if (closed) return
        closed = true
        clearInterval(heartbeat)
        try { unwatch() } catch { /* 已退订 */ }
      }
      req.on('close', stop)
      res.on('close', stop)
      res.on('error', stop)   /* 写失败（客户端硬断）也要退订，别留着 screencast 白烧 CPU */
      return true
    },

    /* POST /api/input —— 远端输入回放：{ type: 'pointer'|'key', ... } */
    async (req, res, u) => {
      if (u.pathname !== '/api/input' || req.method !== 'POST') return false
      try {
        const engine = await resolveEngine(req)
        const body = await readBody(req, 64 * 1024)
        const out = await engine.input(body)
        send(req, res, 200, { ok: true, ...out })
      } catch (error) {
        sendEngineError(req, res, error)
      }
      return true
    },

    /* GET /api/screenshot —— 单张实时画面（PNG，不落盘）。SSE 不可用时的兜底。 */
    async (req, res, u) => {
      if (u.pathname !== '/api/screenshot' || req.method !== 'GET') return false
      let engine
      try { engine = await resolveEngine(req) } catch (error) { sendEngineError(req, res, error); return true }
      if (!engine.status().running) {
        send(req, res, 503, {
          ok: false,
          error: { code: 'ENGINE_NOT_RUNNING', message: '浏览器未启动', hint: 'POST /api/navigate 打开一个网址后会自动启动。' },
        })
        return true
      }
      try {
        const png = await engine.screenshotBuffer({})
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
        res.end(req.method === 'HEAD' ? undefined : png)
      } catch (error) {
        sendEngineError(req, res, error)
      }
      return true
    },

    /* GET /api/snapshot —— 当前页面元素快照（与 browser_snapshot 同源）。 */
    async (req, res, u) => {
      if (u.pathname !== '/api/snapshot' || req.method !== 'GET') return false
      try {
        const engine = await resolveEngine(req)
        const out = await engine.snapshot({})
        send(req, res, 200, { ok: true, ...out })
      } catch (error) {
        sendEngineError(req, res, error)
      }
      return true
    },

    /* POST /api/navigate { url } —— 工作台便捷导航（拉起浏览器）。 */
    async (req, res, u) => {
      if (u.pathname !== '/api/navigate' || req.method !== 'POST') return false
      try {
        const engine = await resolveEngine(req)
        const body = await readBody(req, 64 * 1024)
        const out = await engine.navigate({ url: String(body.url || '') })
        send(req, res, 200, { ok: true, tab: out.tab, url: out.url, title: out.title, note: out.note || '', authWall: !!out.authWall })
      } catch (error) {
        sendEngineError(req, res, error)
      }
      return true
    },

    /* POST /api/tabs { action, tab?, url? } —— 标签页切换/新建/关闭/列出。 */
    async (req, res, u) => {
      if (u.pathname !== '/api/tabs' || req.method !== 'POST') return false
      try {
        const engine = await resolveEngine(req)
        const body = await readBody(req, 64 * 1024)
        const out = await engine.tabsAction({ action: body.action || 'list', tab: body.tab, url: body.url })
        send(req, res, 200, { ok: true, ...out })
      } catch (error) {
        sendEngineError(req, res, error)
      }
      return true
    },

    /* POST /api/history { action } —— 工作台的后退/前进/刷新（与 browser_history 同源）。 */
    async (req, res, u) => {
      if (u.pathname !== '/api/history' || req.method !== 'POST') return false
      try {
        const engine = await resolveEngine(req)
        const body = await readBody(req, 64 * 1024)
        const out = await engine.history({ action: String(body.action || 'back') })
        send(req, res, 200, { ok: true, action: out.action, url: out.url, tab: out.tab, note: out.note || '', authWall: !!out.authWall })
      } catch (error) {
        sendEngineError(req, res, error)
      }
      return true
    },

    /* POST /api/control { action: 'close' | 'resume' | 'headless', value? }
     * headless 切完会关掉运行中的浏览器，下次动作按新模式重启（登录态保留）。 */
    async (req, res, u) => {
      if (u.pathname !== '/api/control' || req.method !== 'POST') return false
      try {
        const engine = await resolveEngine(req)
        const body = await readBody(req, 64 * 1024)
        const action = String(body.action || '')
        if (action === 'close') {
          send(req, res, 200, { ok: true, ...(await engine.close()) })
          return true
        }
        if (action === 'resume') {
          /* 重开工作台时恢复上次浏览器（懒启动 + 标签页恢复，不附带新导航）。 */
          send(req, res, 200, { ok: true, ...(await engine.resume()) })
          return true
        }
        if (action === 'headless') {
          const out = await engine.setHeadless(!!body.value)
          send(req, res, 200, { ok: true, ...out })
          return true
        }
        send(req, res, 400, {
          ok: false,
          error: { code: 'ARG_INVALID', message: `不支持 ${action || '(空)'}`, hint: '可用：close / resume / headless' },
        })
      } catch (error) {
        sendEngineError(req, res, error)
      }
      return true
    },

    /* 未知 /api/* —— 列出可用接口。 */
    async (req, res, u) => {
      if (!u.pathname.startsWith('/api/')) return false
      send(req, res, 404, {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `未知接口 ${u.pathname}`,
          hint: '可用：GET /api/status、GET /api/live、GET /api/screenshot、GET /api/snapshot、POST /api/navigate、POST /api/input、POST /api/tabs、POST /api/control',
        },
      })
      return true
    },
  ]
}
