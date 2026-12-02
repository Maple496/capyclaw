#!/usr/bin/env node
/**
 * 一次性迁移：把 works.db 里的 PPT/Canvas 文档状态导出成「一会话一目录」的文件。
 *
 *   ~/.dsh/ppt-sessions/<sid>/deck.json
 *   ~/.dsh/canvas-sessions/<sid>/state.json
 *
 * 迁移后产物与旧库脱钩，work-store 可以停用/删除。
 * 脚本是幂等的：目标文件比库里记录新就跳过；可以反复跑（宿主重启前再跑一次即可补齐窗口期）。
 *
 * 用法：
 *   node tooling/build/migrate-works-to-sessions.mjs            # 预演，只统计
 *   node tooling/build/migrate-works-to-sessions.mjs --write    # 真正写盘
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const DSH_HOME = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
const DB = path.join(DSH_HOME, 'works', 'works.db')
const WRITE = process.argv.includes('--write')

const TARGETS = {
  ppt: { dir: 'ppt-sessions', file: 'deck.json' },
  canvas: { dir: 'canvas-sessions', file: 'state.json' },
}

function decodePayload(payload) {
  if (typeof payload !== 'string') return payload
  if (payload.startsWith('~wd1:') || payload.startsWith('\u0000wd1:')) {
    const body = payload.slice(5)
    return zlib.zstdDecompressSync(Buffer.from(body, 'base64')).toString('utf8')
  }
  return payload
}

function mtimeOf(file) {
  try { return fs.statSync(file).mtimeMs } catch { return 0 }
}

function toMs(value) {
  if (value == null) return 0
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value
  const n = Number(value)
  if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n
  const t = Date.parse(String(value))
  return Number.isFinite(t) ? t : 0
}

async function main() {
  if (!fs.existsSync(DB)) {
    console.log(`[migrate] 没有 works.db：${DB}（已经迁移过或从未使用）`)
    return
  }
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(DB, { readOnly: true })
  const rows = db.prepare(`
    select w.suite as suite, w.session_id as session_id, s.payload as payload, s.updated_at as updated_at
      from works w join work_state s on s.work_id = w.id
     where w.suite in ('ppt','canvas') and w.session_id is not null and w.session_id <> ''
  `).all()
  db.close()

  let written = 0
  let skipped = 0
  let failed = 0
  for (const row of rows) {
    const target = TARGETS[row.suite]
    if (!target) { skipped++; continue }
    const dir = path.join(DSH_HOME, target.dir, row.session_id)
    const file = path.join(dir, target.file)
    if (mtimeOf(file) >= toMs(row.updated_at)) { skipped++; continue }
    let text
    try {
      text = decodePayload(row.payload)
      JSON.parse(text)
    } catch (e) {
      failed++
      console.error(`[migrate] 解码失败 ${row.suite}/${row.session_id}: ${e.message}`)
      continue
    }
    if (WRITE) {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(file, text)
    }
    written++
  }
  console.log(JSON.stringify({ write: WRITE, db: DB, total: rows.length, written, skipped, failed }))
}

main().catch((e) => { console.error(e); process.exit(1) })