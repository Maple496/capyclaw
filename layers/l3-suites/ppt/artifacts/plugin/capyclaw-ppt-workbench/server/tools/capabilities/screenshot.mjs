/** 实时画面能力：编辑器在线时取真实像素；不在线时用本机 LibreOffice 离线渲染。 */
import { readFile } from 'node:fs/promises'
import { resolveSlide } from '../../../core/inspect.js'
import { renderDeckToPngs } from '../domains/offline-render.mjs'
import { sleep } from '../domains/tooling.mjs'
import { defineCapability, defineTool } from '../kernel/define.mjs'

let screenshotChain = Promise.resolve()

/* 每次尝试等编辑器回图的时长：两次合计 ~18s + settle 3s ≈ 21s 封顶。
   曾经 45s×2 ≈ 94s——客户端（60s 超时）早已断连，响应写回已销毁 socket
   曾引发进程崩溃（HTTP 层已加断连防护，这里同时改为快速失败）。 */
export const SHOT_WAIT_DEADLINES_MS = [12000, 6000]

/* 单页渲染宽度：拼图为了塞下全部页会把每页缩到 400px 以下，
   一页里的 44px 数字就只剩 10px——这就是「让它看看第三页」什么也看不出来的原因。
   单页请求直接给 1200px（约等于 1000px 画布 ×1.2），文字可读。 */
export const SINGLE_PAGE_WIDTH = 1200

const OFFLINE_NOTE = '离线渲染（deck → PPTX → LibreOffice → PNG）：能看溢出/重叠/压字/留白与配色关系；'
  + '字体替换、字距、图片裁切与编辑器可能有细微差异，不要拿它判断字体渲染细节。'

async function captureFromEditor(ctx, { indices = null, width = 0, pageNo = 0 } = {}) {
  /* 截图必须在页面内渲染——这是唯一真正依赖面板在线的操作 */
  await ctx.editor.require()
  /* 空 deck 直接拒绝：曾经空 deck 让编辑器渲染空图被 sanitize 拒收，
     页面又已标记 lastShotReq 不再重试 → 服务端 shot_req 永久悬挂。 */
  const deckStatus = await ctx.status.get()
  const total = Number(deckStatus.slides || 0)
  if (deckStatus.has_deck === false || total === 0) {
    throw new Error('当前演示文稿为空（0 页），没有可截取的画面。请先用 ppt_write 写一份稿件。')
  }
  /* 先等编辑器应用完所有已排队指令，避免截到旧状态 */
  const settleDeadline = Date.now() + 3000
  while (Date.now() < settleDeadline) {
    const st = await ctx.status.get()
    if (Number(st.applied_seq || 0) >= Number(st.seq || 0)) break
    await sleep(120)
  }
  const single = Array.isArray(indices) && indices.length === 1
  const renderWidth = Number(width) || (single ? SINGLE_PAGE_WIDTH : 0)
  const opts = {
    ...(single ? { indices } : {}),
    ...(renderWidth ? { width: renderWidth } : {}),
  }
  let lastError = ''
  for (const waitMs of SHOT_WAIT_DEADLINES_MS) {
    const reqDoc = await ctx.editor.requestShot(opts)
    const req = reqDoc.shot_req
    const deadline = Date.now() + waitMs
    let pending = true
    while (Date.now() < deadline) {
      const st = await ctx.status.get()
      if (st.shot && st.shot.req === req) {
        const shot = await ctx.editor.getShot()
        if (shot.data) {
          const base64 = shot.data.slice(shot.data.indexOf(',') + 1)
          const hint = single
            ? `第 ${pageNo || indices[0] + 1} 页的实时画面（编辑器渲染，单页 ${renderWidth}px 宽）：`
            : `编辑器的实时画面（${total} 页缩略拼图，每页很小）——只看整体节奏与配色；要看某一页的字/数字，请带 slide 参数重取。`
          return {
            content: [
              { type: 'text', text: hint },
              { type: 'image', data: base64, mimeType: 'image/jpeg' },
            ],
          }
        }
        lastError = '编辑器渲染失败'
        pending = false
        break
      }
      await sleep(150)
    }
    if (pending) lastError = '等待编辑器渲染超时'
    await sleep(600)
  }
  throw new Error(`截图失败（${lastError}）：编辑器面板未打开、在后台被浏览器节流，或页面已关闭。可以改用 engine:"offline" 离线渲染。`)
}

