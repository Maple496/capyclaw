/**
 * os.exec —— 进程执行端口（v1）。
 *
 * 为什么是端口而不是允许应用直接 `import 'node:child_process'`：
 * 子进程是宿主进程资源（PATH、编码、超时、杀进程树、输出上限），不是应用私有能力。
 * 应用直连 node 模块会把「进程怎么起」的事实散到每个套件里，宿主换形态（桌面/容器/受限沙箱）
 * 时无法统一收口。端口化后：应用只声明「我要起一个进程」，实现细节由内核拥有。
 *
 * 边界（与本文件无关的职责）：
 * - 长驻服务由 `os.proc`（宿主 broker）监管，不是这里；这里只做一次性的「起—等—收」。
 * - 不做重试、退避、健康检查：那是调用方（或 broker）的业务策略，端口不替应用做决定。
 * - 不解析业务输出（JSON/文本）：端口只给字节与退出码。
 *
 * 形态：
 *   os.exec.spawn(file, args?, options?)      → node:child_process 的 ChildProcess（流式场景）
 *   os.exec.execFile(file, args?, options?)   → Promise<{ code, signal, stdout, stderr, timedOut, truncated }>
 * execFile 的 stdout/stderr 是 Buffer；超时默认 SIGKILL，可传 options.timeoutMs = 0 关闭。
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { Buffer } from 'node:buffer'

export const DEFAULT_TIMEOUT_MS = 60_000
export const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024
export const SIGKILL_GRACE_MS = 2_000

function assertFile(file) {
  if (typeof file !== 'string' || file.trim() === '') {
    throw new TypeError('os.exec: file 必须是非空字符串（可执行文件或解释器路径）')
  }
}

function normalizeArgs(args) {
  if (args === undefined || args === null) return []
  if (!Array.isArray(args)) throw new TypeError('os.exec: args 必须是数组')
  return args.map((value) => String(value))
}

function positiveNumber(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/**
 * 创建 os.exec 端口。
 * @param {{ log?: {warn?:Function, info?:Function}, spawnImpl?: Function }} [deps]
 */
export function createExec({ log = null, spawnImpl = nodeSpawn } = {}) {
  if (typeof spawnImpl !== 'function') throw new TypeError('os.exec: spawnImpl 必须是函数')

  function spawn(file, args = [], options = {}) {
    assertFile(file)
    return spawnImpl(file, normalizeArgs(args), options || {})
  }

  function execFile(file, args = [], options = {}) {
    assertFile(file)
    const argv = normalizeArgs(args)
    const timeoutMs = options.timeoutMs === 0 ? 0 : positiveNumber(options.timeoutMs, DEFAULT_TIMEOUT_MS)
    const maxBuffer = positiveNumber(options.maxBuffer, DEFAULT_MAX_BUFFER)
    const stdinInput = options.input

    return new Promise((resolve, reject) => {
      let child
      try {
        child = spawnImpl(file, argv, {
          cwd: options.cwd,
          env: options.env,
          windowsHide: options.windowsHide !== false,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (error) {
        reject(error)
        return
      }

      const stdoutChunks = []
      const stderrChunks = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let timedOut = false
      let truncated = false
      let settled = false
      let timeoutTimer = null
      let killTimer = null

      const kill = () => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* 进程可能已经退出：忽略 */
        }
      }

      const settle = (fn, value) => {
        if (settled) return
        settled = true
        if (timeoutTimer) clearTimeout(timeoutTimer)
        if (killTimer) clearTimeout(killTimer)
        fn(value)
      }

      const collect = (chunks, chunk, key) => {
        if (settled) return
        const size = chunk.length
        const used = key === 'stdout' ? stdoutBytes : stderrBytes
        if (used + size > maxBuffer) {
          truncated = true
          kill()
          return
        }
        chunks.push(chunk)
        if (key === 'stdout') stdoutBytes += size
        else stderrBytes += size
      }

      if (timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          timedOut = true
          kill()
          killTimer = setTimeout(kill, SIGKILL_GRACE_MS)
          if (typeof killTimer.unref === 'function') killTimer.unref()
        }, timeoutMs)
        if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref()
      }

      child.stdout?.on('data', (chunk) => collect(stdoutChunks, chunk, 'stdout'))
      child.stderr?.on('data', (chunk) => collect(stderrChunks, chunk, 'stderr'))
      child.on('error', (error) => settle(reject, error))
      child.on('close', (code, signal) => settle(resolve, {
        code: typeof code === 'number' ? code : null,
        signal: signal || null,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
        timedOut,
        truncated,
      }))

      try {
        if (stdinInput === undefined || stdinInput === null) child.stdin?.end()
        else child.stdin?.end(stdinInput)
      } catch {
        /* stdin 已被对端关闭：忽略写入失败，退出码才是结论 */
      }
    })
  }

  return { spawn, execFile }
}
