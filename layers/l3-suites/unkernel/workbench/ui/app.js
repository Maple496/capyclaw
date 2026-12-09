/**
 * Linux 沙箱页面：只有一个黑底白字的终端（pty over SSE）。
 * 无构建、无依赖，由 workbench 的 app.static() 原样提供。
 */
(function () {
  'use strict'

  // 页面可能被挂在 /capyclaw/linux 或 /capyclaw/linux/ 或 .../index.html 下，统一算出 API 基址。
  const BASE = location.pathname.replace(/[^/]*$/, '')
  const api = (path) => new URL(path, location.origin + BASE).toString()

  const $ = (id) => document.getElementById(id)

  async function request(path, options) {
    const response = await fetch(api(path), {
      headers: { 'content-type': 'application/json' },
      ...options,
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok || payload.ok === false) {
      const error = new Error(payload.error || `HTTP ${response.status}`)
      error.code = payload.code || 'http_error'
      throw error
    }
    return payload
  }

  /* ---------- 终端（pty over SSE） ---------- */
  const term = {
    screen: $('term-screen'),
    box: $('term'),
    state: $('term-state'),
    btnOpen: $('btn-term-open'),
    btnClose: $('btn-term-close'),
    source: null,
    name: 'default',
    offset: 0,
    opened: false,
    visibility: 'foreground',
    decoder: new TextDecoder('utf-8'),
    lines: [''],
    col: 0,
    cols: 100,
    rows: 30,
  }
  const MAX_LINES = 2000

  // 终端尺寸跟着窗口走：真终端的 pty 是固定 cols×rows 的，不跟着窗口调，画面就会
  // 挤在左上角一小块、命令一长就折行错位。用真实字体量一次字符宽高就够了。
  const measure = document.createElement('span')
  measure.className = 'term-measure'
  measure.textContent = '0'.repeat(50)
  document.body.appendChild(measure)
  function viewportSize() {
    const rect = measure.getBoundingClientRect()
    const charWidth = rect.width / 50 || 7.8
    const lineHeight = rect.height || 17.6
    const style = getComputedStyle(term.box)
    const availWidth = window.innerWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    const availHeight = window.innerHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
    const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))
    return {
      cols: clamp(Math.floor(availWidth / charWidth), 20, 400),
      rows: clamp(Math.floor(availHeight / lineHeight), 5, 200),
    }
  }
  // pty 只认字节流，重排不了已有内容：resize 之后只在下方继续按新宽度输出，这是终端的正常行为。
  async function syncSize(force) {
    const size = viewportSize()
    if (!force && size.cols === term.cols && size.rows === term.rows) return
    term.cols = size.cols
    term.rows = size.rows
    if (!term.source) return
    try {
      await request('api/term/resize', { method: 'POST', body: JSON.stringify({ name: term.name, cols: term.cols, rows: term.rows }) })
    } catch {
      /* 终端刚好结束了，忽略 */
    }
  }
  let resizeTimer = null
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => syncSize(), 250)
  })

  // 最小 VT 文本渲染：按行缓冲，带一个光标列。支持 \n \r \b、CSI K（擦行）、CSI J（擦屏）、
  // CSI G（列）、CSI H（定位）。不做完整 VT 仿真（vi/top 这类全屏程序不保证正确）。
  //
  // 这里必须真的跟光标走：ash 每打一次提示符都会发 `\r~ # \x1b[J`（擦到屏幕末尾）。
  // 早期版本把 CSI J 一律当成「清全屏」，于是提示符一出现就把整屏内容擦光——
  // 表现是页面永远空白。区分参数：J 的 2/3 才是清屏，缺省（0）只擦当前行之后。
  const CSI = /\x1b\[([0-9;?]*)([@-~])/y
  const OSC = /\x1b\][^\x07\x1b]*(\x07|\x1b\\)/y

  function writeChar(ch) {
    const last = term.lines.length - 1
    let line = term.lines[last]
    if (line.length < term.col) line += ' '.repeat(term.col - line.length)
    term.lines[last] = line.slice(0, term.col) + ch + line.slice(term.col + 1)
    term.col++
  }

  function feed(chunk) {
    // 转义序列会被 SSE 的 chunk 边界切开（`\x1b[` 落在上一块、参数落在下一块），
    // 切开时不能当普通文本打出来——把尾巴留到下一块再解析。
    const str = (term.pending || '') + chunk
    term.pending = ''
    let i = 0
    while (i < str.length) {
      const ch = str[i]
      if (ch === '\x1b') {
        CSI.lastIndex = i
        const m = CSI.exec(str)
        if (m) {
          const [, params, final] = m
          const last = term.lines.length - 1
          const arg = parseInt(params, 10)
          if (final === 'K') {
            // 0/缺省：擦到行尾；1：擦到行首；2：整行
            if (arg === 1) term.lines[last] = ' '.repeat(term.col) + term.lines[last].slice(term.col)
            else if (arg === 2) term.lines[last] = ''
            else term.lines[last] = term.lines[last].slice(0, term.col)
          } else if (final === 'J') {
            if (arg === 2 || arg === 3) { term.lines = ['']; term.col = 0 }
            else term.lines = term.lines.slice(0, last + 1) // 0/缺省：擦当前行之后，只砍掉后面的行
          } else if (final === 'G') {
            term.col = Math.max(0, (arg || 1) - 1)
          } else if (final === 'H' || final === 'f') {
            term.col = Math.max(0, (arg || 1) - 1)
          } else if (final === 'A') {
            term.col = 0
          }
          i += m[0].length
          continue
        }
        OSC.lastIndex = i
        const o = OSC.exec(str)
        if (o) { i += o[0].length; continue }
        // 不完整的序列：留到下一块（OSC 被切开时整段都还不该显示）
        const rest = str.slice(i)
        if (rest.length < 64 && /^\x1b(\[[0-9;?]*|\][^\x07\x1b]*)$/.test(rest)) {
          term.pending = rest
          break
        }
        i += 2 // 其余转义：跳过 ESC + 一个字符
        continue
      }
      if (ch === '\n') { term.lines.push(''); term.col = 0 }
      else if (ch === '\r') term.col = 0
      else if (ch === '\b' || ch === '\x7f') term.col = Math.max(0, term.col - 1)
      else if (ch === '\x07') { /* 响铃：忽略 */ }
      else if (ch >= ' ' || ch === '\t') writeChar(ch === '\t' ? '    ' : ch)
      i++
    }
    if (term.lines.length > MAX_LINES) term.lines.splice(0, term.lines.length - MAX_LINES)
    render()
  }

  function render() {
    term.screen.textContent = term.lines.join('\n')
    term.box.scrollTop = term.box.scrollHeight
  }

  // 状态不放在页面上的浮层里（页面只有一个终端）：出错就直接写进终端画面，
  // 这样脚本挂了、服务没起来，看到的也是一行终端提示，而不是白屏。
  function notice(text) {
    term.lines.push('')
    term.lines.push(text)
    render()
  }

  function setTermState(label, cls) {
    term.state.textContent = label
    term.state.className = 'sr-only ' + (cls || '')
  }

  function closeSource() {
    if (term.source) term.source.close()
    term.source = null
  }

  function connectStream() {
    closeSource()
    const url = new URL(api('api/term/stream'))
    url.searchParams.set('name', term.name)
    url.searchParams.set('since', String(term.offset))
    const source = new EventSource(url.toString())
    term.source = source
    source.addEventListener('data', (event) => {
      const data = JSON.parse(event.data)
      const bytes = Uint8Array.from(atob(data.b64), (c) => c.charCodeAt(0))
      term.offset += bytes.length
      feed(term.decoder.decode(bytes, { stream: true }))
      // 回应 DSR 光标位置查询（ESC[6n），否则 shell/ash 会等待响应卡住。
      if (data.b64 && atob(data.b64).includes('\x1b[6n')) sendInput('\x1b[1;1R')
    })
    source.addEventListener('end', (event) => {
      const data = JSON.parse(event.data)
      setTermState(`已结束 ${data.exit ? JSON.stringify(data.exit) : ''}`.trim(), 'warn')
      notice(`[终端] 会话已结束 ${data.exit ? JSON.stringify(data.exit) : ''}`.trim())
      closeSource()
      // shell 被 exit 掉（或内核 trap）时自动开一个新的：终端是持久的，不该因为一次 exit 就变死页面。
      // 连续多次都立刻结束就停下，别把页面变成重连风暴。
      term.reauto = (term.reauto || 0) + 1
      if (term.reauto <= 3) {
        setTimeout(() => {
          notice('[终端] 重新打开一个 shell…')
          openTerminal()
        }, 800)
      } else {
        notice('[终端] 连续多次异常结束，刷新页面重试。')
      }
    })
    source.onerror = () => {
      if (term.source !== source) return
      setTermState('连接断开', 'bad')
      notice('[终端] 连接断开（刷新页面可重连）')
      closeSource()
    }
    source.onopen = () => setTermState('已连接', 'ok')
  }

  /* ---------- 表面生命周期（标准：只有渲染面响应可见性） ----------
   * 这个页面唯一的渲染面就是那条 SSE 终端流：
   *   suspendRender  hidden/detached —— 关掉 SSE（渲染面全停）；pty 在服务端继续跑，
   *                  隐藏期间的输出留在 term 缓冲区，不算丢掉，也不触发 close。
   *   resumeRender    foreground/background —— 用 since=term.offset 重连，把漏掉的字节补回来。
   *   rehydrate       foreground —— 重画一次（宿主可能回收过 iframe 内容）。
   * 工具面（linux_*）与 pty 数据面始终在线，AI 的无头观察不受影响（清单 headlessObservation 的依据）。
   */
  const surface = { suspended: false }

  function suspendRender() {
    if (surface.suspended) return
    surface.suspended = true
    closeSource()
  }

  function resumeRender() {
    if (!surface.suspended) return
    surface.suspended = false
    if (!term.source && term.opened) connectStream()
  }

  function rehydrate() {
    if (!term.source && term.opened) connectStream()
    render()
  }

  if (window.CapyclawVisibility) {
    window.CapyclawVisibility.attach({
      onVisibility: (state) => { term.visibility = state },
      suspendRender: suspendRender,
      resumeRender: resumeRender,
      rehydrate: rehydrate,
    })
  }

  async function sendInput(data) {
    try {
      await request('api/term/input', { method: 'POST', body: JSON.stringify({ name: term.name, data }) })
    } catch (error) {
      setTermState(`输入失败：${error.message}`, 'bad')
    }
  }

  async function openTerminal() {
    setTermState('启动中…', 'warn')
    const size = viewportSize()
    term.cols = size.cols
    term.rows = size.rows
    try {
      await request('api/term/open', { method: 'POST', body: JSON.stringify({ name: term.name, cols: term.cols, rows: term.rows }) })
      term.opened = true
      term.offset = 0
      term.reauto = 0
      term.lines = ['']
      term.col = 0
      term.pending = ''
      term.screen.textContent = ''
      /* 隐藏期间只开 pty、不拉渲染流；回前台由 resumeRender 补连（since=0）。 */
      if (!surface.suspended) connectStream()
      await syncSize(true) // 已有终端可能是别的尺寸（比如 AI 先开的），对齐到当前窗口
      term.box.focus()
    } catch (error) {
      setTermState(`打开失败：${error.message}`, 'bad')
      notice(`[终端] 无法连接 Linux 沙箱：${error.message}`)
      notice('[终端] 确认 unkernel 套件已启用；宿主刚重启时需要刷新一次页面。')
    }
  }

  async function closeTerminal() {
    term.opened = false
    closeSource()
    try {
      await request('api/term/close', { method: 'POST', body: JSON.stringify({ name: term.name }) })
    } catch {
      /* 已经没有终端 */
    }
    setTermState('未连接')
  }

  term.btnOpen.addEventListener('click', () => openTerminal())
  term.btnClose.addEventListener('click', () => closeTerminal())

  term.box.addEventListener('keydown', (event) => {
    if (!term.source) return
    const map = { Enter: '\r', Backspace: '\x7f', Tab: '\t', Escape: '\x1b', ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D', Home: '\x1b[H', End: '\x1b[F', Delete: '\x1b[3~' }
    let out = null
    if (event.ctrlKey && !event.altKey && /^[a-zA-Z]$/.test(event.key)) {
      out = String.fromCharCode(event.key.toLowerCase().charCodeAt(0) - 96)
    } else if (map[event.key]) {
      out = map[event.key]
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
      out = event.key
    }
    if (out === null) return
    event.preventDefault()
    sendInput(out)
  })

  term.box.addEventListener('paste', (event) => {
    if (!term.source) return
    event.preventDefault()
    const text = (event.clipboardData || window.clipboardData).getData('text')
    if (text) sendInput(text.replace(/\n/g, '\r'))
  })

  // 页面加载即打开终端，直接进入 shell。
  openTerminal()
})()
