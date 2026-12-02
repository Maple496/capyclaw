/**
 * RSP 控制端工具面（rsp_*）。经 toolHost.defineTool/defineCapability 定义，
 * 由 workbench.createRegistry 装配、registerWithDsh 注册进 DSH。
 *
 * 坐标人体工学：鼠标/拖拽默认接受「最近一帧的像素坐标」（space:"frame"），
 * 控制端用最近帧尺寸 + hello 逻辑尺寸换算成逻辑点上线（协议合规）；space:"logical" 直传。
 */
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { splitText, MAX_TEXT_UNITS } from './client.mjs'
import { sessionFromExec } from './session-mode.mjs'

const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024
// 抓帧落盘只保留最近 N 张：AI 每步动作后都会抓帧验证，无上限会无界累积磁盘。
const MAX_SAVED_FRAMES = 40
// 只有「刚注入过」才把 rsp_screen 的等待锚到动作之后；太旧的注入不该再拖慢一次普通抓帧。
const RECENT_INJECT_MS = 8000
// 帧龄超过这个值就当「画面可能停滞」：AI 拿着旧帧做判断会点错位置，必须看得见并给出可行动提示。
const STALE_FRAME_MS = 3000
const MODIFIERS = new Set(['cmd', 'ctrl', 'alt', 'shift'])
const MOUSE_ACTIONS = new Set(['move', 'down', 'up', 'click', 'scroll'])
const BUTTONS = new Set(['left', 'right', 'middle'])

// AI 只关心自己看到的帧：帧率、质量、宽度。h264 三参属于人眼实时画面，不进 AI 工具面。
const QUALITY_KNOBS = ['jpegFps', 'jpegQuality', 'maxWidth']

// ---- 输出辅助 ----
function ok(text, extra) { return { content: [{ type: 'text', text }], isError: false, ...(extra || {}) } }
function okBlocks(blocks) { return { content: blocks, isError: false } }
function fail(code, message, hint) {
  const text = `[${code}] ${message}` + (hint ? `\n提示：${hint}` : '')
  return { content: [{ type: 'text', text }], isError: true }
}
function errToResult(e) { return fail(e.code || 'error', e.message || String(e), hintFor(e.code)) }
function hintFor(code) {
  return ({
    not_connected: '先调用 rsp_connect（可无参重连本会话记住的目标，或 name 选已记住别名）。',
    agent_starting: '宿主刚重启时本机 agent 要几秒才监听：稍等再 rsp_connect；若一直连不上，检查 profile 是否加载了 @local/rsp-agent-win（未挂载时端口没人听）。',
    error: '被控端不可达：检查地址/端口/防火墙；本机自控时确认 rsp-agent-win 已随宿主挂载并监听（rsp_status 的 target.baseUrl 端口上应有 agent）。',
    no_target: '调用 rsp_connect 并传入被控端 url（或 host+port）与 token；或用 name 选已记住目标（rsp_status 的 remembered.targets）。',
    unauthorized: '令牌无效：向被控端重新获取令牌后 rsp_connect 刷新。',
    forbidden: '被控端禁用了操控通道（只读共享）；画面仍可看。',
    engine_unavailable: '被控端引擎未就绪/离线；稍后重试或检查被控端。',
    no_frame: '先调用 rsp_screen 获取画面，再用帧像素坐标操控。',
    no_dimensions: '尚未收到 hello/info 尺寸；先 rsp_screen 或 rsp_status。',
    bad_event: '检查事件字段是否符合 RSP/1 §5。',
    unsupported: '被控端为旧版 agent，不支持运行时调参；升级 rsp-agent-win 并重启宿主后重试。',
  })[code] || ''
}

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)) }

function logicalDims(client) {
  if (client.hello) return { width: client.hello.width, height: client.hello.height }
  if (client.info?.screen) return { width: client.info.screen.width, height: client.info.screen.height }
  return null
}

/** 把工具坐标换算为逻辑点。space:frame 用最近帧尺寸映射；logical 直传。 */
function toLogical(client, x, y, space) {
  const logical = logicalDims(client)
  if (!logical || !logical.width || !logical.height) { const e = new Error('缺少屏幕逻辑尺寸'); e.code = 'no_dimensions'; throw e }
  if (space === 'logical') return { x: clamp(Number(x), 0, logical.width), y: clamp(Number(y), 0, logical.height), logical }
  const f = client.lastFrame
  if (!f || !f.width || !f.height) { const e = new Error('尚无画面帧，无法按帧像素定位'); e.code = 'no_frame'; throw e }
  const lx = Number(x) / f.width * logical.width
  const ly = Number(y) / f.height * logical.height
  return { x: clamp(lx, 0, logical.width), y: clamp(ly, 0, logical.height), logical, frame: { width: f.width, height: f.height } }
}

