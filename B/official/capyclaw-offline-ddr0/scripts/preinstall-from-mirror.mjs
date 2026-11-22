#!/usr/bin/env node
/**
 * 预装种子：把 ddr0 离线镜像里「已在分组公开」的作品灌进 work-store SQLite，作为预装作品。
 *
 * 用法（bundled node，cwd 任意，靠 bare import 解析 @capyclaw/work-store）：
 *   node B/official/capyclaw-offline-ddr0/scripts/preinstall-from-mirror.mjs [--force] [--mirror <dir>] [--home <dshHome>]
 *
 * 幂等：自然键 ddr0:<category>:ddr0-<id> 已存在则跳过（--force 才覆盖 meta/标题/代码）。
 * 数据取舍：镜像里有代码包（/js）的把代码存进 doc.code（自包含）；装饰器代码不搬（共享 mirror，
 * 画廊桥按 meta.ddr0.decorator 现取）；镜像没有 view_source/.works 数据的不造假（view_source 留空）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorkStore } from '@capyclaw/work-store/src'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const force = argv.includes('--force')
const mirrorArg = argv.indexOf('--mirror')
const homeArg = argv.indexOf('--home')
const MIRROR = mirrorArg >= 0 ? argv[mirrorArg + 1] : path.resolve(HERE, '../mirror')
const env = homeArg >= 0 ? { ...process.env, DSH_HOME: argv[homeArg + 1] } : process.env

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

const manifest = readJson(path.join(MIRROR, 'manifest.json'))
if (!Array.isArray(manifest)) {
  console.error(`[preinstall] 读不到 mirror 清单：${MIRROR}/manifest.json`)
  process.exit(1)
}
const gets = manifest.filter((e) => e && e.method === 'GET')
const fileOf = (entry) => path.join(MIRROR, 'files', entry.file)

/** 各频道公开列表 union（首见频道为准）。 */
const publicItems = new Map()
for (const e of gets) {
  const m = /^\/api\/community\/category\/([a-z_]+)/.exec(e.path || '')
  if (!m) continue
  const body = readJson(fileOf(e))
  for (const it of (body && body.items) || []) {
    if (it && it.id != null && !publicItems.has(it.id)) publicItems.set(it.id, { cat: m[1], it })
  }
}

/** 某作品的代码包（/js）文本，镜像没有则 null。 */
function mirrorCode(id) {
  const re = new RegExp(`^/api/works/works/${id}/version/\\d+/js$`)
  const entry = gets.find((e) => re.test(String(e.path || '')) && e.file)
  if (!entry) return null
  try { return fs.readFileSync(fileOf(entry), 'utf8') } catch { return null }
}

const ws = createWorkStore({ env })
let seeded = 0, skipped = 0, withCode = 0
const perCat = {}
for (const [id, { cat, it }] of [...publicItems.entries()].sort((a, b) => a[0] - b[0])) {
  const sessionId = `ddr0-${id}`
  const natural = ws.naturalId({ suite: 'ddr0', kind: cat, sessionId })
  const existing = ws.getWork(natural)
  if (existing && !force) { skipped++; continue }
  const code = mirrorCode(id)
  const tags = String(it.tags || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean)
  const ddr0 = {
    id,
    ref: it.ref || `WORKS-${id}`,
    decorator: (it.view && it.view.decorator) || '',
    category: cat,
    emoji: it.emoji || '',
    author: it.author || 'ddr0',
    description: it.description || '',
    tags,
  }
  const backend = ws.backendFor({
    suite: 'ddr0', kind: cat, sessionId,
    title: it.name || `WORKS-${id}`,
    brief: it.brief || '',
    tags,
    status: 3,
    meta: { ddr0 },
  })
  if (existing && force) {
    ws.updateWork(natural, { title: it.name || `WORKS-${id}`, brief: it.brief || '', tags, meta: { ddr0 } })
  }
  const doc = { seq: 1, title: it.name || `WORKS-${id}`, ...(code ? { code } : {}) }
  backend.writeState(doc)
  seeded++
  if (code) withCode++
  perCat[cat] = (perCat[cat] || 0) + 1
}
ws.flush?.()
ws.close()
console.log(`[preinstall] 公开作品 ${publicItems.size} 个：新装/覆盖 ${seeded}（带代码 ${withCode}），跳过 ${skipped}`)
console.log('[preinstall] 按频道：', JSON.stringify(perCat))
