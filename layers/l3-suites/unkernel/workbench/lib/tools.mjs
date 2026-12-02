/**
 * 工具面：Linux 沙箱（引擎 unkernel，真 Linux 内核编译成 WebAssembly）。
 *
 * 只有一个工具：linux_term_exec —— 往那台持久的终端里写命令、等它结束、把输出拿回来。
 * 界面上用户看到的就是同一个终端（/capyclaw/linux/），所以「AI 执行」和「人执行」是同一条路径，
 * 不存在第二个执行入口。
 *
 * 效率取向（改这个文件前先读 README「工具面」）：
 * - 结果只在有内容时才带字段（没有 timedOut/hint 就是正常结束），省每次调用的 token；
 * - 哨兵藏在 OSC 序列里（`ESC ] 9 ; #B<id> BEL`）：渲染器整段吞掉，用户屏幕上什么都不留，
 *   而 pty 回显里只有字面量 `\033]9;…`（没有 ESC 字节），所以真输出与回显不会混淆；
 * - 完成判定是事件驱动的（数据一到就返回），不是 100ms 轮询。
 *
 * 安全默认：
 * - 无网络：allowNetwork=false；
 * - 宿主可见面只有套件自管的 /work（宿主 <dataDir>/work）；
 * - guest 内是 root，但这只是 guest 内的提权，不碰宿主权限；
 * - 空闲自动回收 + 最多 maxVms 台。
 */
import { LinuxError } from './vm.mjs'

export const ROUTING = {
  title: 'Linux 沙箱',
  whenToUse:
    '需要一台一次性真 Linux 时：跑 POSIX 脚本、验证命令、编译/打包产物、装 apk、跑 aarch64 程序。界面就是一块终端（/capyclaw/linux/），AI 和用户看同一块屏；只有 /work 可写，默认无网。',
  triggers: [
    '开个 Linux 沙箱',
    '在 Linux 里跑一下',
    '跑个 POSIX 脚本',
    '装个 apk 包试试',
    '跑 arm64 程序',
    '给我一个干净的 Linux 环境',
    '在终端里敲命令',
  ],
  entryTools: ['linux_term_exec'],
  notFor: [
    '不是 WSL/虚拟机：只有 aarch64 用户态，跑不了 x86_64 ELF，没有 GUI',
    '不替代宿主 shell：读写宿主文件、构建本仓库代码用文件工具/宿主命令',
    '不是长驻服务：空闲 10 分钟回收，wasm trap 会结束整个会话',
    '不能当网络代理：默认无网（要套件 config 开 allowNetwork）',
    '不是完整 VT 仿真：vi/top 这类全屏程序显示不全',
  ],
  skill: 'linux-sandbox',
  order: 50,
}

const ok = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
  isError: false,
})

const fail = (code, message, hint = '') => ({
  content: [{ type: 'text', text: `[${code}] ${message}${hint ? `\n提示：${hint}` : ''}` }],
  isError: true,
})

function errToResult(error) {
  if (error instanceof LinuxError) return fail(error.code, error.message, error.hint)
  return fail('internal', error?.message || String(error), '这是未预期错误；换一条命令重试，或刷新 /capyclaw/linux/ 看终端里的报错')
}

