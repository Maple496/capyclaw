/** 图片检索能力：搜索 + 真实尺寸预检，返回确认可用的候选直链；下载/入库/插图由 ppt_image 负责。 */
import { IMAGE_UA, probeImage } from '../domains/remote-image.mjs'
import { defineCapability, defineTool } from '../kernel/define.mjs'

const BING = 'https://cn.bing.com/images/async'
const UA = IMAGE_UA
const MIN_WIDTH = 480
/* 显式要大图时让 Bing 先过滤一遍；它给的宽高只当提示，真实尺寸仍以预检读出的为准。 */
const LARGE_WIDTH = 1000
const CACHE_TTL_MS = 10 * 60 * 1000
/* 全局预算：一个 read 工具不该拖到十几秒。
 * 2026-11-02 实测 Bing 图片搜索常态 0.2~0.5s，偶发 7s+ 抖动，
 * 所以搜索单独给 8s（沿用原值，不因预检而收紧），预检在剩余预算里跑，
 * 整轮 12s 封顶。预算耗尽就返回已拿到的结果，不再补测。 */
const TOTAL_BUDGET_MS = 12000
const SEARCH_TIMEOUT_MS = 8000
const PROBE_CONCURRENCY = 9
const PROBE_TIMEOUT_MS = 3000
const PROBE_MAX_RATIO = 2
const cache = new Map()

