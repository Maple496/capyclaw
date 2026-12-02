/**
 * 内核池：把 unkernel（真 Linux 内核编译成 WebAssembly）包成工作台可用的 VM 生命周期。
 *
 * 设计要点（都是实测结论，别改回去）：
 * - 必须 `worker: true`：inline 模式下 guest 跑 CPU 活会把宿主事件循环卡死（实测 10s 忙循环
 *   卡死 10s；worker 模式下宿主 10ms 定时器照常 tick）。宿主是 DSH 主进程，卡死 = 整个应用假死。
 * - exec 的 `timeout` 选项**不生效**（实测 timeout:500 仍然跑满 5s 返回 exit 0），必须自己用
 *   AbortSignal 兜：`signal: AbortSignal.timeout(ms)` 生效，报 PtyError code=ABORTED。
 * - 输出超 `maxBuffer` 会**抛错**（PtyError: stdout went over maxBuffer）而不是截断，所以错误
 *   要映射成 output_too_large，提示用户重定向到 /work 文件再 tail。
 * - `/work` 9p 挂载只在 **root** 下可读写（uid 1000 访问同一个 666 挂载点仍 Permission denied，
 *   内核 9p 客户端的权限判定问题），故 exec 默认 user=root、文件工具也按 root 访问。
 * - `poweroff` 是干净停机（exited → {code:0, reason:'halt'}）；`vm.stop()` 只保证「立刻停」，
 *   语义是 stopped by the host。优先 poweroff，超时才 stop()。
 * - 一个线程只能有一个 kernel，多个 VM 各自一个 worker，靠 unkernel 自己隔离。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export const SUITE = 'unkernel'
/* 工具领域名 = 套件 slug。会话模式锁的 kind 来自认领方（展示墙按 slug 认领），
 * mode-gate 判可见性是 domain === lock；两者一旦不同名，锁了 unkernel 的会话就看不见
 * 自己的工具（2026-11-30 session-bd22f09f 事故）。改名要同时改 registry 与契约测试。 */
export const DOMAIN = 'unkernel'

/** 默认限额与开关（可由套件 config 覆盖）。 */
export const DEFAULTS = Object.freeze({
  distro: 'alpine',
  /** 本地镜像路径（离线/固定版本用）；给了就不下载。 */
  distroImage: '',
  /** 镜像缓存目录；空 = UNKERNEL_CACHE_DIR 或 unkernel 默认缓存。 */
  distroCacheDir: '',
  memoryMiB: 256,
  maxVms: 2,
  idleTimeoutMs: 10 * 60_000,
  execTimeoutMs: 60_000,
  maxExecTimeoutMs: 15 * 60_000,
  maxOutputBytes: 1024 * 1024,
  bootTimeoutMs: 180_000,
  guestWorkDir: '/work',
  /** 允许开启网络；默认关（工具面上没有入口，等于永久关闭）。 */
  allowNetwork: false,
  /** 后台空闲回收扫描间隔。 */
  reapIntervalMs: 30_000,
  /** 命令串长度上限（防止把整个文件塞进命令行）。 */
  maxCommandChars: 64_000,
  execUser: 'root',
})

export class LinuxError extends Error {
  constructor(code, message, hint = '') {
    super(message)
    this.name = 'LinuxError'
    this.code = code
    this.hint = hint
  }
}

export const linuxError = (code, message, hint = '') => new LinuxError(code, message, hint)

const isLinuxError = (error) => error instanceof LinuxError

/** 统一把任意异常翻译成 LinuxError（保留原始 message 便于排查）。 */
function wrapError(error, code, hint) {
  if (isLinuxError(error)) return error
  const message = error?.message || String(error)
  const wrapped = linuxError(code, message, hint)
  wrapped.cause = error
  return wrapped
}