/** 由工具参数构造 mouse 线上事件（逻辑点）。 */
function buildMouse(args, client) {
  const action = args.action
  if (!MOUSE_ACTIONS.has(action)) { const e = new Error(`action 必须是 move/down/up/click/scroll，收到 ${action}`); e.code = 'bad_event'; throw e }
  const ev = { cmd: 'mouse', action }
  if (action === 'scroll') {
    ev.dx = Math.trunc(Number(args.dx ?? 0)); ev.dy = Math.trunc(Number(args.dy ?? 0))
    return ev
  }
  if (args.x === undefined || args.y === undefined) { const e = new Error(`${action} 需要 x/y`); e.code = 'bad_event'; throw e }
  const space = args.space === 'logical' ? 'logical' : 'frame'
  const { x, y } = toLogical(client, args.x, args.y, space)
  ev.x = x; ev.y = y
  if (args.button !== undefined) {
    if (!BUTTONS.has(args.button)) { const e = new Error(`button 必须是 left/right/middle`); e.code = 'bad_event'; throw e }
    ev.button = args.button
  }
  if (args.clicks !== undefined) {
    const c = Math.trunc(Number(args.clicks))
    if (!(c >= 1 && c <= 3)) { const e = new Error('clicks 必须是 1…3'); e.code = 'bad_event'; throw e }
    ev.clicks = c
  }
  return ev
}

function buildKey(args) {
  if (args.action !== 'down' && args.action !== 'up') { const e = new Error('key action 必须是 down/up'); e.code = 'bad_event'; throw e }
  if (!args.code || typeof args.code !== 'string') { const e = new Error('key 需要 code（DOM KeyboardEvent.code）'); e.code = 'bad_event'; throw e }
  const ev = { cmd: 'key', action: args.action, code: args.code }
  if (args.modifiers !== undefined) {
    if (!Array.isArray(args.modifiers)) { const e = new Error('modifiers 必须是数组'); e.code = 'bad_event'; throw e }
    for (const m of args.modifiers) if (!MODIFIERS.has(m)) { const e = new Error(`modifier 必须是 cmd/ctrl/alt/shift，收到 ${m}`); e.code = 'bad_event'; throw e }
    if (args.modifiers.length) ev.modifiers = args.modifiers
  }
  return ev
}

/** 归一化 batch 里的单个事件（可省略 cmd，按字段推断）。 */
function normalizeBatchEvent(ev, client) {
  if (!ev || typeof ev !== 'object') { const e = new Error('batch 事件必须是对象'); e.code = 'bad_event'; throw e }
  const cmd = ev.cmd || (ev.code ? 'key' : (ev.text !== undefined ? 'text' : 'mouse'))
  if (cmd === 'mouse') return buildMouse(ev, client)
  if (cmd === 'key') return buildKey(ev)
  if (cmd === 'text') {
    if (typeof ev.text !== 'string') { const e = new Error('text 事件需要字符串 text'); e.code = 'bad_event'; throw e }
    return { cmd: 'text', text: ev.text }
  }
  const e = new Error(`未知 cmd ${cmd}`); e.code = 'bad_event'; throw e
}

function framesDir(manager) { return path.join(manager.hostDir || tmpdir(), 'frames') }

/** 只保留最近 MAX_SAVED_FRAMES 张抓帧，其余删除（防磁盘无界累积）。失败静默：抓帧主路径不受影响。 */
export function pruneFrames(dir) {
  try {
    const names = readdirSync(dir).filter((n) => /^frame-\d+\.jpg$/.test(n)).sort()
    for (const n of names.slice(0, Math.max(0, names.length - MAX_SAVED_FRAMES))) {
      try { unlinkSync(path.join(dir, n)) } catch {}
    }
  } catch {}
}

/** 已内联交付过的帧（client → {key, path, at}）：同一帧不重复回 base64。 */
const deliveredFrames = new WeakMap()

/**
 * 抓帧并组装 rsp_screen 结果（内联 JPEG + 落盘 + 坐标映射说明）。
 * 同一帧（按 at+字节数判定）再次被要求时不重复内联，只回 unchanged 元信息——
 * 模型不必为「画面没变」再吃一遍图片 token；确实要重看传 redeliver:true。
 */