const decode = (value) => String(value || '')
  .replace(/&quot;/g, '"')
  .replace(/&amp;/g, '&')
  .replace(/&#39;/g, "'")
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')

/** 从 Bing 图片搜索 HTML 中提取 murl/purl/t。宽高只当提示（Bing 经常不给）。 */
export function parseBingImages(html, limit = 12) {
  const out = []
  const seen = new Set()
  for (const match of String(html || '').matchAll(/m="(\{&quot;[\s\S]*?)"/g)) {
    let meta
    try { meta = JSON.parse(decode(match[1])) } catch { continue }
    const url = String(meta.murl || '')
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue
    seen.add(url)
    out.push({
      title: String(meta.t || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      page: String(meta.purl || ''),
      url,
    })
    if (out.length >= limit) break
  }
  return out
}

async function searchBing(query, count, deadline, floor) {
  const sizeFilter = floor >= LARGE_WIDTH ? '+filterui:photo-photo+filterui:imagesize-large' : '+filterui:photo-photo'
  const url = `${BING}?q=${encodeURIComponent(query)}&first=1&count=${Math.max(count * 3, 24)}&mkt=zh-CN&qft=${sizeFilter}`
  const budget = Math.min(SEARCH_TIMEOUT_MS, Math.max(1000, deadline - Date.now()))
  const res = await fetch(url, {
    signal: AbortSignal.timeout(budget),
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
  })
  if (!res.ok) throw new Error(`图片搜索 HTTP ${res.status}`)
  return parseBingImages(await res.text(), count)
}

/**
 * 并发预检，凑够 want 条就停。
 *
 * 判定分三档，别再拿"能下载"冒充"能用"：
 *   verified   探测成功，且从头字节解出的真实宽度 ≥ floor，且不是图库水印预览站；
 *   unverified 探测超时/抖动/尺寸未知——下载阶段预算更长，留作兜底但明确标出来；
 *   rejected   确定的坏链（403/404/不是图片/超大/真实尺寸不够/图库预览）。
 *
 * strict（显式传了 min_width）时尺寸未知的直接不返回：既然用户点名了尺寸，
 * 返回一张量不出的图只会让下游反复试。
 */
export async function filterCandidates(items, want, floor, deadline, options = {}) {
  const probe = options.probe || probeImage
  const strict = options.strict === true
  const verified = []
  const unverified = []
  const rejected = []
  const stock = []
  const pool = items.slice(0, Math.min(items.length, Math.max(want, 1) * PROBE_MAX_RATIO))
  const enough = () => (strict ? verified.length >= want : verified.length + unverified.length >= want)
  let cursor = 0
  const worker = async () => {
    while (cursor < pool.length && !enough() && Date.now() < deadline) {
      const item = pool[cursor++]
      let p
      try {
        p = await probe(item.url, { timeoutMs: PROBE_TIMEOUT_MS, deadline })
      } catch (error) {
        p = { ok: false, code: 'NETWORK', reason: error?.message || String(error), permanent: false }
      }
      if (!p.ok) {
        if (p.code === 'STOCK_PREVIEW') stock.push({ ...item, code: p.code })
        else if (p.permanent) rejected.push({ ...item, code: p.code })
        else if (!strict) unverified.push({ ...item, width: null, height: null, bytes: 0 })
        continue
      }
      const width = Number(p.width) || 0
      const height = Number(p.height) || 0
      const bytes = Number(p.bytes || p.size) || 0
      if (!width || !height) {
        if (strict) rejected.push({ ...item, code: 'UNKNOWN_SIZE' })
        else unverified.push({ ...item, width: null, height: null, bytes })
        continue
      }
      if (width < floor) {
        rejected.push({ ...item, width, height, code: 'TOO_SMALL' })
        continue
      }
      verified.push({ ...item, width, height, bytes })
    }
  }
  const lanes = Math.min(PROBE_CONCURRENCY, pool.length)
  await Promise.all(Array.from({ length: lanes }, worker))
  return {
    candidates: [...verified, ...unverified].slice(0, want),
    verified: verified.slice(0, want),
    unverified: unverified.slice(0, want),
    verifiedCount: Math.min(verified.length, want),
    rejected,
    stock,
  }
}

/** 「HTTP_403 ×2 / TOO_SMALL ×5」这种计数串，比一串 URL 有用。 */
function summarizeRejects(list) {
  const counts = new Map()
  for (const item of list) counts.set(item.code, (counts.get(item.code) || 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1])
    .map(([code, n]) => `${code} ×${n}`)
    .join(' / ')
}

export const imagesearchCapability = defineCapability({
  id: 'imagesearch',
  title: '图片检索',
  tags: ['read'],
  features: ['media.search'],
  tools: [
    defineTool({
      name: 'ppt_images',
      description: '图片搜索：返回已探测的候选直链（verified=能下载+真实宽度达标+不是带水印的图库预览/视频截帧，整轮 12s 内）。选中后直接用 ppt_image { src: url, slide } 插入，不要换 URL 试探。候选比搜索命中少是正常的：水印图库、缩略图、视频截帧、尺寸不够的都被剔掉了。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', maxLength: 120, description: '中文或英文图片搜索词' },
          count: { type: 'integer', minimum: 1, maximum: 12, description: '需要的候选数量，缺省 6' },
          min_width: { type: 'integer', description: '最小宽度像素，缺省 480；显式传了就只返回量得出且达标的图' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      kind: 'read',
      since: '2.3.0',
      handler: async ({ query, count, min_width }) => {
        const want = Math.min(12, Math.max(1, Number(count) || 6))
        const strict = min_width != null && Number(min_width) > 0
        const floor = strict ? Number(min_width) : MIN_WIDTH
        const cacheKey = `${query}|${want}|${floor}|${strict ? 'strict' : 'loose'}`
        const hit = cache.get(cacheKey)
        if (hit && Date.now() - hit.at < CACHE_TTL_MS) return { text: hit.text }

        const deadline = Date.now() + TOTAL_BUDGET_MS
        /* 不再按 Bing 的 width 预筛：它经常不给宽高，缺失值当 0 时旧代码用 `!item.width`
         * 放行，min_width 形同虚设，6 条候选全是缩略图。尺寸一律以预检读出的为准。 */
        const found = await searchBing(query, want * 3, deadline, floor)
        if (!found.length) throw new Error(`没有找到图片（${query}）：换更具体的词，或改用本地图片路径`)

        const { candidates, verifiedCount, rejected, stock } = await filterCandidates(
          found, want, floor, deadline, { strict },
        )
        if (!candidates.length) {
          const parts = [summarizeRejects(rejected)]
          if (stock.length) parts.push(`STOCK_PREVIEW ×${stock.length}`)
          const detail = parts.filter(Boolean).join(' / ') || '未探测完'
          throw new Error(`搜到 ${found.length} 条但都不可用（${detail}）：换搜索词（英文关键词通常更干净），或把图存到本地用 path 传入`)
        }
        const results = candidates.map((item) => ({
          title: item.title,
          page: item.page,
          url: item.url,
          width: item.width,
          height: item.height,
          bytes: item.bytes || 0,
          verified: item.width != null && item.width >= floor,
        }))
        const dropped = rejected.length + stock.length
        const note = verifiedCount === results.length
          ? `候选均已探测：可下载、真实宽度≥${floor}px、不是图库水印预览图。直接用 ppt_image { src: url, slide } 插入，不要换 URL 试探。`
          : `前 ${verifiedCount} 条已探测（可下载且宽度≥${floor}px）；verified:false 的尺寸没量出来（服务器没回可解析的文件头），可能偏小，优先用前 ${verifiedCount} 条。`
          + (dropped ? `已剔除 ${dropped} 条（水印图库/缩略图/视频截帧/死链/尺寸不够）。` : '')
        const text = JSON.stringify({
          query,
          count: results.length,
          verified: verifiedCount,
          images: results,
          note,
        }, null, 2)
        cache.set(cacheKey, { at: Date.now(), text })
        return { text }
      },
    }),
  ],
})
