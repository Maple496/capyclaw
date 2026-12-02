/**
 * 直接调用 ppt_screenshot 的 handler（不经过 MCP / 编辑器）：
 * 验证 engine=offline 与 auto（编辑器不在线）两条路径真的出图。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = 'layers/l3-suites/ppt/src'
const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href)

const { CAPABILITIES } = await load('mcp/tools/capabilities/index.mjs')
const tool = CAPABILITIES.flatMap((c) => c.tools).find((t) => t.name === 'ppt_screenshot')

const HOME = join(process.env.USERPROFILE || '.', '.dsh-ppt-bridge')
const state = JSON.parse(readFileSync(join(HOME, 'state.json'), 'utf8'))
const deck = state.deck

/* 假 ctx：deck 只读、status.baseUrl 指向不存在的桥（图片取不到就降级，不阻断渲染）、
   editor 永远报「未连接」——正是用户当前的状态。 */
const ctx = {
  deck: { read: async () => ({ deck }) },
  status: { get: async () => ({ owner: null, slides: deck.slides.length, applied_seq: 0, seq: 0 }), baseUrl: 'http://127.0.0.1:9/api/desktop/works/ppt-bridge' },
  editor: { require: async () => { throw new Error('editor offline') } },
}

for (const [label, args] of [
  ['offline slide=2', { slide: 2, engine: 'offline' }],
  ['auto slide=2（编辑器不在线 → 离线）', { slide: 2 }],
  ['offline 无 slide（默认第 1 页）', { engine: 'offline' }],
]) {
  const t0 = Date.now()
  try {
    const r = await tool.handler(args, ctx)
    const parts = r.content || []
    const img = parts.find((p) => p.type === 'image')
    console.log(`\n=== ${label} -> ${Date.now() - t0}ms`)
    console.log((parts.find((p) => p.type === 'text') || {}).text)
    console.log(img ? `image: ${img.mimeType}, base64 ${Math.round(img.data.length / 1024)}KB` : 'image: 无')
  } catch (error) {
    console.log(`\n=== ${label} -> 失败：${error.message}`)
  }
}
