/**
 * 工作台装配：能力注册 → MCP/HTTP 服务 → 能力描述符发布 → surface。
 *
 * 结构照 mail 套件（layers/l3-suites/mail/workbench/lib/workbench.mjs）：
 * 工具面与 HTTP 状态快照共用同一个 LinuxPool 实例，状态只有一份实现。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { send, readBody, httpStatusFor } from '@capyclaw/plugin-kit/service/http'
import { createWorkbenchMcp, attachMcpRoute } from '@capyclaw/suite-kit/mcp'
import { createKernelPool, LinuxError, SUITE, DOMAIN } from './vm.mjs'
import { createLinuxCapabilities, ROUTING } from './tools.mjs'
import { registerLinuxDescriptors, LINUX_CONTRACT_VERSION } from './descriptors.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI_DIR = path.join(HERE, '..', 'ui')

/**
 * 异常 → HTTP 状态码。状态码映射本身在 plugin-kit 里（三个套件共用一张表），
 * 这里只列 unkernel 自己的领域码——**只列现在真的会抛的**：工具面只剩终端，
 * 文件/挂载/网络开关那批 code（mount_denied / net_disabled / file_too_large…）
 * 已经不存在，留着只是噪音。
 */
const HTTP_DOMAIN_CODES = {
  unsupported: 503,
  sdk_unavailable: 503,
  distro_offline: 503,
  distro_failed: 503,
  distro_missing: 503,
  disposed: 503,
  boot_timeout: 504,
  poweroff_timeout: 504,
}


function hintFor(code) {
  if (code === 'unsupported') return '当前宿主运行时不支持 unkernel（需要 JSPI）：终端起不来，看宿主日志'
  return ''
}