async function screenResult(client, manager, { save = true, redeliver = false, expectAfter = 0 } = {}) {
  const f = client.lastFrame
  if (!f || !f.bytes) return fail('engine_unavailable', '尚无画面帧', '确认被控端引擎就绪（rsp_status 看 engine.ready）；稍后重试。')
  const logical = logicalDims(client)
  const key = `${f.at}:${f.bytes.length}`
  const prev = deliveredFrames.get(client)
  const sameFrame = !!prev && prev.key === key
  let filePath = sameFrame ? prev.path : null
  if (save !== false && !sameFrame) {
    try {
      const dir = framesDir(manager); mkdirSync(dir, { recursive: true })
      filePath = path.join(dir, `frame-${Date.now()}.jpg`)
      writeFileSync(filePath, f.bytes)
      pruneFrames(dir)
    } catch { filePath = null }
  }
  const scale = logical && f.width ? { x: logical.width / f.width, y: logical.height / f.height } : null
  const inline = f.bytes.length <= MAX_INLINE_IMAGE_BYTES
  const ageMs = Date.now() - f.at
  const blocks = []
  const meta = {
    frame: { width: f.width, height: f.height, bytes: f.bytes.length, ageMs },
    logical,
    frameToLogicalScale: scale,
    path: filePath,
    inline,
    coordinateNote: '默认 space="frame"：x/y 用本图像素坐标（左上原点），控制端自动换算为逻辑点。也可 space="logical" 直传逻辑点。',
  }
  if (ageMs > STALE_FRAME_MS) {
    meta.frameStale = true
    meta.frameStaleNote = `画面已 ${(ageMs / 1000).toFixed(1)}s 未更新：被控端采集可能停滞（窗口最小化/全屏独占/显示器休眠/采集进程挂了）。先看 rsp_status 的 engine.screenCapture 与 capture 错误；必要时 rsp_wake 点亮屏幕，或 rsp_disconnect + rsp_connect 重连。别拿这张旧帧当现状。`
  }
  if (expectAfter) meta.capturedAfterAction = f.at >= expectAfter
  if (sameFrame && !redeliver) {
    meta.unchanged = true
    meta.note = '与上次交付给你的帧完全相同（同一帧），未重复内联。内容没变就先别重看；确实需要重看传 redeliver:true。'
  } else if (inline) {
    blocks.push({ type: 'image', data: f.bytes.toString('base64'), mimeType: 'image/jpeg' })
    if (!sameFrame) deliveredFrames.set(client, { key, path: filePath, at: f.at })
  }
  if (expectAfter && f.at < expectAfter) {
    meta.staleNote = '最后一帧早于最近一次操作：被控端可能还没产出新帧（或画面无变化），别把这张图当作操作结果。'
  }
  blocks.push({ type: 'text', text: JSON.stringify(meta, null, 2) })
  return okBlocks(blocks)
}

/**
 * 写入类动作的统一返回：默认只回注入回执；screenshot=true 时等「注入之后」的新帧，
 * 把「做动作 + 看结果」合并成一次工具调用（省掉每步两次抓帧）。
 */
async function writeResult(client, manager, args, payload) {
  if (!args.screenshot) return ok(JSON.stringify(payload))
  const at = client.lastInjectAt || Date.now()
  await client.waitFrame(at, args.waitMs ?? 1500)
  const sr = await screenResult(client, manager, { save: true, redeliver: !!args.redeliver, expectAfter: at })
  return { content: [{ type: 'text', text: JSON.stringify(payload) }, ...sr.content], isError: false }
}

