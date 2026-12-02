/**
 * 测试用的假 unkernel SDK：形状与真 SDK 一致（checkSupport / fetchDistro / defaultCacheDir /
 * createKernel / nodeFs），但不启动真的 wasm 内核，便于在 CI 里跑生命周期/错误映射。
 *
 * 真内核的端到端测试见 kernel.e2e.test.mjs（由 UNKERNEL_E2E=1 打开）。
 */
export function createFakeSdk(options = {}) {
  const record = {
    created: [],
    execs: [],
    fetchDistro: [],
    mounts: [],
    unmounts: [],
    stopped: [],
  }
  const support = options.support || {
    ok: true,
    wasm: true,
    bigint: true,
    jspi: true,
    memory64: true,
    problems: [],
  }

  function makeKernel(spec) {
    let resolveExit
    const exited = new Promise((resolve) => {
      resolveExit = resolve
    })
    const settle = (result) => {
      resolveExit(result)
      return result
    }
    const kernel = {
      spec,
      exited,
      exec: async (file, args, execOptions = {}) => {
        record.execs.push({ file, args, options: execOptions })
        const command = Array.isArray(args) ? String(args[args.length - 1] ?? '') : ''
        // poweroff 先于 onExec 处理：停机路径必须能让 exited 落定，否则 dispose 会白等超时。
        if (command.includes('poweroff')) {
          settle({ code: 0, reason: 'halt', kind: 'halt' })
          return { stdout: '', stderr: '', exitCode: 0, signal: null }
        }
        if (typeof options.onExec === 'function') {
          return options.onExec({ file, args, options: execOptions, kernel, record })
        }
        return { stdout: '', stderr: '', exitCode: 0, signal: null }
      },
      stop: async () => {
        record.stopped.push(spec)
        return settle({ code: 0, reason: 'stopped by the host', kind: 'stopped' })
      },
      mount: async (guestPath, fs, mountOptions) => {
        const mount = {
          path: guestPath,
          mounted: true,
          unmount: async () => {
            record.unmounts.push(guestPath)
          },
        }
        record.mounts.push({ guestPath, fs, options: mountOptions, mount })
        return mount
      },
      exit: (result = { code: 0, reason: 'halt', kind: 'halt' }) => settle(result),
      /* 假 pty：形状同真 SDK（output 可 pipeTo、write/resize/close/ended）。
       * 输入回显一行，输入 exit 时结束，足以覆盖 HTTP 路由与会话生命周期；
       * 需要模拟「shell 真的跑了」时传 options.onPtyInput，在回显之后自己 emit 哨兵与输出。 */
      spawn: async (file, args, spawnOptions = {}) => {
        record.spawns = record.spawns || []
        record.spawns.push({ file, args, options: spawnOptions })
        let outController
        const output = new ReadableStream({ start(c) { outController = c } })
        let resolveEnded
        const ended = new Promise((resolve) => { resolveEnded = resolve })
        const enc = new TextEncoder()
        const sh = {
          output,
          ended,
          cols: spawnOptions.cols,
          rows: spawnOptions.rows,
          write: async (data) => {
            const text = String(data)
            record.ptyInput = (record.ptyInput || '') + text
            outController.enqueue(enc.encode(text))
            if (typeof options.onPtyInput === 'function') {
              await options.onPtyInput({
                text,
                record,
                emit: (chunk) => {
                  try { outController.enqueue(enc.encode(String(chunk))) } catch { /* 已关闭 */ }
                },
              })
            }
            if (/^exit\b/m.test(text.trim())) {
              outController.close()
              resolveEnded({ type: 'exit', code: 0 })
            }
          },
          resize: (cols, rows) => {
            sh.cols = cols
            sh.rows = rows
            record.resizes = record.resizes || []
            record.resizes.push({ cols, rows })
          },
          kill: () => {},
          close: () => {
            record.closes = (record.closes || 0) + 1
            try { outController.close() } catch { /* 已关闭 */ }
            resolveEnded({ type: 'closed' })
          },
        }
        return sh
      },
    }
    return kernel
  }

  return {
    record,
    async checkSupport() {
      return support
    },
    defaultCacheDir: () => options.cacheDir || '',
    async fetchDistro(name, fetchOptions) {
      record.fetchDistro.push({ name, options: fetchOptions })
      return options.distroPath || '/fake/alpine.erofs'
    },
    nodeFs: (dir) => ({ kind: 'nodeFs', dir }),
    async createKernel(spec) {
      if (options.onCreateKernel) options.onCreateKernel(spec)
      const kernel = makeKernel(spec)
      record.created.push({ spec, kernel })
      return kernel
    },
  }
}

/** 等一个微任务/定时器窗口，让 exited.then 的清理逻辑跑完。 */
export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))