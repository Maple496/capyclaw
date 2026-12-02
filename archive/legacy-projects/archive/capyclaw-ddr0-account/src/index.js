/**
 * @capyclaw/ddr0-account — 用插件接管 DSH「设置 → 账号与余额」的账号提供者。
 *
 * 做法：本包提供 `deepseekAccount` 服务（与内置 deepseek-account 插件同名的
 * 服务键），把内置那一行关掉即可。登录页挂在 DSH 自带 Web 服务的 `/ddr0-account`
 * 前缀下（不再自己监听端口），用户名+密码直接调 ddr0 现有的 `POST /api/auth/login`
 * （含 ALTCHA PoW），资料/余额读 `/api/auth/me`，不碰任何系统文件、也不要求 ddr0
 * 加端点。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { arch, platform, release } from 'node:os'
import { escapeHtml } from '@capyclaw/plugin-kit/util/http'

const ATTEMPT_TTL_MS = 10 * 60 * 1000
const REQUEST_TIMEOUT_MS = 15000
const MAX_POW_NUMBER = 2_000_000
/** 登录页在宿主网页端口上的挂载前缀。 */
const MOUNT = '/ddr0-account'

export const name = 'ddr0-account'
/** 登录页挂在宿主网页端口（ctx.webServer）的前缀下，不自行监听端口。 */
export const inject = ['webServer']

/* 下面三个函数导出仅为本包自测用（loader 只取 apply / inject / name）。 */
export { solveCaptcha, ddr0Login, ddr0Me }

/* ------------------------------------------------------------------ */
/* ddr0 Web API                                                        */
/* ------------------------------------------------------------------ */

/**
 * 合并「单次请求超时」与「插件生命周期」两个 signal：任一 abort 即 abort。
 * node20+ 有 AbortSignal.any；engines 声明 node>=18，故备一个手动桥接（请求结束
 * 或超时触发后清掉两侧监听，不在生命周期 signal 上累积监听）。
 */
function combinedSignal(timeoutMs, external) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!external) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([timeout, external])
  const ac = new AbortController()
  const onAbort = () => ac.abort()
  const cleanup = () => {
    timeout.removeEventListener('abort', onAbort)
    external.removeEventListener('abort', onAbort)
  }
  ac.signal.addEventListener('abort', cleanup, { once: true })
  if (timeout.aborted || external.aborted) { ac.abort(); return ac.signal }
  timeout.addEventListener('abort', onAbort, { once: true })
  external.addEventListener('abort', onAbort, { once: true })
  return ac.signal
}

/** 单次 HTTP 请求；返回 {status, body}，网络错误抛带 code 的 Error。external 为插件生命周期 signal（可选）。 */
async function requestJson(url, init = {}, external) {
  const response = await fetch(url, {
    ...init,
    redirect: 'error',
    signal: combinedSignal(REQUEST_TIMEOUT_MS, external),
  })
  const text = await response.text()
  let body
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  return { status: response.status, ok: response.ok, body, text }
}

/** 取一个 ALTCHA 挑战并暴力求解 number。 */
async function solveCaptcha(origin, external) {
  const { ok, status, body } = await requestJson(`${origin}/api/auth/captcha-challenge`, {}, external)
  if (!ok || !body || typeof body.challenge !== 'string' || typeof body.salt !== 'string') {
    throw new Error(`captcha-unavailable:${status}`)
  }
  const target = body.challenge
  const salt = body.salt
  const max = Math.min(Number(body.maxnumber) || 100_000, MAX_POW_NUMBER)
  let number = -1
  for (let n = 0; n < max; n += 1) {
    const digest = createHash('sha256').update(`${salt}${n}`).digest('hex')
    if (digest === target) {
      number = n
      break
    }
  }
  if (number < 0) throw new Error('captcha-unsolved')
  return Buffer.from(JSON.stringify({
    algorithm: 'SHA-256',
    challenge: target,
    number,
    salt,
    signature: body.signature,
  })).toString('base64')
}

/** 用户名+密码登录 ddr0；返回会话 token。 */
async function ddr0Login(origin, username, password, external) {
  const altcha = await solveCaptcha(origin, external)
  const { ok, status, body } = await requestJson(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
    body: JSON.stringify({ username, password, altcha }),
  }, external)
  if (status === 429) throw new Error('登录尝试过于频繁，请稍后再试')
  if (!ok) {
    const detail = body && typeof body.detail === 'string' ? body.detail : ''
    throw new Error(detail || `登录失败（HTTP ${status}）`)
  }
  const token = body && body.session_token
  if (typeof token !== 'string' || token === '') throw new Error('登录响应缺少 session_token')
  return token
}