export function createRspCapabilities({ toolHost, manager, config = {} }) {
  const { defineTool, defineCapability } = toolHost
  const mountPath = config.mountPath || '/capyclaw/rsp'
  const since = '0.1.0'

  const capabilitiesTool = defineTool({
    name: 'rsp_capabilities', kind: 'read', since,
    description: '返回 RSP 控制端契约（协议 rsp/1、工具清单、能力）与当前连接状态。动作前先调用它确认工具可用、被控端已连接。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async (args, ctx) => {
      const { contract } = ctx
      const report = contract.report(mountPath)
      return ok(JSON.stringify({ protocol: 'rsp/1', contract: report, status: manager.status(sessionFromExec(ctx)) }, null, 2))
    },
  })

  const connectTool = defineTool({
    name: 'rsp_connect', kind: 'control', since,
    description: '连接被控端：传 url（http://host:port）或 host+port，以及 token；或 name 选用已记住的目标别名。校验 rsp/1、打开画面流与操控通道，并把目标记入跨会话共享的目标库（同基址再连可省略 token）。无参数时重连本会话记住的目标。每个会话独立连接，互不抢画面。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '被控端基址，如 http://192.168.1.5:8765' },
        host: { type: 'string', description: '主机名/IP（与 url 二选一）' },
        port: { type: 'integer', description: '端口，默认 8765' },
        token: { type: 'string', description: '访问令牌（bearer；新目标必填，已记住的同基址目标可省略）' },
        name: { type: 'string', description: '目标别名：单独传=选用已记住目标；与 url/host 同传=给新目标起名' },
        persist: { type: 'boolean', description: '是否持久化目标，默认 true' },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      try {
        const { info, status } = await manager.connect(args || {}, sessionFromExec(ctx))
        return ok(JSON.stringify({ ok: true, info: { protocol: info.protocol, service: info.service, serviceVersion: info.serviceVersion, screen: info.screen, control: info.control, engine: info.engine }, status }, null, 2))
      } catch (e) { return errToResult(e) }
    },
  })

  const disconnectTool = defineTool({
    name: 'rsp_disconnect', kind: 'control', since,
    description: '断开本会话的被控端连接（停止画面采集与操控，不影响其它会话）。forget=true 同时解除本会话与目标的记忆绑定（目标无其它引用时从库中删除）。',
    inputSchema: { type: 'object', properties: { forget: { type: 'boolean', description: '是否清除本会话的目标记忆，默认 false' } }, additionalProperties: false },
    handler: async (args, ctx) => { try { return ok(JSON.stringify(await manager.disconnect(args || {}, sessionFromExec(ctx)), null, 2)) } catch (e) { return errToResult(e) } },
  })

  const statusTool = defineTool({
    name: 'rsp_status', kind: 'read', since,
    description: '查看本会话连接状态：目标、画面/操控通道状态、hello 逻辑尺寸、最近帧尺寸/时延、观众数、引擎权限诊断、当前按下的键/钮；并附 remembered（跨会话记住的目标库，令牌掩码）与 sessions 绑定。【桌面 GUI 任务先看这里】target.baseUrl 为 127.0.0.1/localhost 即本机自控；已 connected 就直接 rsp_screen，不要向用户要令牌，也不要用 shell 去启动 GUI（explorer 单实例 handoff 会以退出码 1 结束，进程表也看不到，不代表失败）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async (args, ctx) => ok(JSON.stringify(manager.status(sessionFromExec(ctx)), null, 2)),
  })

  const screenTool = defineTool({
    name: 'rsp_screen', kind: 'read', since,
    description: '获取被控端当前屏幕帧（JPEG 内联回模型 + 落盘路径 + 帧/逻辑尺寸）。【打开我的电脑/某个盘/某个程序/某个窗口、点图标、看屏幕现状】这类桌面 GUI 动作先用它（本机自控同样可用），不要用 shell 启动 GUI。动作之后调用会自动等一帧晚于该动作的新帧（元信息 capturedAfterAction 标明）；返回 unchanged:true 表示与上次交付的帧完全相同，不要重复查看，确实要重看传 redeliver:true。返回的帧像素坐标可直接用于 rsp_mouse/rsp_drag（默认 space=frame）。',
    inputSchema: {
      type: 'object',
      properties: {
        fresh: { type: 'boolean', description: '等待比调用时刻更新的一帧，默认 false（有最近的注入操作时也会自动等操作之后的帧）' },
        waitMs: { type: 'integer', description: '等新帧的上限毫秒，默认 2000' },
        save: { type: 'boolean', description: '是否落盘 JPEG，默认 true' },
        redeliver: { type: 'boolean', description: '即使与上次交付的帧相同也重新内联图片，默认 false' },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      try {
        const client = await manager.requireClient(sessionFromExec(ctx))
        const a = args || {}
        // 刚注入过 → 只认动作之后的新帧；注入很久以前 → 不拿它拖慢普通抓帧。
        const recent = client.lastInjectAt && Date.now() - client.lastInjectAt < RECENT_INJECT_MS
        const at = recent ? client.lastInjectAt : 0
        const since = Math.max(a.fresh ? Date.now() : 0, at)
        if (since > 0 || !client.lastFrame) await client.waitFrame(since || Date.now(), a.waitMs ?? 2000)
        // 黑屏自愈：仍无帧且被控端支持强制唤醒 → 唤醒后再等一帧。
        // （新 agent 在观众接入黑屏时已自动唤醒；此处兜底连接时序/旧连接。）
        if (!client.lastFrame && client.info?.features?.wake) {
          try { await client.wake(); await client.waitFrame(Date.now(), a.waitMs ?? 3000) } catch { /* best effort */ }
        }
        return await screenResult(client, manager, { save: a.save, redeliver: a.redeliver, expectAfter: at })
      } catch (e) { return errToResult(e) }
    },
  })

  const mouseTool = defineTool({
    name: 'rsp_mouse', kind: 'write', since,
    description: '注入单个鼠标事件。action=move/down/up/click/scroll。x/y 默认按最近帧像素坐标（space=frame），自动换算逻辑点；space=logical 直传。click=原子按下+抬起（clicks=2 双击）；scroll 用 dx/dy（dy>0 向上滚）。拖拽请用 rsp_drag 或 down→move→up。screenshot=true 时动作后自动等一帧新画面一并返回（推荐：动作+观察一步完成）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['move', 'down', 'up', 'click', 'scroll'], description: '鼠标动作' },
        x: { type: 'number', description: '横坐标（move/down/up/click 必填）' },
        y: { type: 'number', description: '纵坐标（move/down/up/click 必填）' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: '按键，默认 left' },
        clicks: { type: 'integer', description: '点击计数 1…3，默认 1（双击=2）' },
        dx: { type: 'integer', description: 'scroll 横向增量（>0 向右）' },
        dy: { type: 'integer', description: 'scroll 纵向增量（>0 向上）' },
        space: { type: 'string', enum: ['frame', 'logical'], description: '坐标空间，默认 frame（最近帧像素）' },
        screenshot: { type: 'boolean', description: '注入后等一帧晚于本次动作的新画面一并返回（动作+观察一次完成），默认 false' },
        waitMs: { type: 'integer', description: 'screenshot 等新帧的上限毫秒，默认 1500' },
        redeliver: { type: 'boolean', description: 'screenshot 时即使与上次交付的帧相同也重新内联图片，默认 false' },
      },
      required: ['action'], additionalProperties: false,
    },
    handler: async (args, ctx) => {
      try {
        const client = await manager.requireClient(sessionFromExec(ctx))
        const a = args || {}
        const ev = buildMouse(a, client)
        const r = await client.sendEvent(ev)
        return await writeResult(client, manager, a, { ok: true, injected: ev, via: r.via, seq: r.seq ?? null })
      } catch (e) { return errToResult(e) }
    },
  })

  const keyTool = defineTool({
    name: 'rsp_key', kind: 'write', since,
    description: '注入物理键事件（DOM KeyboardEvent.code）。action=down/up，必须成对。快捷键用 modifiers（cmd/ctrl/alt/shift），如 Cmd+C：down KeyA modifiers=["cmd"] 再 up。IME/粘贴文本请用 rsp_text。screenshot=true 时动作后自动等一帧新画面一并返回（推荐：动作+观察一步完成）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['down', 'up'], description: '按下/抬起' },
        code: { type: 'string', description: '物理键位，如 KeyA/Enter/ArrowLeft/MetaLeft/F5' },
        modifiers: { type: 'array', items: { type: 'string', enum: ['cmd', 'ctrl', 'alt', 'shift'] }, description: '同时按住的修饰键' },
        screenshot: { type: 'boolean', description: '注入后等一帧晚于本次动作的新画面一并返回（动作+观察一次完成），默认 false' },
        waitMs: { type: 'integer', description: 'screenshot 等新帧的上限毫秒，默认 1500' },
        redeliver: { type: 'boolean', description: 'screenshot 时即使与上次交付的帧相同也重新内联图片，默认 false' },
      },
      required: ['action', 'code'], additionalProperties: false,
    },
    handler: async (args, ctx) => {
      try {
        const client = await manager.requireClient(sessionFromExec(ctx))
        const a = args || {}
        const ev = buildKey(a)
        const r = await client.sendEvent(ev)
        return await writeResult(client, manager, a, { ok: true, injected: ev, via: r.via, seq: r.seq ?? null })
      } catch (e) { return errToResult(e) }
    },
  })

  const textTool = defineTool({
    name: 'rsp_text', kind: 'write', since,
    description: '以 Unicode 注入通道输入文本（绕过键位布局与输入法），适合 IME 合成结果/粘贴/软键盘。超过 4096 UTF-16 码元自动分片。物理按键/快捷键请用 rsp_key。screenshot=true 时输入后自动等一帧新画面一并返回（推荐：输入+观察一步完成）。',
    inputSchema: { type: 'object', properties: { text: { type: 'string', description: '要输入的文本' }, screenshot: { type: 'boolean', description: '注入后等一帧晚于本次动作的新画面一并返回（动作+观察一次完成），默认 false' }, waitMs: { type: 'integer', description: 'screenshot 等新帧的上限毫秒，默认 1500' }, redeliver: { type: 'boolean', description: 'screenshot 时即使与上次交付的帧相同也重新内联图片，默认 false' } }, required: ['text'], additionalProperties: false },
    handler: async (args, ctx) => {
      try {
        const client = await manager.requireClient(sessionFromExec(ctx))
        const a = args || {}
        const text = String(a.text ?? '')
        const chunks = splitText(text)
        let via = null
        for (const c of chunks) { const r = await client.sendEvent({ cmd: 'text', text: c }); via = r.via }
        return await writeResult(client, manager, a, { ok: true, chars: text.length, chunks: chunks.length, via })
      } catch (e) { return errToResult(e) }
    },
  })

  const dragTool = defineTool({
    name: 'rsp_drag', kind: 'write', since,
    description: '拖拽：从 (fromX,fromY) 按住拖到 (toX,toY) 再抬起，中间插值 move（拖拽语义）。一次批量发送；默认 moveIntervalMs=16 提供约 60Hz 平滑轨迹。坐标默认最近帧像素（space=frame）。steps 默认 12，最大 60。screenshot=true 时动作后自动等一帧新画面一并返回（推荐：拖拽+观察一步完成）。',
    inputSchema: {
      type: 'object',
      properties: {
        fromX: { type: 'number' }, fromY: { type: 'number' }, toX: { type: 'number' }, toY: { type: 'number' },
        steps: { type: 'integer', description: '中间 move 步数 2…60，默认 12' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: '默认 left' },
        moveIntervalMs: { type: 'integer', description: '每个中间 move 后的被控端等待，0–100ms；默认 16ms，最长累计等待 2s' },
        space: { type: 'string', enum: ['frame', 'logical'], description: '默认 frame' },
        screenshot: { type: 'boolean', description: '注入后等一帧晚于本次动作的新画面一并返回（动作+观察一次完成），默认 false' },
        waitMs: { type: 'integer', description: 'screenshot 等新帧的上限毫秒，默认 1500' },
        redeliver: { type: 'boolean', description: 'screenshot 时即使与上次交付的帧相同也重新内联图片，默认 false' },
      },
      required: ['fromX', 'fromY', 'toX', 'toY'], additionalProperties: false,
    },
    handler: async (args, ctx) => {
      try {
        const client = await manager.requireClient(sessionFromExec(ctx))
        const a = args || {}
        const space = a.space === 'logical' ? 'logical' : 'frame'
        const from = toLogical(client, a.fromX, a.fromY, space)
        const to = toLogical(client, a.toX, a.toY, space)
        const steps = clamp(Math.trunc(a.steps ?? 12), 2, 60)
        const button = a.button || 'left'
        const moveIntervalMs = a.moveIntervalMs ?? 16
        if (!Number.isInteger(moveIntervalMs) || moveIntervalMs < 0 || moveIntervalMs > 100) return fail('bad_event', 'moveIntervalMs 必须是 0–100 的整数')
        if (steps * moveIntervalMs > 2000) return fail('bad_event', 'drag pacing duration exceeds 2000ms')
        const events = [
          { cmd: 'mouse', action: 'down', x: from.x, y: from.y, button },
          ...Array.from({ length: steps }, (_, i) => {
            const t = (i + 1) / steps
            return { cmd: 'mouse', action: 'move', x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, button }
          }),
          { cmd: 'mouse', action: 'up', x: to.x, y: to.y, button },
        ]
        const r = await client.sendBatch(events, { moveIntervalMs })
        return await writeResult(client, manager, a, { ok: true, from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y }, steps, button, moveIntervalMs, batched: r.batched })
      } catch (e) { return errToResult(e) }
    },
  })

  const batchTool = defineTool({
    name: 'rsp_batch', kind: 'write', since,
    description: '按序提交多个输入事件，通常一次控制确认。连续鼠标轨迹可设 moveIntervalMs（0–100ms）让被控端按节奏注入；最多 64 个事件、总节奏等待不超过 2s。gapMs>0 仍可选逐事件 ACK 间隔；screenshot=true 时动作后自动等一帧新画面一并返回（动作+观察一步完成）。',
    inputSchema: {
      type: 'object',
      properties: {
        events: { type: 'array', description: '事件数组（mouse/key/text）', items: { type: 'object' } },
        moveIntervalMs: { type: 'integer', description: 'batch 内每个鼠标 move 后的等待，0–100ms；最多累计 2s。用于连续轨迹，默认 0' },
        gapMs: { type: 'integer', description: '兼容模式：逐事件发送时的间隔毫秒，默认 0' },
        screenshot: { type: 'boolean', description: '注入后等一帧晚于本次动作的新画面一并返回（动作+观察一次完成），默认 false' },
        waitMs: { type: 'integer', description: 'screenshot 等新帧的上限毫秒，默认 1500' },
        redeliver: { type: 'boolean', description: 'screenshot 时即使与上次交付的帧相同也重新内联图片，默认 false' },
        space: { type: 'string', enum: ['frame', 'logical'], description: 'mouse 坐标空间默认值，默认 frame' },
      },
      required: ['events'], additionalProperties: false,
    },
    handler: async (args, ctx) => {
      try {
        const client = await manager.requireClient(sessionFromExec(ctx))
        const a = args || {}
        const events = Array.isArray(a.events) ? a.events : []
        if (!events.length) return fail('bad_event', 'events 不能为空')
        const gap = Math.max(0, Math.trunc(a.gapMs ?? 0))
        const moveIntervalMs = a.moveIntervalMs ?? 0
        if (!Number.isInteger(moveIntervalMs) || moveIntervalMs < 0 || moveIntervalMs > 100) return fail('bad_event', 'moveIntervalMs 必须是 0–100 的整数')
        const defaultSpace = a.space === 'logical' ? 'logical' : 'frame'
        const injected = []
        const normalized = []
        if (events.length > 64) return fail('bad_event', 'batch 最多 64 个事件')
        for (const raw of events) {
          const withSpace = (raw && raw.cmd !== 'key' && raw.cmd !== 'text' && raw.space === undefined) ? { ...raw, space: defaultSpace } : raw
          const ev = normalizeBatchEvent(withSpace, client)
          if (ev.cmd === 'text') {
            for (const c of splitText(ev.text)) normalized.push({ cmd: 'text', text: c })
          } else normalized.push(ev)
          injected.push(ev.cmd + (ev.action ? ':' + ev.action : ''))
        }
        if (gap > 0 && moveIntervalMs > 0) return fail('bad_event', 'gapMs 与 moveIntervalMs 不能同时使用')
        if (gap > 0) {
          for (const ev of normalized) {
            await client.sendEvent(ev)
            await new Promise((r) => setTimeout(r, gap))
          }
          injected.splice(0, injected.length, ...normalized.map((ev) => ev.cmd + (ev.action ? ':' + ev.action : '')))
        } else {
          if (normalized.filter((ev) => ev.cmd === 'mouse' && ev.action === 'move').length * moveIntervalMs > 2000) return fail('bad_event', 'batch pacing duration exceeds 2000ms')
          await client.sendBatch(normalized, { moveIntervalMs })
        }
        return await writeResult(client, manager, a, { ok: true, count: injected.length, injected })
      } catch (e) { return errToResult(e) }
    },
  })

  const qualityTool = defineTool({
    name: 'rsp_quality', kind: 'control', since,
    description: '调节被控端给 AI 观察用的 JPEG 抓帧（帧率/质量/宽度，原子换档、画面不中断）。只为「AI 看得清 + 少花 CPU」服务：jpegFps 高→动作后新帧来得快，jpegQuality 小→字节大、看得清，maxWidth 大→分辨率高。h264 实时画面只给人眼看，与 AI 观察无关，这里不提供。需被控端支持 features.quality（新版 agent）。',
    inputSchema: {
      type: 'object',
      properties: {
        jpegFps: { type: 'number', description: 'JPEG 帧率 1–120（动作后等新帧的延迟上限 ≈ 1000/fps ms）' },
        jpegQuality: { type: 'number', description: 'JPEG 质量 1–31（越小越清晰、字节越大）' },
        maxWidth: { type: 'number', description: 'JPEG 最大宽 320–7680（越小越快、细节越少）' },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      try {
        const client = await manager.requireClient(sessionFromExec(ctx))
        const a = args || {}
        const params = {}
        for (const k of QUALITY_KNOBS) if (typeof a[k] === 'number') params[k] = a[k]
        let quality
        if (Object.keys(params).length) { const r = await client.setQuality(params); quality = r.quality ?? null }
        else { const fresh = await client.fetchInfo(); quality = fresh.quality ?? null }
        const st = client.status()
        return ok(JSON.stringify({ ok: true, quality, controlRttMs: st.controlRttMs }))
      } catch (e) { return errToResult(e) }
    },
  })

  const wakeTool = defineTool({
    name: 'rsp_wake', kind: 'control', since,
    description: '强制唤醒被控端显示器：点亮已息屏/睡眠的屏幕（macOS caffeinate -u / Windows 一次性 SetThreadExecutionState），随后保持防熄屏。与「防熄屏」不同——它能唤不醒已经黑屏的设备。需被控端 features.wake（新版 agent），旧 agent 报 unsupported。holdMs=点亮后保持唤醒毫秒数（0–30000，默认 2000）。抓帧前若画面黑屏可先调它；新 agent 在观众接入黑屏时也会自动唤醒。screenshot=true 唤醒后抓帧验证。返回唤醒结果快照。',
    inputSchema: {
      type: 'object',
      properties: {
        holdMs: { type: 'integer', description: '点亮后保持唤醒的毫秒数 0–30000，默认 2000' },
        screenshot: { type: 'boolean', description: '唤醒后抓一帧新画面验证，默认 false' },
        waitMs: { type: 'integer', description: 'screenshot 时等待新帧的上限毫秒，默认 3000' },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      try {
        const client = await manager.requireClient(sessionFromExec(ctx))
        const a = args || {}
        const r = await client.wake({ holdMs: a.holdMs })
        if (a.screenshot) {
          await client.waitFrame(Date.now(), a.waitMs ?? 3000)
          const sr = await screenResult(client, manager, { save: true })
          return okBlocks([{ type: 'text', text: JSON.stringify({ ok: r.ok, wake: r.wake, via: r.via }) }, ...sr.content])
        }
        return ok(JSON.stringify({ ok: r.ok, wake: r.wake, via: r.via }))
      } catch (e) { return errToResult(e) }
    },
  })

  return [
    defineCapability({
      id: 'rsp.session', title: 'RSP 会话', description: '连接/断开被控端、查看契约与状态。',
      tags: ['rsp', 'remote-screen', 'session'], requires: [], provides: {},
      features: ['connect', 'disconnect', 'status', 'capabilities'],
      tools: [capabilitiesTool, connectTool, disconnectTool, statusTool],
    }),
    defineCapability({
      id: 'rsp.screen', title: 'RSP 画面', description: '读取被控端实时屏幕帧（只读）。',
      tags: ['rsp', 'remote-screen', 'screen'], requires: [], provides: {},
      features: ['screen'], tools: [screenTool],
    }),
    defineCapability({
      id: 'rsp.control', title: 'RSP 操控', description: '向被控端注入鼠标/键盘/文本/拖拽/批量输入（只写），运行时调节画质，并强制唤醒已息屏的显示器。',
      tags: ['rsp', 'remote-screen', 'control'], requires: [], provides: {},
      features: ['mouse', 'key', 'text', 'drag', 'batch', 'quality', 'wake'],
      tools: [mouseTool, keyTool, textTool, dragTool, batchTool, qualityTool, wakeTool],
    }),
  ]
}

/**
 * 能力路由卡（docs/能力路由规范.md）：随 registry.ROUTING 交给 tool-host，
 * 未锁定会话的系统提示里渲染成「能力路由表」的一行——模型据此把用户说的
 * 「打开我的电脑 / 某个盘 / 某个程序」直接对上 rsp 领域，而不是退回 shell 去猜。
 * 改这张卡等于改路由入口：whenToUse 写人话，triggers 写用户真实说法。
 */
export const ROUTING = {
  title: 'RSP 屏幕操控',
  whenToUse: '屏幕上的动作——打开「我的电脑」/某个盘/本机已装的程序/某个窗口、点图标或按钮、看某台机器的当前屏幕、远程桌面与远程协助',
  triggers: ['打开我的电脑', '打开C盘', '打开某个程序', '双击图标', '点这个按钮', '看屏幕', '远程桌面', '远程协助'],
  entryTools: ['rsp_status', 'rsp_screen'],
  notFor: [
    /* 2026-11-27 事故：用户说「帮我打开我的 bilibili」，模型按「打开某个程序」判成
     * GUI 动作走了 RSP 抓屏。网站/在线服务属于 browser 领域，必须在这里写死排除，
     * 否则 whenToUse 里的「打开某个程序」会继续吞掉「打开某网站」。 */
    '打开网站/网页/在线服务（那是 browser 领域：browser_navigate → browser_snapshot）',
    /* 同理：rsp_status 显示 connected:true 只说明常驻连接连上了本机，自控是
     * 「进入 RSP 之后默认连哪台」，不是「什么时候该进 RSP」。 */
    '把「RSP 已连接/默认自控」当成选它的理由（自控只是进入 RSP 后默认连本机）',
    '读写文件内容',
    '构建/测试/脚本批处理',
    '查进程与端口',
  ],
  skill: 'remote-screen',
  order: 10,
}