/** 离线渲染：编辑器不在线也能出图（LibreOffice）。 */
async function captureOffline(ctx, { pageNo = 1, width = 1600 } = {}) {
  const doc = await ctx.deck.read()
  const deck = doc && doc.deck
  const total = deck && Array.isArray(deck.slides) ? deck.slides.length : 0
  if (!total) throw new Error('当前演示文稿为空（0 页），没有可渲染的画面。')
  const index = Math.min(Math.max(1, pageNo), total) - 1
  const rendered = await renderDeckToPngs(deck, {
    indices: [index],
    width,
    baseUrl: ctx.status.baseUrl,
    /* 进程端口：离线渲染要起 LibreOffice（宿主 os.exec）。 */
    spawn: ctx.process?.spawn,
  })
  const file = rendered.files[0]
  const bytes = await readFile(file.file)
  const warn = rendered.warnings.length ? `；${rendered.warnings.join('；')}` : ''
  return {
    content: [
      {
        type: 'text',
        text: `第 ${index + 1}/${total} 页（${width}px 宽）。${OFFLINE_NOTE}${warn}\n`
          + `文件：${file.file}`,
      },
      { type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' },
    ],
  }
}

/** 串行化：多个工具调用不能互相 reset shot_req。 */
async function withChain(fn) {
  const previous = screenshotChain
  let release
  screenshotChain = new Promise((resolve) => { release = resolve })
  await previous
  try {
    return await fn()
  } finally {
    release()
  }
}

/** 编辑器是否在线：只看 owner 租约，不发截图请求（不做无谓的 4s 等待）。 */
async function editorLive(ctx) {
  try {
    const st = await ctx.status.get()
    /* owner.live 由共享 session/lease 的 ownerStatus 按权威 OWNER_TTL 算好，不本地数 age。 */
    return !!(st && st.owner && st.owner.live)
  } catch { return false }
}

export const screenshotCapability = defineCapability({
  id: 'screenshot',
  title: '实时画面',
  tags: ['read', 'visual'],
  requires: ['editor', 'status', 'deck'],
  features: ['deck.screenshot'],
  tools: [
    defineTool({
      name: 'ppt_screenshot',
      description: '看画面：带 slide 时渲染该页大图（编辑器在线走真实像素，不在线自动改用 LibreOffice 离线渲染）；'
        + '不带 slide 得到整份缩略拼图。离线渲染是排版近似（字体/字距可能不同），够看溢出、重叠、留白与配色。'
        + '单纯判断「布局哪里不对」请先用 ppt_inspect（确定性数字、几十毫秒）。',
      inputSchema: {
        type: 'object',
        properties: {
          slide: {
            anyOf: [{ type: 'integer' }, { type: 'string' }],
            description: '只看某一页：页号 1 起（第 3 页写 3），也可写 #p3 / slide id / 标题片段；省略则整份拼图（离线时只渲染第 1 页）',
          },
          width: {
            type: 'integer',
            minimum: 400,
            maximum: 2400,
            description: '渲染宽度（像素）：编辑器默认 1200，离线默认 1600；越大越清晰、返回的图越大',
          },
          engine: {
            type: 'string',
            enum: ['auto', 'editor', 'offline'],
            description: 'auto（默认）编辑器在线用编辑器、否则离线；editor 强制实时画面；offline 强制离线渲染',
          },
        },
        additionalProperties: false,
      },
      kind: 'read',
      since: '1.0.0',
      handler: async ({ slide, width, engine }, ctx) => withChain(async () => {
        const mode = engine === 'editor' || engine === 'offline' ? engine : 'auto'
        const hasSlide = slide != null && slide !== ''
        let pageNo = 1
        if (hasSlide) {
          const doc = await ctx.deck.read()
          const deck = doc.deck
          const count = deck && Array.isArray(deck.slides) ? deck.slides.length : 0
          const index = resolveSlide(deck, slide)
          if (index === -1) throw new Error(`页号越界：${slide}（共 ${count} 页，页号 1 起）`)
          if (index === -2) throw new Error(`找不到这一页：${slide}（可用页号 / #p3 / slide id / 标题片段）`)
          pageNo = index + 1
        }
        const useOffline = mode === 'offline' || (mode === 'auto' && !(await editorLive(ctx)))
        if (useOffline) {
          return captureOffline(ctx, {
            pageNo,
            width: Number(width) || 1600,
          })
        }
        return captureFromEditor(ctx, {
          ...(hasSlide ? { indices: [pageNo - 1], pageNo } : {}),
          width: Number(width) || 0,
        })
      }),
    }),
  ],
})
