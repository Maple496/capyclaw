// 本地 mock 的 ddr0 协议面：只跑在 127.0.0.1 的临时端口上，不接触真实 ddr0。
//
// 覆盖插件用到的四个端点（captcha-challenge / login / me / logout），
// 其中 /api/auth/me 可以切换三种形态，用来验证「会话失效」的两条判断路径：
//   'ok'          正常返回用户
//   'unauthorized' 直接 401
//   'guest'       200 + id=null 的游客载荷（ddr0 真实行为，插件必须按 id 缺失判失效）
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'

const DEFAULT_USER = {
  id: 1,
  username: 'station',
  nickname: '站长',
  email: 'root@ddr0.com',
  mobile: null,
  avatar_url: '',
  points: 213500,
}

/**
 * 启一个 ddr0 协议的 mock 服务。
 *
 * @param {object} [options]
 * @param {string} [options.username] 能登录成功的用户名，默认 test
 * @param {string} [options.password] 能登录成功的密码，默认 test
 * @param {object} [options.user] /api/auth/me 返回的用户载荷
 * @param {number} [options.powNumber] captcha 的正确答案，默认 517（求解快）
 * @param {'ok'|'unauthorized'|'guest'} [options.meMode] /api/auth/me 的行为模式
 * @returns {Promise<{url: string, state: object, hits: string[], sessions: Map<string, object>, close: () => Promise<void>}>}
 */
export async function startMockDdr0(options = {}) {
  const username = options.username ?? 'test'
  const password = options.password ?? 'test'
  const user = options.user ?? DEFAULT_USER
  const powNumber = options.powNumber ?? 517

  const state = { meMode: options.meMode ?? 'ok', points: user.points }
  const sessions = new Map()
  const hits = []

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    hits.push(`${req.method} ${url.pathname}`)

    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    }

    if (req.method === 'GET' && url.pathname === '/api/auth/captcha-challenge') {
      const salt = `${randomBytes(4).toString('hex')}_${Math.floor(Date.now() / 1000) + 600}`
      const challenge = createHash('sha256').update(`${salt}${powNumber}`).digest('hex')
      json(200, { algorithm: 'SHA-256', challenge, maxnumber: 100_000, salt, signature: 'mock-signature' })
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      let raw = ''
      for await (const chunk of req) raw += chunk
      let body = {}
      try {
        body = JSON.parse(raw)
      } catch {
        json(400, { detail: 'bad json' })
        return
      }
      // 人机验证必须真的解出来了：解错或没带都拒绝，插件才能证明 PoW 这一环通。
      let altcha = null
      try {
        altcha = JSON.parse(Buffer.from(String(body.altcha ?? ''), 'base64').toString('utf8'))
      } catch {
        altcha = null
      }
      if (!altcha || altcha.number !== powNumber || altcha.algorithm !== 'SHA-256') {
        json(400, { detail: 'altcha 无效' })
        return
      }
      if (body.username !== username || body.password !== password) {
        json(403, { detail: '用户名或密码错误' })
        return
      }
      const token = randomBytes(16).toString('hex')
      sessions.set(token, user)
      json(200, { status: 'ok', username: user.username, session_token: token })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      if (state.meMode === 'unauthorized') {
        json(401, { detail: '未登录' })
        return
      }
      if (state.meMode === 'guest') {
        json(200, { id: null, username: null, email: null, points: 0, is_guest: true })
        return
      }
      const me = sessions.get(String(req.headers['x-session-token'] ?? ''))
      if (!me) {
        json(401, { detail: '未登录' })
        return
      }
      json(200, { ...me, points: state.points })
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
      sessions.delete(String(req.headers['x-session-token'] ?? ''))
      json(200, { status: 'ok' })
      return
    }

    json(404, { detail: 'not found' })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()

  return {
    url: `http://127.0.0.1:${port}`,
    state,
    hits,
    sessions,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