/** Windows 上 path.resolve 不认 "/work/x"，先把 guest 路径剥掉。 */
function clamp(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/** 状态里回显的宿主环境线索（只挑目录相关，绝不带 token/密钥）。 */
const ENV_HINTS = [
  'DSH_HOME',
  'DSH_PROFILE',
  'DSH_PROFILE_DIR',
  'DSH_RUNTIME_ROOT',
  'DSH_WORKSPACE',
  'DSH_RUNTIME_ID',
  'UNKERNEL_CACHE_DIR',
]

function envHints() {
  const out = {}
  for (const key of ENV_HINTS) {
    const value = process.env[key]
    if (value) out[key] = value
  }
  return out
}

export function createKernelPool({ config = {}, dataDir, dataDirSource = '', sdkLoader = () => import('unkernel'), log = {} } = {}) {
  const settings = { ...DEFAULTS, ...(config || {}) }
  if (!dataDir) throw new Error('createKernelPool 需要 dataDir（工作台数据目录）')

  const workDir = path.resolve(settings.workDir || path.join(dataDir, 'work'))
  const cacheDir = settings.distroCacheDir || process.env.UNKERNEL_CACHE_DIR || ''
  const info = typeof log.info === 'function' ? log.info : () => {}
  const warn = typeof log.warn === 'function' ? log.warn : () => {}

  /** name → VM 条目 */
  const vms = new Map()
  /** name → 正在启动的 promise（并发 ensure 只启动一次） */
  const booting = new Map()
  let sdkPromise = null
  let supportPromise = null
  let distroPromise = null
  let reaper = null
  let disposed = false

  const sdk = () => {
    sdkPromise ||= Promise.resolve()
      .then(() => sdkLoader())
      .catch((error) => {
        sdkPromise = null
        throw wrapError(
          error,
          'sdk_unavailable',
          'unkernel 依赖加载失败；确认套件 node_modules 里有 unkernel（拼装产物应自带）',
        )
      })
    return sdkPromise
  }

  const limits = () => ({
    maxVms: settings.maxVms,
    idleTimeoutMs: settings.idleTimeoutMs,
    execTimeoutMs: settings.execTimeoutMs,
    maxExecTimeoutMs: settings.maxExecTimeoutMs,
    maxOutputBytes: settings.maxOutputBytes,
    guestWorkDir: settings.guestWorkDir,
    allowNetwork: Boolean(settings.allowNetwork),
  })

  async function checkSupport() {
    supportPromise ||= (async () => {
      const { checkSupport: check } = await sdk()
      const report = await check()
      return {
        ok: Boolean(report?.ok),
        wasm: Boolean(report?.wasm),
        bigint: Boolean(report?.bigint),
        jspi: Boolean(report?.jspi),
        memory64: Boolean(report?.memory64),
        problems: Array.isArray(report?.problems) ? report.problems : [],
      }
    })().catch((error) => {
      supportPromise = null
      throw wrapError(error, 'support_check_failed', '运行时自检失败；把这条信息告诉用户（宿主运行时缺 JSPI/memory64）')
    })
    return supportPromise
  }

  async function distroInfo() {
    const { defaultCacheDir } = await sdk()
    const dir = cacheDir || (typeof defaultCacheDir === 'function' ? defaultCacheDir() : '')
    let images = []
    /** 缓存布局是 <cacheDir>/<sdk 版本>/<镜像>.erofs，所以要连子目录一起扫。 */
    const scan = (base, prefix = '') => {
      const out = []
      let entries = []
      try {
        entries = fs.readdirSync(base, { withFileTypes: true })
      } catch {
        return out
      }
      for (const entry of entries) {
        const full = path.join(base, entry.name)
        if (entry.isDirectory()) {
          if (prefix) continue
          out.push(...scan(full, entry.name))
        } else if (/\.(erofs|img|raw)$/i.test(entry.name)) {
          try {
            const stat = fs.statSync(full)
            out.push({ name: prefix ? `${prefix}/${entry.name}` : entry.name, bytes: stat.size, mtime: stat.mtime.toISOString() })
          } catch {
            /* 读不到就跳过 */
          }
        }
      }
      return out
    }
    try {
      images = scan(dir)
    } catch {
      images = []
    }
    return { name: settings.distro, cacheDir: dir, localImage: settings.distroImage || null, images }
  }

  async function resolveDistro() {
    if (settings.distroImage) {
      if (!fs.existsSync(settings.distroImage)) {
        throw linuxError('distro_missing', `配置的本地镜像不存在：${settings.distroImage}`)
      }
      return settings.distroImage
    }
    distroPromise ||= (async () => {
      const { fetchDistro, defaultCacheDir } = await sdk()
      const options = {}
      if (cacheDir) options.cacheDir = cacheDir
      else if (typeof defaultCacheDir === 'function') options.cacheDir = defaultCacheDir()
      return fetchDistro(settings.distro, options)
    })().catch((error) => {
      distroPromise = null
      const offline = error?.offline === true || /fetch failed|ENOTFOUND|ECONNRESET/i.test(String(error?.message))
      throw wrapError(
        error,
        offline ? 'distro_offline' : 'distro_failed',
        offline
          ? '首次使用要从 GitHub 下载 Alpine 镜像（约 4MB）但网络不可用；可把镜像放进缓存目录，或用 config.distroImage 指向本地镜像'
          : '镜像获取失败；检查缓存目录写权限与配置',
      )
    })
    return distroPromise
  }

  /** 网络只由配置决定（allowNetwork）：工具面没有开关，运行期不可改。 */
  function netSpec() {
    if (!settings.allowNetwork) return null
    const backend = settings.netBackend === 'wisp'
      ? { kind: 'wisp', servers: settings.netServers || [] }
      : { kind: 'direct' }
    const spec = { kind: 'net', backend }
    if (settings.netHostLoopback) spec.hostLoopback = true
    return spec
  }

  function entryInfo(entry) {
    return {
      name: entry.name,
      state: entry.exited ? 'exited' : 'running',
      distro: entry.distro,
      memoryMiB: entry.memoryMiB,
      bootMs: entry.bootMs,
      bootedAt: new Date(entry.createdAt).toISOString(),
      uptimeMs: Date.now() - entry.createdAt,
      lastUsedAgoMs: Date.now() - entry.lastUsedAt,
      execCount: entry.execCount,
      net: Boolean(entry.net),

      exit: entry.exitInfo || null,
    }
  }

  function dropEntry(entry) {
    if (vms.get(entry.name) === entry) vms.delete(entry.name)
  }

  function touch(entry) {
    entry.lastUsedAt = Date.now()
  }

  async function boot(name, options = {}) {
    if (disposed) throw linuxError('disposed', '内核池已释放（宿主正在退出或套件已卸载）')
    const report = await checkSupport()
    if (!report.ok) {
      throw linuxError(
        'unsupported',
        `当前运行时不支持 unkernel：${report.problems.join('; ') || '缺少 JSPI/wasm 能力'}`,
        '需要 JSPI（WebAssembly.Suspending）+ memory64；DSH Desktop 自带的 Node 24 / Electron 44 已满足',
      )
    }
    if (vms.size >= settings.maxVms && !vms.has(name)) {
      throw linuxError(
        'too_many_vms',
        `已经跑着 ${vms.size} 台沙箱（上限 ${settings.maxVms}）：${[...vms.keys()].join(', ')}`,
        '先关掉不用的终端/沙箱，或复用已有 name',
      )
    }

    const { createKernel, nodeFs } = await sdk()
    const distro = await resolveDistro()
    const memoryMiB = clamp(options.memoryMiB ?? settings.memoryMiB, 64, 4096, settings.memoryMiB)
    const startedAt = Date.now()

    fs.mkdirSync(workDir, { recursive: true })
    const mounts = {}
    if (settings.guestWorkDir !== false) {
      try {
        mounts[settings.guestWorkDir] = nodeFs(workDir)
      } catch (error) {
        warn(`[${SUITE}] /work 挂载准备失败（终端里读写 /work 会失败）：${error?.message || error}`)
      }
    }
    const net = netSpec()

    let vm
    try {
      vm = await withTimeout(
        createKernel({
          worker: true,
          distro,
          memoryMiB,
          ...(Object.keys(mounts).length ? { mounts } : {}),
          ...(net ? { net } : {}),
        }),
        clamp(options.bootTimeoutMs ?? settings.bootTimeoutMs, 5000, 600_000, settings.bootTimeoutMs),
        'boot_timeout',
      )
    } catch (error) {
      throw wrapError(error, 'boot_failed', '沙箱启动失败；稍后重试一次，反复失败让用户重启宿主')
    }

    const entry = {
      name,
      vm,
      distro: settings.distroImage ? path.basename(settings.distroImage) : settings.distro,
      memoryMiB,
      bootMs: Date.now() - startedAt,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      execCount: 0,
      net: Boolean(net),
      exited: false,
      exitInfo: null,
    }
    vms.set(name, entry)
    if (entry.net) info(`[${SUITE}] ${name} 网络已开启（backend=${settings.netBackend === 'wisp' ? 'wisp' : 'direct'}）；沙箱可访问宿主网络与 127.0.0.1`)

    Promise.resolve(vm.exited)
      .then((exit) => {
        entry.exited = true
        entry.exitInfo = exit || null
        info(`[${SUITE}] ${name} 退出：${JSON.stringify(entry.exitInfo)}`)
        dropEntry(entry)
      })
      .catch((error) => {
        entry.exited = true
        entry.exitInfo = { kind: 'error', message: error?.message || String(error) }
        warn(`[${SUITE}] ${name} 退出观察失败：${entry.exitInfo.message}`)
        dropEntry(entry)
      })

    startReaper()
    info(`[${SUITE}] ${name} 启动完成 ${entry.bootMs}ms（distro=${entry.distro}, mem=${memoryMiB}MiB）`)
    return entry
  }

  async function ensure(name = 'default', options = {}) {
    const existing = vms.get(name)
    if (existing && !existing.exited) {
      touch(existing)
      return existing
    }
    const pending = booting.get(name)
    if (pending) return pending
    const promise = boot(name, options)
      .then((entry) => entry)
      .finally(() => booting.delete(name))
    booting.set(name, promise)
    return promise
  }

  async function stop(name = 'default', options = {}) {
    const entry = vms.get(name)
    if (!entry) return { name, stopped: false, note: '没有在跑的沙箱' }
    await termClose(name).catch(() => {})
    dropEntry(entry)
    const startedAt = Date.now()
    try {
      const exit = await withTimeout(
        (async () => {
          try {
            await entry.vm.exec('/bin/sh', ['-c', 'poweroff'], { user: 'root', timeout: 5000, maxBuffer: 65536 })
          } catch {
            /* poweroff 期间 tty 断开是常态，靠 exited 判定 */
          }
          return entry.vm.exited
        })(),
        clamp(options.timeoutMs ?? 10_000, 1000, 60_000, 10_000),
        'poweroff_timeout',
      )
      return { name, stopped: true, clean: true, exit, durationMs: Date.now() - startedAt }
    } catch {
      try {
        await entry.vm.stop()
      } catch (error) {
        warn(`[${SUITE}] ${name} stop() 失败：${error?.message || error}`)
      }
      return { name, stopped: true, clean: false, durationMs: Date.now() - startedAt, note: 'poweroff 超时，已强制 stop()（不保证干净关机）' }
    }
  }

  async function stopAll() {
    const names = [...vms.keys()]
    const results = []
    for (const name of names) results.push(await stop(name).catch((error) => ({ name, stopped: false, error: error?.message || String(error) })))
    return results
  }

  function startReaper() {
    if (reaper || disposed) return
    reaper = setInterval(() => {
      const idleMs = settings.idleTimeoutMs
      if (!idleMs || idleMs <= 0) return
      for (const entry of [...vms.values()]) {
        if (Date.now() - entry.lastUsedAt < idleMs) continue
        info(`[${SUITE}] ${entry.name} 空闲超过 ${Math.round(idleMs / 1000)}s，回收`)
        stop(entry.name).catch((error) => warn(`[${SUITE}] 空闲回收失败：${error?.message || error}`))
      }
    }, clamp(settings.reapIntervalMs, 5000, 600_000, 30_000))
    if (typeof reaper.unref === 'function') reaper.unref()
  }

  async function status() {
    const [support, distro] = await Promise.all([
      checkSupport().catch((error) => ({ ok: false, problems: [error.message] })),
      distroInfo().catch((error) => ({ name: settings.distro, cacheDir: cacheDir || null, images: [], error: error.message })),
    ])
    return {
      ok: Boolean(support.ok),
      suite: SUITE,
      domain: DOMAIN,
      runtime: {
        node: process.versions.node,
        v8: process.versions.v8,
        electron: process.versions.electron || null,
        platform: process.platform,
        arch: process.arch,
      },
      support,
      distro,
      dirs: {
        dataDir,
        dataDirSource: dataDirSource || null,
        workDir,
        guestWorkDir: settings.guestWorkDir,
        env: envHints(),
      },
      vm: [...vms.values()].map(entryInfo),
      limits: limits(),
    }
  }

  /**
   * 交互式终端（pty）：每个沙箱同一时刻最多一条终端会话。
   * 输出先进有界环形缓冲（断线重连可回放），再由 subscribers 推给浏览器。
   * 会话随 VM 退出而结束；停机/回收时统一 close。
   */
  const TERM_BUFFER_BYTES = 256 * 1024
  const terms = new Map()

  function termEntry(name) {
    return terms.get(name) || null
  }

  function termInfo(term) {
    return {
      id: term.id,
      name: term.name,
      cols: term.cols,
      rows: term.rows,
      startedAt: new Date(term.startedAt).toISOString(),
      ended: term.ended,
      exit: term.exit,
      bufferedBytes: term.bufferedBytes,
      totalBytes: term.totalBytes,
    }
  }

  function pushOutput(term, chunk) {
    const buf = Buffer.from(chunk)
    term.chunks.push(buf)
    term.bufferedBytes += buf.length
    term.totalBytes += buf.length
    while (term.bufferedBytes > TERM_BUFFER_BYTES && term.chunks.length > 1) {
      term.bufferedBytes -= term.chunks.shift().length
      term.truncated = true
    }
    for (const fn of term.subscribers) {
      try {
        fn(buf)
      } catch {
        /* 单个订阅者失败不影响其他订阅者与会话 */
      }
    }
  }

  function endTerm(term, exit) {
    if (term.ended) return
    term.ended = true
    term.exit = exit || null
    for (const fn of term.endHandlers) {
      try {
        fn(term.exit)
      } catch {
        /* 忽略订阅者异常 */
      }
    }
    if (terms.get(term.name) === term) terms.delete(term.name)
  }

  async function openTerm(name = 'default', options = {}) {
    const entry = await ensure(name, options)
    const existing = termEntry(name)
    if (existing && !existing.ended) return existing
    const cols = clamp(options.cols ?? 100, 20, 400, 100)
    const rows = clamp(options.rows ?? 30, 5, 200, 30)
    let sh
    try {
      sh = await entry.vm.spawn('/bin/sh', ['-i'], { cols, rows, user: options.user || settings.execUser })
    } catch (error) {
      throw wrapError(error, 'term_failed', '终端启动失败；稍后重试一次，反复失败让用户重启宿主（/work 不丢）')
    }
    const term = {
      id: `${name}-${Date.now().toString(36)}`,
      name,
      sh,
      cols,
      rows,
      startedAt: Date.now(),
      chunks: [],
      bufferedBytes: 0,
      totalBytes: 0,
      truncated: false,
      subscribers: new Set(),
      endHandlers: new Set(),
      ended: false,
      exit: null,
    }
    terms.set(name, term)
    touch(entry)
    ;(async () => {
      try {
        await sh.output.pipeTo(new WritableStream({ write: (chunk) => pushOutput(term, chunk) }))
      } catch {
        /* 输出流断开：由 ended 判定会话结束 */
      }
    })()
    Promise.resolve(sh.ended)
      .then((exit) => endTerm(term, exit))
      .catch((error) => endTerm(term, { type: 'error', message: error?.message || String(error) }))
    return term
  }

  async function termWrite(name = 'default', data = '') {
    const term = termEntry(name)
    if (!term || term.ended) throw linuxError('term_closed', '没有正在运行的终端', '再执行一次命令即可（会自动开一个新的终端）')
    const entry = vms.get(name)
    if (entry) touch(entry)
    await term.sh.write(String(data))
    return { bytes: Buffer.byteLength(String(data)) }
  }

  function termResize(name = 'default', cols, rows) {
    const term = termEntry(name)
    if (!term || term.ended) throw linuxError('term_closed', '没有正在运行的终端')
    const c = clamp(cols, 20, 400, term.cols)
    const r = clamp(rows, 5, 200, term.rows)
    term.cols = c
    term.rows = r
    try {
      term.sh.resize(c, r)
    } catch (error) {
      throw wrapError(error, 'term_failed', '调整终端尺寸失败')
    }
    return { cols: c, rows: r }
  }

  async function termClose(name = 'default') {
    const term = termEntry(name)
    if (!term) return { name, closed: false, note: '没有终端' }
    try {
      term.sh.close()
    } catch {
      /* 已经结束 */
    }
    endTerm(term, { type: 'closed' })
    return { name, closed: true }
  }

  /** 订阅终端输出：先回放缓冲，再实时推送；返回取消函数。 */
  function termSubscribe(name, { onData, onEnd, sinceBytes = 0 } = {}) {
    const term = termEntry(name)
    if (!term) return null
    // sinceBytes = 客户端已经拿到的字节数（绝对偏移语义）；缓冲只保留最近一段，
    // 所以缓冲起点的绝对偏移 = 总输出字节 - 当前缓冲字节。客户端未拿到的部分才回放。
    const replay = Buffer.concat(term.chunks)
    const bufferStart = term.totalBytes - replay.length
    const from = Math.max(0, Math.max(0, sinceBytes) - bufferStart)
    if (replay.length && from < replay.length && onData) onData(replay.subarray(from))
    if (term.ended) {
      if (onEnd) onEnd(term.exit)
      return () => {}
    }
    if (onData) term.subscribers.add(onData)
    if (onEnd) term.endHandlers.add(onEnd)
    return () => {
      if (onData) term.subscribers.delete(onData)
      if (onEnd) term.endHandlers.delete(onEnd)
    }
  }

  async function dispose() {
    disposed = true
    for (const name of [...terms.keys()]) await termClose(name).catch(() => {})
    if (reaper) clearInterval(reaper)
    reaper = null
    const results = await stopAll()
    sdkPromise = null
    supportPromise = null
    distroPromise = null
    return results
  }

  return {
    settings: () => ({ ...settings }),
    limits,
    checkSupport,
    distroInfo,
    ensure,
    boot,
    stop,
    stopAll,
    status,
    openTerm,
    termWrite,
    termResize,
    termClose,
    termSubscribe,
    termInfo: (name) => {
      const term = termEntry(name)
      return term ? termInfo(term) : null
    },
    statusSnapshot: status,
    dispose,
    workDir,
    dataDir,
    isBooting: (name = 'default') => booting.has(name),
  }
}

/** 给 promise 加超时（内核启动/关机可能出现长时间无响应）。 */
function withTimeout(promise, ms, code) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(linuxError(code, `操作超过 ${ms}ms 未完成`, '稍后重试；若反复出现请让用户重启宿主'))
    }, ms)
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}