/** 读当前账号资料（含 points 余额）。 */
async function ddr0Me(origin, session, external) {
  const { ok, status, body } = await requestJson(`${origin}/api/auth/me`, {
    headers: { 'x-session-token': session },
  }, external)
  if (status === 401 || status === 403) return { unauthorized: true }
  if (!ok || !body || typeof body !== 'object') throw new Error(`profile-failed:${status}`)
  // ddr0 的 /api/auth/me 对游客也返回 200（id=null 的 guest 载荷），
  // 所以「会话无效/被吊销」必须按 id 缺失判断，否则会显示成空资料。
  if (body.id === null || body.id === undefined) return { unauthorized: true }
  return { me: body }
}

async function ddr0Logout(origin, session, external) {
  try {
    await requestJson(`${origin}/api/auth/logout`, {
      method: 'POST',
      headers: { 'x-session-token': session, 'x-requested-with': 'XMLHttpRequest' },
    }, external)
  } catch {
    /* 退出登录的远端失败不影响本地清理 */
  }
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function htmlPage(title, body) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
 :root{color-scheme:dark}
 *{box-sizing:border-box}
 body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
   background:#141414;color:#eee;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}
 .card{width:100%;max-width:380px;padding:28px 26px;border:1px solid #2e2e2e;border-radius:14px;background:#1b1b1b}
 h1{margin:0 0 4px;font-size:19px;font-weight:600}
 p.sub{margin:0 0 20px;color:#9a9a9a;font-size:13px}
 label{display:block;margin:14px 0 6px;font-size:13px;color:#c9c9c9}
 input{width:100%;padding:10px 12px;border:1px solid #3a3a3a;border-radius:8px;background:#121212;color:#eee;font-size:15px}
 input:focus{outline:none;border-color:#5a5a5a}
 button{margin-top:20px;width:100%;padding:11px 14px;border:0;border-radius:8px;background:#f2f2f2;color:#111;
   font-size:15px;font-weight:600;cursor:pointer}
 button:disabled{opacity:.6;cursor:progress}
 .err{margin-top:14px;padding:10px 12px;border-radius:8px;background:#3a1d1d;color:#ffb4b4;font-size:13px}
 .ok{margin-top:14px;padding:10px 12px;border-radius:8px;background:#16301f;color:#9be2b4;font-size:13px}
 .foot{margin-top:18px;color:#6f6f6f;font-size:12px;text-align:center}
</style></head><body><div class="card">${body}</div></body></html>`
}

/* ------------------------------------------------------------------ */
/* 插件                                                                */
/* ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  const origin = String(process.env.DDR0_ACCOUNT_ORIGIN || config.origin || 'https://ddr0.com').replace(/\/+$/, '')
  const webServer = ctx.webServer
  if (!webServer || typeof webServer.register !== 'function') {
    throw new Error('ddr0-account 需要 ctx.webServer：登录页挂在 DSH 自带 Web 服务的前缀下，不再自行监听端口')
  }

  /** 登录页的绝对地址（宿主 origin + 前缀）；端口由宿主分配，所以每次现读。 */
  function baseUrl() {
    const root = typeof webServer.getOrigin === 'function'
      ? webServer.getOrigin()
      : `http://127.0.0.1:${webServer.port}`
    return `${root}${MOUNT}`
  }

  const profileDir = process.env.DSH_PROFILE_DIR || process.env.DSH_HOME || process.cwd()
  const stateDir = join(profileDir, 'plugin-data', 'ddr0-account')
  const stateFile = join(stateDir, 'state.json')

  /** @type {{account: null | {session: string, userId: string|null, username: string, nickname: string, email: string, avatarUrl: string|null, savedAt: number}}} */
  const state = { account: null }
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (raw && raw.account && typeof raw.account.session === 'string') state.account = raw.account
  } catch {
    /* 首次运行没有状态文件 */
  }

  /** 插件生命周期：dispose 时 abort 全部 in-flight fetch，并唤醒泊起的 watch。 */
  const lifetime = new AbortController()
  let disposed = false
  /** 泊在 wake Promise 上的 watch 生成器的 resume 函数（dispose 时统一唤醒）。 */
  const parked = new Set()

  function persist() {
    if (disposed) return   // 卸载后不再写凭据文件（迟到的登录响应不得落盘）
    try {
      mkdirSync(dirname(stateFile), { recursive: true })
      writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 })
    } catch (error) {
      console.error('[ddr0-account] 无法写入状态文件', error && error.message)
    }
  }

  /** 活动中的登录尝试（内存态）。 */
  let attempt = null
  const listeners = new Set()
  function notify() {
    if (disposed) return
    for (const listener of listeners) listener()
  }

  function isSettled(view) {
    return view !== null && ['succeeded', 'cancelled', 'failed', 'expired'].includes(view.phase)
  }

  function attemptView() {
    if (attempt === null) return null
    if (!isSettled(attempt) && Date.now() > attempt.expiresAt) {
      attempt = { ...attempt, phase: 'expired', authorizeUrl: undefined }
    }
    const { id, phase, authorizeUrl, expiresAt, errorCode } = attempt
    return {
      id,
      phase,
      ...(authorizeUrl === undefined ? {} : { authorizeUrl }),
      expiresAt,
      ...(errorCode === undefined ? {} : { errorCode }),
    }
  }

  function accountView() {
    return {
      status: state.account === null ? 'signed-out' : 'credential-stored',
      links: {
        usageUrl: `${origin}/usage`,
        topUpUrl: `${origin}/top_up`,
      },
      // 登录成功后 attempt 就过期了：账号已落地，面板不该再看到「进行中」的登录。
      attempt: attempt === null || (state.account !== null && attempt.phase === 'succeeded') ? null : attemptView(),
    }
  }

  /**
   * 面板的联系人取值：客户端只认 contact，且空值会显示「账号资料暂不可用」。
   * ddr0 用户常常没有邮箱/手机号，所以按 邮箱 → 手机号(脱敏) → 用户名 回退。
   */
  function contactOf(me) {
    const email = typeof me.email === 'string' ? me.email.trim() : ''
    if (email !== '') return email
    const phone = [me.mobile, me.mobile_number].find((value) => typeof value === 'string' && value.trim() !== '')
    if (phone) return phone.trim().replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2')
    const username = typeof me.username === 'string' ? me.username.trim() : ''
    return username === '' ? null : username
  }

  function profileProjection(me) {
    const name = (typeof me.nickname === 'string' && me.nickname)
      || (typeof me.username === 'string' && me.username)
      || null
    const contact = contactOf(me)
    const avatarUrl = (typeof me.avatar_url === 'string' && me.avatar_url) || null
    const id = me.id === null || me.id === undefined ? null : String(me.id)
    return { id, name, contact, avatarUrl }
  }

  function unauthorized() {
    if (disposed) return null   // 卸载后迟到的 401 不再改状态/发事件
    state.account = null
    persist()
    attempt = null
    notify()
    ctx.emit('deepseek-account/session-expired')
    return null
  }

  const service = {
    async getState() {
      return accountView()
    },

    async getProfile() {
      if (state.account === null) return null
      try {
        const result = await ddr0Me(origin, state.account.session, lifetime.signal)
        if (disposed) return { status: 'failed' }
        if (result.unauthorized) return unauthorized()
        return { status: 'ready', value: profileProjection(result.me) }
      } catch (error) {
        console.error('[ddr0-account] getProfile 失败', error && error.message)
        return { status: 'failed' }
      }
    },

    async getBalance() {
      if (state.account === null) return null
      try {
        const result = await ddr0Me(origin, state.account.session, lifetime.signal)
        if (disposed) return { status: 'failed' }
        if (result.unauthorized) return unauthorized()
        const points = Number(result.me.points) || 0
        return {
          status: 'ready',
          value: [{ currency: 'CNY', balance: (points / 100).toFixed(2) }],
          bonusWallets: [],
        }
      } catch (error) {
        console.error('[ddr0-account] getBalance 失败', error && error.message)
        return { status: 'failed' }
      }
    },

    async getUnnotifiedBonuses() {
      return null
    },

    async ackBonusNotified() {
      return false
    },

    async startSignIn() {
      if (disposed) return accountView()
      if (state.account !== null) return accountView()
      if (attempt !== null && !isSettled(attempt) && Date.now() <= attempt.expiresAt) {
        return accountView()
      }
      const id = randomUUID()
      attempt = {
        id,
        phase: 'initializing',
        createdAt: Date.now(),
        expiresAt: Date.now() + ATTEMPT_TTL_MS,
        authorizeUrl: `${baseUrl()}/login?attempt=${encodeURIComponent(id)}`,
        errorCode: undefined,
      }
      notify()
      attempt = { ...attempt, phase: 'waiting-browser' }
      notify()
      return accountView()
    },

    async cancelSignIn(id) {
      if (disposed) return accountView()
      if (attempt !== null && attempt.id === id && !isSettled(attempt)) {
        attempt = { ...attempt, phase: 'cancelled', authorizeUrl: undefined }
        notify()
      }
      return accountView()
    },

    async signOut() {
      if (disposed) return accountView()
      const session = state.account && state.account.session
      state.account = null
      attempt = null
      persist()
      notify()
      if (session) void ddr0Logout(origin, session, lifetime.signal)
      return accountView()
    },

    async *watch(signal) {
      let pending = 0
      let wake = null
      const resume = () => {
        if (wake !== null) {
          const r = wake
          wake = null
          r()
        }
      }
      const onChange = () => {
        pending += 1
        resume()
      }
      const onAbort = () => resume()
      parked.add(resume)
      listeners.add(onChange)
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        while (!disposed && !signal.aborted) {
          pending = 0
          yield accountView()
          if (disposed || signal.aborted) break
          if (pending === 0) {
            await new Promise((resolve) => { wake = resolve })
          }
        }
      } finally {
        parked.delete(resume)
        listeners.delete(onChange)
        signal.removeEventListener('abort', onAbort)
      }
    },

    /** 账号模式不参与模型推理路由：即使被问到也不外泄 token。 */
    async resolveToken() {
      return undefined
    },

    async rejectToken() {
      /* 不使用账号 token 发起模型请求，无需处理 */
    },

    async getPlatformSession() {
      return null
    },

    async getDeviceIdentity() {
      return { osVersion: `${platform()}-${arch()}-${release()}` }
    },
  }

  /* -------------------------- 登录页 HTTP -------------------------- */

  /** 最近一次服务方法抛出的错误（诊断用，GET /last-error 可读）。 */
  let lastError = null
  for (const key of ['getState', 'getProfile', 'getBalance', 'getUnnotifiedBonuses', 'ackBonusNotified', 'startSignIn', 'cancelSignIn', 'signOut']) {
    const original = service[key]
    if (typeof original !== 'function') continue
    service[key] = async (...args) => {
      try {
        return await original.apply(service, args)
      } catch (error) {
        lastError = {
          at: new Date().toISOString(),
          method: key,
          message: String((error && error.message) || error),
          stack: String((error && error.stack) || '').split('\n').slice(0, 4).join(' | '),
        }
        console.error(`[ddr0-account] ${key} 失败`, lastError.message)
        throw error
      }
    }
  }

  /* 宿主按最长前缀匹配后仍把完整 URL 交过来，所以这里自己裁 MOUNT。 */
  async function handler(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    let pathname = url.pathname
    if (pathname === MOUNT || pathname.startsWith(`${MOUNT}/`)) pathname = pathname.slice(MOUNT.length) || '/'
    const sendHtml = (status, body) => {
      res.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      res.end(body)
    }

    if (req.method === 'GET' && pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, signedIn: state.account !== null }))
      return
    }

    if (req.method === 'GET' && pathname === '/last-error') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ lastError, attempt: attemptView() }))
      return
    }

    if (req.method === 'GET' && pathname === '/login') {
      const id = url.searchParams.get('attempt') || ''
      if (attempt === null || attempt.id !== id || isSettled(attempt) || Date.now() > attempt.expiresAt) {
        sendHtml(410, htmlPage('登录已失效', '<h1>登录已失效</h1><p class="sub">回到 DSH 设置页重新点「登录」。</p>'))
        return
      }
      sendHtml(200, loginForm({ id, message: '', username: '' }))
      return
    }

    if (req.method === 'POST' && pathname === '/login') {
      if (disposed) {
        sendHtml(410, htmlPage('登录已失效', '<h1>登录已失效</h1><p class="sub">插件已卸载，回到 DSH 设置页重新点「登录」。</p>'))
        return
      }
      // 按字节收集再整体解码：逐块 toString 会把跨块的多字节 UTF-8 字符（中文用户名）截坏。
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        chunks.push(buf)
        size += buf.length
        if (size > 4096) break
      }
      const raw = Buffer.concat(chunks).toString('utf8')
      const form = new URLSearchParams(raw)
      const id = form.get('attempt') || ''
      const username = (form.get('username') || '').trim()
      const password = form.get('password') || ''
      if (attempt === null || attempt.id !== id || isSettled(attempt) || Date.now() > attempt.expiresAt) {
        sendHtml(410, htmlPage('登录已失效', '<h1>登录已失效</h1><p class="sub">回到 DSH 设置页重新点「登录」。</p>'))
        return
      }
      if (username === '' || password === '') {
        sendHtml(400, loginForm({ id, message: '请输入账号和密码', username }))
        return
      }
      try {
        const session = await ddr0Login(origin, username, password, lifetime.signal)
        const me = await ddr0Me(origin, session, lifetime.signal)
        if (disposed) {
          // 卸载发生在登录往返期间：凭据不落盘，远端会话顺手注销。
          void ddr0Logout(origin, session, undefined)
          sendHtml(410, htmlPage('登录已失效', '<h1>登录已失效</h1><p class="sub">插件已卸载，本次登录未保存。</p>'))
          return
        }
        if (me.unauthorized) throw new Error('登录成功但会话不可用，请重试')
        const account = {
          session,
          userId: me.me && me.me.id !== undefined && me.me.id !== null ? String(me.me.id) : null,
          username: (me.me && me.me.username) || username,
          nickname: (me.me && me.me.nickname) || '',
          email: (me.me && me.me.email) || '',
          avatarUrl: (me.me && me.me.avatar_url) || null,
          savedAt: Date.now(),
        }
        state.account = account
        persist()
        attempt = { ...attempt, phase: 'succeeded', authorizeUrl: undefined }
        notify()
        sendHtml(200, htmlPage('登录成功', `<h1>登录成功</h1>
          <p class="sub">已登录 ddr0 账号 <b>${escapeHtml(account.nickname || account.username)}</b>，回到 DSH 即可看到账号与余额。</p>
          <div class="ok">本页面可以关闭。</div>
          <div class="foot">余额：¥${escapeHtml(((Number(me.me.points) || 0) / 100).toFixed(2))}</div>
          <script>setTimeout(() => { try { window.close() } catch {} }, 1200)</script>`))
      } catch (error) {
        console.error('[ddr0-account] 登录失败', error && error.message)
        attempt = { ...attempt, phase: 'waiting-browser', errorCode: 'protocol' }
        notify()
        sendHtml(200, loginForm({ id, message: (error && error.message) || '登录失败，请重试', username }))
      }
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
  }

  function loginForm({ id, message, username }) {
    return htmlPage('登录 ddr0', `
      <h1>登录 ddr0</h1>
      <p class="sub">DSH 的「账号与余额」使用 ddr0.com 账号。凭据只在本机换取会话，不会保存密码。</p>
      ${message ? `<div class="err">${escapeHtml(message)}</div>` : ''}
      <form method="post" action="${MOUNT}/login" autocomplete="on">
        <input type="hidden" name="attempt" value="${escapeHtml(id)}">
        <label for="u">账号或邮箱</label>
        <input id="u" name="username" value="${escapeHtml(username)}" autocomplete="username" autofocus>
        <label for="p">密码</label>
        <input id="p" name="password" type="password" autocomplete="current-password">
        <button type="submit">登录</button>
      </form>
      <div class="foot">首次登录会先做一次人机验证计算（约 1 秒）。</div>`)
  }

  /* 登录页挂在宿主网页端口的前缀下：不新起端口，也就没有占用冲突与端口发现。 */
  ctx.effect(() => webServer.register({ kind: 'prefix', path: MOUNT, handler }), 'ddr0-account: 登录页（宿主同源前缀）')

  const dispose = ctx.provide('deepseekAccount', service)
  ctx.effect(() => () => {
    if (disposed) return   // 幂等
    disposed = true
    lifetime.abort()   // 取消全部 in-flight fetch（资料/余额/登录）
    for (const resume of parked) resume()   // 唤醒泊起的 watch，让其走 finally 退订
    parked.clear()
    listeners.clear()
    if (typeof dispose === 'function') return dispose()
  }, 'ddr0-account: service')

  console.log(`[ddr0-account] ready (origin=${origin}, login page=${baseUrl()}/login)`)
}