export function createLinuxCapabilities({ toolHost, pool, config = {} }) {
  const { defineTool, defineCapability } = toolHost
  const since = '0.1.0'
  const mountPath = config.mountPath || '/capyclaw/linux'
  const surface = { standalone: true, embeddable: true, embedPath: mountPath, title: 'Linux 沙箱' }

  const guard = (run) => async (args = {}) => {
    try {
      return await run(args || {})
    } catch (error) {
      return errToResult(error)
    }
  }

  /* ---------------- linux_term_exec（终端内执行命令） ---------------- */
  const termExec = defineTool({
    name: 'linux_term_exec',
    kind: 'write',
    since,
    description:
      '在 Linux 沙箱终端里执行命令并返回输出与退出码（终端持久：cd/环境变量保留；用户可在 /capyclaw/linux/ 看着同一块屏）。一条命令里串联多用 `a; b; c`，比分多次调用快。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'shell 命令（可以串联多条：`a; b; c`）' },
        timeoutMs: { type: 'integer', description: '等待上限毫秒（默认 60000，最大 900000）' },
        reset: { type: 'boolean', description: '先在终端按一次 Ctrl-C，清掉卡住的前台程序（上次 timedOut 时用）' },
        name: { type: 'string', description: '终端名（默认 default）' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    handler: guard(async (args) => {
      const name = args.name || 'default'
      const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 60000, 1000), 900000)
      // 没有终端、或终端已经结束（在 shell 里敲了 exit）时重开一个，避免写进死 pty。
      const existing = pool.termInfo(name)
      if (!existing || existing.ended) await pool.openTerm(name)
      if (args.reset) {
        // 卡在交互式程序里（vi、没带 -y 的 apk）时，先让行规程把 ^C 交给前台进程。
        await pool.termWrite(name, '\u0003')
        await new Promise((resolve) => setTimeout(resolve, 120))
      }
      const id = Math.random().toString(36).slice(2, 7)
      /*
       * 哨兵用 OSC 包起来：`ESC ] 9 ; … BEL` 是终端「通知」类控制序列，浏览器渲染器整段
       * 吞掉，用户屏幕上完全看不见（短名 `#B<id>` 也会被回显成噪音，长期很难看）。
       * 而 pty 回显的是**字面量** `\033]9;#B<id>`（反斜杠+数字，没有 ESC 字节），
       * 所以只有真输出里的 ESC 才能匹配 —— 回显永远骗不过 beginRe。
       * done 同样只在真输出里出现，且不带 ESC 也能匹配（渲染器已把它吞掉）。
       */
      const beginRe = new RegExp(`\\x1b\\]9;#B${id}\\x07`)
      const doneRe = new RegExp(`\\x1b\\]9;#D${id}(\\d+)__`)
      const start = pool.termInfo(name)?.totalBytes ?? 0
      // 命令可能在超时前一直吐输出（cat 了个大文件），捕获窗口必须有上限：只留最后 maxOutput 个字符。
      const maxOutput = Math.min(Math.max(Number(config.maxOutputBytes) || 1048576, 4096), 16 * 1024 * 1024)
      let captured = ''
      let truncated = false
      let exitCode = null
      let doneAt = -1
      let notifyDone = () => {}
      const doneSignal = new Promise((resolve) => { notifyDone = resolve })
      const decoder = new TextDecoder('utf-8')
      const unsubscribe = pool.termSubscribe(name, {
        sinceBytes: start,
        onData: (bytes) => {
          captured += decoder.decode(bytes, { stream: true })
          if (captured.length > maxOutput) {
            captured = captured.slice(captured.length - maxOutput)
            truncated = true
          }
          if (doneAt < 0) {
            const match = captured.match(doneRe)
            if (match) {
              exitCode = Number(match[1])
              doneAt = match.index
              notifyDone()
            }
          }
        },
      })
      // 两个 printf 都只往 pty 里写 OSC 哨兵：浏览器渲染器把它们整段吞掉，屏幕上不留痕。
      await pool.termWrite(name, `printf '\\033]9;#B${id}\\007\\n'; ${args.command}; printf '\\033]9;#D${id}%s__\\007' $?\r`)
      const timer = setTimeout(() => notifyDone(), timeoutMs)
      try {
        await doneSignal
      } finally {
        clearTimeout(timer)
        if (typeof unsubscribe === 'function') unsubscribe()
      }
      const finished = doneAt >= 0
      const found = captured.match(beginRe)
      const from = found ? found.index + found[0].length : 0
      const body = captured.slice(from, finished ? doneAt : undefined)
      const output = body
        .replace(/\r\n/g, '\n')
        .replace(/^\r?\n/, '')
        .replace(/\s+$/, '')
      // 只在有内容时才加字段：正常结束就是 {exitCode, output}，省 token。
      const result = { exitCode, output }
      if (truncated) result.truncated = true
      if (!finished) {
        result.timedOut = true
        result.hint = '命令未在超时内结束；带 reset:true 重试，或改成后台任务并 tail /work 日志'
      } else if (truncated) {
        result.hint = `输出超过 ${maxOutput} 字节，只保留了最后一段；要看全量请重定向到 /work 文件再 tail`
      }
      return ok(result)
    }),
  })

  const tools = [termExec]

  const capabilities = [
    defineCapability({
      id: 'linux.terminal',
      title: 'Linux 沙箱',
      description: '在持久终端里执行命令并回收输出与退出码；终端画面同时显示在 /capyclaw/linux/。',
      tags: ['linux', 'sandbox', 'terminal', 'shell'],
      requires: [],
      provides: {},
      features: ['term-exec'],
      tools: [termExec],
    }),
  ]

  return { capabilities, surface, mountPath, tools }
}
