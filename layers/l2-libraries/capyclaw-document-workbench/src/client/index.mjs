/**
 * 浏览器编辑器客户端：租约/心跳/长轮询/镜像/应用/截图请求。
 *
 * 不直接碰 DOM 与具体编辑器；加载、dump、应用、截图渲染都由 adapter 注入。
 * 该文件必须保持 browser-safe：禁止 import node:*。
 *
 * 生命周期加固（2026-11-17 跨会话串写事故后的结构整改）：
 *  A 结构化取消——每 client 一个 AbortController，stop 即 abort，在飞请求立刻 reject；
 *    stopped 是终态（单调），ensureLinked/claimLoop/activate 都认它，不再复活旧 client。
 *  B 单写者所有权——adapter 包成 guardAdapter 边界，stopped 时一切写操作 no-op，
 *    一条不变量替代散落的自觉检查，漏检也不会污染共享画面。
 *  D 确定性停机——stop() 可 await（排水在飞 pump/shoot），调用方确知旧 client 安静后
 *    再 restore 新会话，取代「睡 3.5s 再 re-assert」的补丁。
 *
 * 表面生命周期（docs/SURFACE-LIFECYCLE-STANDARD.md P2/P3）：本客户端的桥接/仲裁面
 * （claimLoop / pump / 心跳 / pushState）永远在线、与可见性无关，绝不节流；新增的
 * 可见性订阅只把宿主信号转成 onVisibility 回调，由编辑器适配器挂起渲染面。
 */

import { createVisibilitySubscriber } from './visibility.mjs'
/* 心跳节奏单一真源（P2-13b）：与 plugin-kit heartbeat-worker 同拍，消除 4s/3s 漂移。
 * 该常量模块零依赖、browser-safe，可被本客户端 bundle 直接 import。 */
import { HEARTBEAT_INTERVAL_MS } from '@capyclaw/plugin-kit/editor/heartbeat'

/* 订阅器连同协议常量一并透出，消费者从 /client 一个入口即可拿到。 */
export { createVisibilitySubscriber } from './visibility.mjs'