export function createLinuxWorkbench({
  toolHost,
  serviceHost,
  config = {},
  dataDir,
  dataDirSource = '',
  sdkLoader,
  log,
} = {}) {
  const version = config.version || '0.1.0'
  const mountPath = config.mountPath || '/capyclaw/linux'
  const pool = createKernelPool({ config, dataDir, dataDirSource, sdkLoader, log })
  const { capabilities, surface } = createLinuxCapabilities({ toolHost, pool, config: { ...config, mountPath } })
  /*
   * domain 必须等于套件 slug（'unkernel'），不能写成 'linux'。
   *
   * 会话模式锁的 kind 由「谁认领」决定：展示墙（/capyclaw/wall）按 surfaces 行的 slug 认领，
   * 而 slug 就是套件名 unkernel。mode-gate 的可见性判据是 domain === lock，于是
   * 锁了「unkernel」的会话看不见任何 domain 为「linux」的工具——只剩一个空工具面。
   * 事故现场（2026-11-30 session-bd22f09f）：模型拿不到 linux_term_exec，改走 HTTP MCP
   * 才把命令送进终端。命名只能有一份：套件叫 unkernel，domain 就叫 unkernel；
   * 'linux' 只保留在路径、能力名（linux.*）和技能名里。
   * 契约测试 test/workbench.test.mjs 钉住这一条（status.domain === 'unkernel'）。
   */
  const registry = toolHost.createRegistry(capabilities, { domain: DOMAIN, routing: ROUTING })

  const title = 'Linux 沙箱'
  const intro =
    '一套跑在宿主进程里的真 Linux（内核编译成 WebAssembly，用户态是未修改的 aarch64 Alpine）。用它跑 POSIX 脚本、验证 Linux 命令/打包产物、在干净系统里装 apk 包。'
  /* MCP 端点装配归 @capyclaw/suite-kit/mcp（唯一实现）：这里只提供 registry 与说明文案。 */
  const mcpHandler = createWorkbenchMcp({
    toolHost,
    registry,
    name: 'unkernel-workbench',
    version,
    instructions: {
      title,
      intro,
      rules: [
        '只有 linux_term_exec 一个工具：它在持久终端里执行命令，和用户在 /capyclaw/linux/ 上看到的是同一块屏幕。',
        '终端有状态：cd、环境变量、写下的文件都会保留到下一条命令；沙箱空闲 10 分钟自动回收，回收后终端从头开始。',
        '命令默认 60s 超时：长任务用 "> /work/out.log 2>&1 &" 后台跑，再用 "tail -f" 或另起命令读 /work。',
        '宿主可见目录只有 /work；沙箱里的其他位置随沙箱销毁。要在宿主和沙箱之间搬文件，读写 /work。',
        '默认无网络：apk add 之类需要套件配置里开 allowNetwork 并重启宿主。',
        '这不是 WSL/虚拟机：只有 aarch64 用户态，跑不了 x86_64 ELF；也不是完整 VT 仿真，vi/top 在页面上显示不全。',
      ],
    },
  })

  const app = serviceHost.createApp({ id: 'unkernel-workbench', title, version, contractVersion: LINUX_CONTRACT_VERSION })

  const guard = (handler) => async (req, res) => {
    try {
      await handler(req, res)
    } catch (error) {
      const code = error instanceof LinuxError ? error.code : error?.code || 'internal'
      send(req, res, httpStatusFor(code, HTTP_DOMAIN_CODES, 502), {
        ok: false,
        error: error?.message || String(error),
        code,
        hint: (error instanceof LinuxError ? error.hint : '') || hintFor(code),
      })
    }
  }

  /*
   * 只读诊断面只留一个 /api/status：运行时/JSPI/镜像/dataDir 来源/limits 全在里面。
   * 过去还有 /api/limits 与 /api/files——前者与 status.limits 完全重复，后者和终端里的
   * `ls -l /work` 是同一件事，两份实现只会漂移，已删。
   */
  app.get('/api/status', guard(async (req, res) => {
    send(req, res, 200, await pool.status())
  }))

  /* ---- 交互式终端（pty）：SSE 输出 + POST 输入/尺寸/关闭；这是唯一的执行入口 ---- */
  app.post('/api/term/open', guard(async (req, res) => {
    const body = await readBody(req)
    const term = await pool.openTerm(body?.name || 'default', { cols: body?.cols, rows: body?.rows })
    send(req, res, 200, { ok: true, term: pool.termInfo(term.name) })
  }))

  app.get('/api/term/stream', guard(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const name = url.searchParams.get('name') || 'default'
    const since = Number(url.searchParams.get('since') || 0)
    if (!pool.termInfo(name)) {
      send(req, res, 404, { ok: false, code: 'not_found', error: '没有终端，先 POST /api/term/open' })
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    const writeEvent = (event, data) => {
      if (res.writableEnded || res.destroyed) return
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    const unsubscribe = pool.termSubscribe(name, {
      sinceBytes: Number.isFinite(since) ? since : 0,
      onData: (buf) => writeEvent('data', { b64: Buffer.from(buf).toString('base64') }),
      onEnd: (exit) => {
        writeEvent('end', { exit: exit || null })
        res.end()
      },
    })
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return
      res.write(': ping\n\n')
    }, 15000)
    req.on('close', () => {
      clearInterval(heartbeat)
      if (unsubscribe) unsubscribe()
    })
  }))

  /*
   * 终端快照（非流式）：SSE 是长连接，任何「探测/脚本读一眼」都会被挂死。
   * 这个端点同步返回缓冲区里已有的字节（base64 + 文本），是 AI 与自动化验证的读路径。
   */
  app.get('/api/term/buffer', guard(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const name = url.searchParams.get('name') || 'default'
    const since = Number(url.searchParams.get('since') || 0)
    const info = pool.termInfo(name)
    if (!info) {
      send(req, res, 404, { ok: false, code: 'not_found', error: '没有终端，先 POST /api/term/open' })
      return
    }
    const chunks = []
    const unsubscribe = pool.termSubscribe(name, {
      sinceBytes: Number.isFinite(since) ? since : 0,
      onData: (buf) => chunks.push(Buffer.from(buf)),
    })
    if (typeof unsubscribe === 'function') unsubscribe()
    const bytes = Buffer.concat(chunks)
    send(req, res, 200, {
      ok: true,
      name,
      totalBytes: info.totalBytes,
      ended: info.ended,
      exit: info.exit,
      bytes: bytes.length,
      b64: bytes.toString('base64'),
      text: bytes.toString('utf8'),
    })
  }))

  app.post('/api/term/input', guard(async (req, res) => {
    const body = await readBody(req)
    await pool.termWrite(body?.name || 'default', body?.data ?? '')
    send(req, res, 200, { ok: true })
  }))

  app.post('/api/term/resize', guard(async (req, res) => {
    const body = await readBody(req)
    const size = pool.termResize(body?.name || 'default', body?.cols, body?.rows)
    send(req, res, 200, { ok: true, ...size })
  }))

  app.post('/api/term/close', guard(async (req, res) => {
    const body = await readBody(req)
    send(req, res, 200, { ok: true, ...(await pool.termClose(body?.name || 'default')) })
  }))

  attachMcpRoute(app, mcpHandler, { guard })

  app.static('/', UI_DIR)

  return {
    app,
    registry,
    pool,
    mountPath,
    surface,
    version,
    async publishDescriptors(baseUrl, { validate } = {}) {
      return registerLinuxDescriptors(toolHost, { baseUrl, validate })
    },
    async close() {
      try {
        await pool.dispose()
      } catch {
        /* 关闭期异常不影响卸载 */
      }
      try {
        await app.close()
      } catch {
        /* service-host 已先行关闭时忽略 */
      }
    },
  }
}