const DEFAULTS = {
  pollTimeoutSec: 3,
  claimRetryMs: 800,
  activeClaimRetryMs: 1500,
  /* 心跳间隔取 plugin-kit 单一真源 HEARTBEAT_INTERVAL_MS（3s），与 heartbeat-worker.js
   * 的 setInterval 字面量同拍（worker 侧由 plugin-kit drift 测试钉死，防再次漂移）。 */
  heartbeatMs: HEARTBEAT_INTERVAL_MS,
  stateDebounceMs: 800,
  errorRetryMs: 500,
  shotIdleMs: 3000,
  /* 待命 claim 连续失败时的退避上限：前几次保持快节奏（服务重启后尽快回连），
   * 持续失败才指数退避到该上限，避免对宕机服务高频空转。 */
  claimRetryMaxMs: 3000,
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 单写者所有权边界（B）：已停的 client 绝不能再改共享 adapter。
 * 就地换会话后，旧 client 可能仍有在飞续体跑到 adapter 调用点；散落的 stopped
 * 自觉检查容易漏，这里在 adapter 边界统一强制——stopped 时写操作（load/apply/
 * applyUi/renderScreenshot）一律 no-op，读操作（dump/meta/isMounted/onChange）原样透传。
 */
function guardAdapter(adapter, isStopped) {
  return {
    ...adapter,
    load: (value, opts) => (isStopped() ? undefined : adapter.load(value, opts)),
    apply: (cmds) => (isStopped() ? undefined : adapter.apply(cmds)),
    applyUi: (cmds) => (isStopped() ? undefined : adapter.applyUi?.(cmds)),
    renderScreenshot: (opts) => (isStopped() ? Promise.resolve('') : adapter.renderScreenshot?.(opts)),
  }
}

export function createEditorClient({
  api,
  apiBase = '',
  clientId,
  sessionId = '',
  shadow = false,
  adapter,
  authority = 'server',
  documentKey = 'document',
  documentPath = '/document',
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  workerFactory = null,
  heartbeatWorkerUrl = './heartbeat-worker.js',
  singletonKey = 'document-workbench-singleton',
  intervals = {},
  onStatus = () => {},
  onNote = () => {},
  /* 渲染面可见性回调（标准 §4）：宿主信号 → 适配器挂起/恢复渲染。
   * 只影响渲染面；桥接面节奏不受它驱动（P2/P3）。 */
  onVisibility = () => {},
} = {}) {
  if (typeof api !== 'function') throw new Error('createEditorClient 需要 api(path, init)')
  if (!adapter || typeof adapter.load !== 'function' || typeof adapter.dump !== 'function') {
    throw new Error('createEditorClient 需要 adapter.load / adapter.dump')
  }
  if (authority !== 'server' && authority !== 'editor') {
    throw new Error('authority 只能是 server 或 editor')
  }

  const timing = { ...DEFAULTS, ...intervals }
  const st = {
    clientId,
    active: false,
    stopped: false,
    heartbeat: null,
    heartbeatWorker: null,
    lastSeq: 0,
    lastShotReq: 0,
    lastUiSeq: 0,
    busy: false,
    shooting: false,
    pumping: false,
    watching: false,
    onchange: null,
    unsubscribe: null,
    stateTimer: null,
    shotCache: null,
    singletonKey,
    pendingShotReq: null,
    pendingShotOpts: null,
    lastClaimError: '',
    restoreError: '',
    claimFailures: 0,
    /* 唤醒机制：online/focus/visibilitychange 到来时立即打断退避睡眠重试 claim，
     * 不必等满退避间隔——网络恢复/回到前台时尽快回连。 */
    wakeFlag: false,
    wakeResolve: null,
    wakeListeners: [],
    /* 渲染面可见性（标准 §3/§4）：初始 foreground，宿主信号驱动迁移。
     * 订阅器在 claimLoop 注册唤醒监听处创建并 start，stop() 一并摘除。 */
    visibilityState: 'foreground',
    visibilitySubscriber: null,
    /* A：结构化取消——stop 即 abort，在飞请求立刻 reject。 */
    abort: new AbortController(),
    /* D：可 await 停机排水——记录在飞 pump/shoot 任务，stop 等它们 settle。 */
    pumpTask: null,
    shootTask: null,
    stopTask: null,
  }

  /* B：把 adapter 包成所有权边界（重赋值参数绑定，下文所有 adapter.* 自动走守卫）。
   * 上面校验用的是原始 adapter；包装后 stopped 时写操作一律 no-op。 */
  adapter = guardAdapter(adapter, () => st.stopped)

  const note = (message, kind = '') => onNote(message, kind)
  const badge = (text, kind = '') => onStatus(text, kind)

  /* 失败原因必须留在页面上。以前 claim/restore 的 catch 一律静默 return false，
   * 现象是「编辑器装起来了，可是里面不是我的稿子，也没有任何提示」——用户看到的是
   * 一扇别人的示例稿，agent 看到的是 owner=''、editorConnected=false，两边都没线索。 */
  const describeError = (caught) => {
    const text = String((caught && caught.message) || caught || '').trim()
    return text || '原因不明'
  }

  /* 唤醒：置位标志并打断当前退避睡眠。事件（online/focus/可见）到来时调用。 */
  function wake() {
    st.wakeFlag = true
    const resolve = st.wakeResolve
    st.wakeResolve = null
    if (resolve) resolve()
  }

  /* 可被唤醒打断的睡眠：有待处理唤醒则立即返回，否则睡满 ms。 */
  function sleepOrWake(ms) {
    if (st.stopped) return Promise.resolve()
    if (st.wakeFlag) { st.wakeFlag = false; return Promise.resolve() }
    return new Promise((resolve) => {
      const timer = setTimeout(() => { st.wakeResolve = null; resolve() }, ms)
      st.wakeResolve = () => { clearTimeout(timer); st.wakeResolve = null; resolve() }
    })
  }

  /* 待命 claim 的退避：前 3 次保持基础节奏（重启后尽快回连），之后指数退避到上限，
   * 叠加 ±25% 抖动避免多窗口同时重试造成惊群。成功 claim 会把 failures 清零。 */
  function claimDelay(failures) {
    const base = timing.claimRetryMs
    if (failures <= 3) return base
    const exp = Math.min(timing.claimRetryMaxMs, base * Math.pow(1.6, failures - 3))
    return Math.round(exp * (0.75 + Math.random() * 0.5))
  }

  function request(path, init) {
    /* A：所有请求挂本 client 的取消信号；stop() abort 后在飞请求立刻 reject。 */
    return api(path, { ...(init || {}), signal: st.abort.signal })
  }

  function post(path, body) {
    return request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  async function claim(force) {
    try {
      /* 能力/版本随 claim 上报，服务端存进 owner.meta；
       * 工具可据此判断页面是否支持某个 op（例如 import-pptx）。 */
      const meta = typeof adapter.meta === 'function' ? adapter.meta() : null
      /* 影子显示器：meta 声明 shadow:true，服务端/工具据此区分「兜底无头渲染」与真实
       * 用户窗口。影子永远礼貌 claim（force=false），真实窗口到来时经租约 'lost' 让位。 */
      const claimMeta = shadow ? { ...(meta && typeof meta === 'object' ? meta : {}), shadow: true } : meta
      const result = await post('/claim', {
        id: st.clientId,
        force: !!force,
        ...(claimMeta && typeof claimMeta === 'object' ? { meta: claimMeta } : {}),
      })
      if (result && result.ok) {
        st.lastClaimError = ''
        return true
      }
      st.lastClaimError = String((result && (result.error || result.reason)) || '服务端拒绝了 claim')
      return false
    } catch (caught) {
      st.lastClaimError = describeError(caught)
      return false
    }
  }

  async function ensureLinked() {
    for (let attempt = 1; ; attempt += 1) {
      if (st.stopped) return /* A：已停的 client 不再无限重试 claim（换会话后旧 client 失效） */
      if (await claim(!shadow)) return
      /* 无限重试本身没问题，但一声不响就成问题了：第一次失败就要把原因说出来。 */
      if (attempt === 1 || attempt % 10 === 0) {
        const reason = st.lastClaimError || '原因不明'
        note(`链接编辑器失败（第 ${attempt} 次）：${reason}`, 'error')
        badge('离线', 'warn')
      }
      await sleepOrWake(claimDelay(attempt))
      if (st.stopped) return
    }
  }

  async function restore() {
    try {
      const doc = await request('')
      const value = doc && doc[documentKey]
      if (value !== undefined && value !== null) await adapter.load(value, { origin: 'server' })
      st.lastSeq = Number(doc && doc.seq) || 0
      st.lastUiSeq = Number(doc && doc.ui_seq) || 0
      st.restoreError = ''
      return doc
    } catch (caught) {
      /* 镜像不可用 = 保留编辑器默认文档；但必须把原因写在页面上，
       * 否则现象就是「打开的是别人的示例稿」，没人知道为什么。 */
      st.restoreError = describeError(caught)
      note(`读取服务端文档失败：${st.restoreError}（当前显示的是编辑器自带的示例文档）`, 'warn')
      return null
    }
  }

  async function activate() {
    if (st.stopped) return /* A：stopped 是终态，已停的 client 不能被复活（生命周期单调） */
    if (st.active) return
    st.active = true
    /* 影子不写单例键：否则真实 GUI 窗口会因 storage 事件误入待命。影子的所有权
     * 完全由租约治理（让位走 worker 'lost'），不参与 localStorage 单例选举。 */
    if (!shadow) {
      try { storage?.setItem(st.singletonKey, st.clientId) } catch { /* quota / privacy mode */ }
    }
    badge('', 'ok')
    /* 别把 restore 刚写出来的失败原因一抹了事：那条提示是用户唯一能看到的线索。 */
    if (!st.restoreError) note('')
    watch()
    pump()
    startHeartbeatWorker()

    /* 补发未完成的截图请求：编辑器重启后旧请求的结果丢失。 */
    try {
      const status = await request('/status')
      if (status && status.shot_req > 0
        && (!status.shot || (status.shot.req | 0) < status.shot_req)) {
        st.lastShotReq = status.shot_req
        shoot(status.shot_req, status.shot_opts)
      }
    } catch { /* 下一轮 pump 兜底 */ }
  }

  async function claimLoop() {
    /* 影子不监听单例 storage 事件（它不写单例键，也不因 GUI 写键而待命）；
     * 影子的待命/让位一律由租约状态驱动。 */
    if (!shadow && storage && typeof window !== 'undefined' && window.addEventListener) {
      /* 登记进 st.wakeListeners：stop() 统一摘除。就地换会话反复 create/stop 时
       * 匿名监听会连同整个 st（含截图缓存）泄漏在 window 上。 */
      const onSingleton = (event) => {
        if (event.key === st.singletonKey && event.newValue && event.newValue !== st.clientId) {
          if (st.active) {
            st.active = false
            stopHeartbeatWorker()
            badge('', 'standby')
            note('')
          }
        }
      }
      window.addEventListener('storage', onSingleton)
      st.wakeListeners.push([window, 'storage', onSingleton])
    }

    /* 网络恢复 / 回到前台 / 标签页重新可见时立即唤醒重试，不等满退避间隔。
     * 监听器登记进 st.wakeListeners，stop() 时统一摘除（不泄漏）。 */
    const onWake = () => wake()
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('online', onWake)
      window.addEventListener('focus', onWake)
      st.wakeListeners.push([window, 'online', onWake], [window, 'focus', onWake])
    }
    if (typeof document !== 'undefined' && document.addEventListener) {
      const onVisible = () => { if (!document.hidden) wake() }
      document.addEventListener('visibilitychange', onVisible)
      st.wakeListeners.push([document, 'visibilitychange', onVisible])
    }

    /* 渲染面可见性订阅（标准 §4 信号通道）：宿主 postMessage → onVisibility，
     * 编辑器适配器据此挂起/恢复渲染。上面的 online/focus/visibilitychange 只是
     * 桥接面的「回来即唤醒重连」，与表面可见性正交，两者互不替代。
     *
     * P2/P3 边界：本订阅【只】驱动渲染面。claimLoop 的 claim 重试、pump 长轮询、
     * 心跳（Worker 4s / 主线程降级 3s）、pushState 防抖 800ms 在任何可见性状态
     * 下都保持原节奏——隐藏绝不释放租约、绝不打断 AI 写入（标准 §5 桥接面列）。 */
    if (!st.visibilitySubscriber) {
      st.visibilitySubscriber = createVisibilitySubscriber({
        onState: (state) => {
          st.visibilityState = state
          onVisibility(state)
        },
      })
      st.visibilitySubscriber.start()
    }

    /* 从第一刻就开始看内容：待命窗口也要跟上，不能等抢到租约才第一次读。
     * pump() 自己幂等（st.pumping 守着），activate() 里再调一次是空操作；
     * 写、截图、回执仍然只由 active 窗口做。 */
    pump()

    /* 影子首 claim 也礼貌（force=false）：真实窗口持租约时影子安静待命，绝不抢占。 */
    let firstClaim = !shadow
    for (;;) {
      if (st.stopped) break
      if (!st.active) {
        if (await claim(firstClaim)) {
          firstClaim = false
          st.claimFailures = 0
          await activate()
        } else {
          firstClaim = false
          st.claimFailures += 1
          badge('', 'standby')
          /* 第 1 次失败就把原因说出来；之后每 10 次再说一次，不刷屏也不静默。 */
          if (st.claimFailures === 1 || st.claimFailures % 10 === 0) {
            note(`链接编辑器失败（第 ${st.claimFailures} 次）：${st.lastClaimError || '原因不明'}`, 'warn')
          }
        }
      }
      if (st.active) await sleepOrWake(timing.activeClaimRetryMs)
      else await sleepOrWake(claimDelay(st.claimFailures))
    }
  }

  /** editor authority：应用一批命令并回执。 */
  async function apply(doc) {
    if (st.stopped) return /* 已停的 client 不再应用命令/回执（就地换会话后旧 client 失效） */
    st.busy = true
    let applied = 0
    let error = ''
    try {
      applied = await adapter.apply(doc.cmds || [])
      if (!Number.isFinite(applied)) applied = (doc.cmds || []).length
    } catch (caught) {
      error = String((caught && caught.message) || caught)
      if (!adapter.isMounted?.()) st.lastSeq = 0
    }
    try {
      await post('/ack', { seq: doc.seq, applied, error })
    } catch { /* 回执失败由下一轮轮询补 */ }
    st.busy = false
    note(error ? `第 ${doc.seq} 队应用失败：${error}` : `第 ${doc.seq} 队已应用（${applied} 条）`, error ? 'error' : 'ok')
    Promise.resolve().then(() => pushState(doc.seq)).catch(() => {})
  }

  /** 本地快捷命令：直接改编辑器，然后把镜像推回服务端。 */
  async function applyLocal(commands) {
    if (st.stopped) return /* 已停的 client 不再改共享编辑器 */
    st.busy = true
    try {
      await adapter.apply(commands || [])
      await pushState()
    } finally {
      st.busy = false
    }
  }

  /** 经服务端权威批次执行命令（POST 主端点 → runBatch）：与 agent 写入同一条
   *  路径——服务端 applyOp + journal + 串行队列，UI 不再私设写路径。返回轻量
   *  回执 {seq, applied_seq, applied, error}；镜像同步交给 watch 循环。 */
  async function pushCommands(commands, title) {
    return post('', { cmds: commands || [], ...(title ? { title } : {}) })
  }

  /** 单轮长轮询；pump 循环调用它，测试也可单独调用。
   *
   * 待命（standby）也要照着看：另一个窗口在编辑时，这扇窗只是不能写，但必须继续
   * 跟上内容——否则用户会盯着一份已经过期的画面（甚至空态），以为「稿子没生成」。
   * 写、截图、回执仍然只在 active 时才做。 */
  async function pumpOnce() {
    if (st.stopped) return false
    const doc = await request(`/watch?seq=${st.lastSeq}&shot=${st.lastShotReq}&ui=${st.lastUiSeq}&timeout=${timing.pollTimeoutSec}`)
    /* A 已 abort 在飞长轮询；这里再认一次 stopped 是边界兜底（B 的 guardAdapter
     * 也保证即使漏检，已停 client 的 adapter.load 仍是 no-op，不会灌旧会话 deck）。 */
    if (st.stopped || !doc) return false

    /* 服务端 shot_req 计数被重置（runtime 换代/服务重启）时回退本地游标，
       否则 doc.shot_req 永远小于旧游标，截图从此失灵直到页面刷新。 */
    if ((doc.shot_req | 0) < (st.lastShotReq | 0)) st.lastShotReq = doc.shot_req | 0
    if (st.active && doc.shot_req && doc.shot_req > st.lastShotReq) {
      st.lastShotReq = doc.shot_req
      shoot(doc.shot_req, doc.shot_opts)
    }

    if ((doc.seq | 0) !== (st.lastSeq | 0)) {
      st.lastSeq = doc.seq | 0
      if (authority === 'editor') {
        if (st.active && doc.cmds && doc.cmds.length) await apply(doc)
      } else if (st.lastSeq > 0) {
        st.busy = true
        try {
          const mirror = await request(documentPath)
          if (st.stopped) return false /* 取镜像途中被停：不 load（finally 会复位 busy） */
          const value = mirror && mirror[documentKey]
          if (value !== undefined) await adapter.load(value, { origin: 'server' })
        } catch { /* 镜像失败下一轮重试 */ }
        finally { st.busy = false }
      }
    }

    if ((doc.ui_seq | 0) > (st.lastUiSeq | 0)) {
      st.lastUiSeq = doc.ui_seq | 0
      st.busy = true
      try {
        const uiDoc = await request('/ui')
        if (st.stopped) return false /* 同镜像分支：已停的 client 不再动共享 adapter */
        await adapter.applyUi?.(uiDoc.ui || [])
      } catch { /* 页面级命令失败不阻塞下一轮 */ }
      finally { st.busy = false }
    }
    return true
  }

  function pump() {
    if (st.pumping) return st.pumpTask
    st.pumping = true
    /* D：记录在飞 pump 任务，stop() 排水时 await 它确知轮询已安静。 */
    st.pumpTask = (async () => {
      try {
        for (;;) {
          if (st.stopped) break
          /* 待命也继续轮询：看得见最新内容，只是写不进去（写与截图都在 pumpOnce 里按
           * active 判过）。这样「另一个窗口在编辑」不会让这扇窗停在旧画面。 */
          try { await pumpOnce() } catch { if (!st.stopped) await sleep(timing.errorRetryMs) }
        }
      } finally {
        st.pumping = false
      }
    })()
    return st.pumpTask
  }

  /** 截图：永远回传新渲染帧，不回旧缓存。
   *  opts 是服务端随请求带来的渲染选项（例如只拍第 N 页 / 指定宽度），
   *  adapter 不认识就直接忽略——协议对老适配器透明。 */
  function shoot(req, opts = null) {
    if (st.shooting) {
      st.pendingShotReq = req
      st.pendingShotOpts = opts
      return st.shootTask
    }
    if (st.stopped) return Promise.resolve() /* 已停的 client 不再渲染/回传截图 */
    st.shooting = true
    /* D：记录在飞 shoot 任务，stop() 排水时 await 它。 */
    st.shootTask = (async () => {
      try {
        const idleDeadline = Date.now() + timing.shotIdleMs
        while (st.busy && !st.stopped && Date.now() < idleDeadline) await sleep(100)

        let current = req
        let currentOpts = opts
        for (;;) {
          let data = ''
          for (let attempt = 0; attempt < 2 && !data; attempt++) {
            try { data = await adapter.renderScreenshot(currentOpts || undefined) } catch { await sleep(400) }
          }
          if (!data) {
            try { await post('/shot-result', { req: current, data: '' }) } catch { /* 工具端会快速失败 */ }
            throw new Error('画面渲染为空')
          }
          st.shotCache = data
          if (st.stopped) break /* 渲染途中被停：不回传旧会话画面 */
          await post('/shot-result', { req: current, data })
          if (st.pendingShotReq && st.pendingShotReq !== current) {
            current = st.pendingShotReq
            currentOpts = st.pendingShotOpts
            st.pendingShotReq = null
            st.pendingShotOpts = null
            continue
          }
          break
        }
      } catch (caught) {
        badge('', 'error')
        note('截图失败：' + String((caught && caught.message) || caught))
      } finally {
        st.shooting = false
        st.pendingShotReq = null
        st.pendingShotOpts = null
      }
    })()
    return st.shootTask
  }

  /** 编辑器 change → 防抖 POST /state（agent 的「看」）。 */
  function watch() {
    if (st.watching || typeof adapter.onChange !== 'function') return
    st.watching = true
    st.onchange = () => {
      clearTimeout(st.stateTimer)
      st.stateTimer = setTimeout(() => { pushState().catch(() => {}) }, timing.stateDebounceMs)
    }
    st.unsubscribe = adapter.onChange(st.onchange) || null
  }

  async function pushState(seq) {
    if (!st.active) return
    if (adapter.isMounted && !adapter.isMounted()) return
    try {
      /* E：镜像携带客户端身份与会话声明，供服务端 journal 留痕与 validateState
       * 校验（异会话镜像响亮拒绝）。sessionId 可选，旧宿主不带也兼容。 */
      const body = { [documentKey]: adapter.dump(), clientId: st.clientId }
      if (sessionId) body.sessionId = sessionId
      if (seq != null) body.seq = Number(seq)
      else if (st.lastSeq) body.seq = Number(st.lastSeq)
      await post('/state', body)
    } catch { /* 下一轮 change 再推 */ }
  }

  function release() {
    try {
      if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
        const body = new Blob([JSON.stringify({ id: st.clientId })], { type: 'application/json' })
        navigator.sendBeacon(apiBase + '/release', body)
        return
      }
      /* release 常在 stop() 之后调用（换会话/关页），不能挂已 abort 的信号——
       * 直接走 api（不经 request 的 signal），确保租约释放送达。 */
      api('/release', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: st.clientId }),
      }).catch(() => {})
    } catch { /* 页面关闭路径不能抛 */ }
  }

  /* ---- Web Worker 心跳（不受标签页节流影响） ---- */
  function startHeartbeatWorker() {
    if (st.heartbeatWorker) return
    try {
      const worker = workerFactory
        ? workerFactory()
        : (typeof Worker !== 'undefined' ? new Worker(heartbeatWorkerUrl) : null)
      if (!worker) { startFallbackHeartbeat(); return }
      st.heartbeatWorker = worker
      if (st.heartbeat) { clearInterval(st.heartbeat); st.heartbeat = null }
      worker.onmessage = (event) => {
        const msg = event.data || {}
        if (msg.type === 'fatal') {
          /* 连续多次心跳失败才降级到主线程——瞬时单次失败让 worker 自己重试，
           * 保住抗标签页节流的能力（隐藏窗口主线程定时器会被浏览器节流到分钟级）。 */
          stopHeartbeatWorker()
          startFallbackHeartbeat()
        } else if (msg.type === 'lost') {
          /* 租约被别的窗口抢走：worker 已自停。清掉它（重连后重建），回到待命，
           * 由 claimLoop 礼貌重 claim——不 force 抢回，尊重当前所有者。 */
          stopHeartbeatWorker()
          if (st.active) {
            st.active = false
            badge('', 'standby')
            note('编辑器所有权已转移到其他窗口，正在重新链接', 'warn')
          }
        } else if (msg.type === 'recovered') {
          if (st.active) badge('', 'ok')
        }
        /* 瞬时 'error' 不再立即降级：worker 内部重试，达到 fatal 阈值才降级。 */
      }
      worker.onerror = () => {
        stopHeartbeatWorker()
        startFallbackHeartbeat()
      }
      worker.postMessage({ type: 'start', data: { clientId: st.clientId, apiBase } })
    } catch {
      startFallbackHeartbeat()
    }
  }

  function stopHeartbeatWorker() {
    if (st.heartbeatWorker) {
      try { st.heartbeatWorker.postMessage({ type: 'stop' }) } catch { /* ignore */ }
      try { st.heartbeatWorker.terminate() } catch { /* ignore */ }
      st.heartbeatWorker = null
    }
    if (st.heartbeat) {
      clearInterval(st.heartbeat)
      st.heartbeat = null
    }
  }

  function startFallbackHeartbeat() {
    if (st.heartbeat) return
    st.heartbeat = setInterval(async () => {
      if (!st.active) return
      const ok = await claim()
      if (!ok) {
        st.active = false
        badge('', 'standby')
        note(`心跳丢失：${st.lastClaimError || '原因不明'}（正在重连）`, 'warn')
      }
    }, timing.heartbeatMs)
  }

  async function stop() {
    if (st.stopped) return st.stopTask /* 幂等：重复 stop 返回同一个排水 Promise */
    st.stopped = true
    st.active = false
    clearTimeout(st.stateTimer)
    st.stateTimer = null
    stopHeartbeatWorker()
    /* 摘除唤醒监听并唤醒一次：让正在退避睡眠的 claimLoop 立刻认 stopped 退出，
     * 不再泄漏 window/document 监听器（就地换会话会反复 create/stop）。 */
    for (const [target, type, handler] of st.wakeListeners) {
      try { target.removeEventListener(type, handler) } catch { /* ignore */ }
    }
    st.wakeListeners = []
    /* 渲染面订阅对称拆卸（P6）：摘除 message/visibilitychange 监听，不泄漏。 */
    try { st.visibilitySubscriber?.stop() } catch { /* ignore */ }
    st.visibilitySubscriber = null
    /* 单例键只进不出会让 localStorage 键随会话数无界累积（ppt 每会话一个键）。
     * 停用时若键仍归本 client 所有则删除；归别的窗口则不动。 */
    if (!shadow && storage) {
      try { if (storage.getItem(st.singletonKey) === st.clientId) storage.removeItem(st.singletonKey) } catch { /* quota / privacy mode */ }
    }
    wake()
    try { st.unsubscribe?.() } catch { /* ignore */ }
    st.unsubscribe = null
    st.watching = false
    /* A：abort 在飞请求（watch/mirror/ui/shot-result/claim），让它们立刻 reject。 */
    try { st.abort.abort() } catch { /* ignore */ }
    /* D：排水——等在飞 pump/shoot settle，调用方可 await stop() 确知旧 client 已安静，
     * 再 restore 新会话（确定性切换握手，取代 SWITCH_REASSERT_MS 睡觉补丁）。 */
    st.stopTask = Promise.allSettled([st.pumpTask, st.shootTask].filter(Boolean)).then(() => {})
    return st.stopTask
  }

  return {
    state: st,
    /* 渲染面当前可见性（标准 §3）：foreground/background/hidden/detached。
     * 只读投影；迁移由宿主信号驱动，桥接面不读它来节流。 */
    get visibilityState() { return st.visibilityState },
    claim,
    ensureLinked,
    restore,
    activate,
    claimLoop,
    apply,
    applyLocal,
    pushCommands,
    pumpOnce,
    pump,
    shoot,
    watch,
    pushState,
    release,
    startHeartbeatWorker,
    stopHeartbeatWorker,
    startFallbackHeartbeat,
    stop,
    note,
    badge,
  }
}