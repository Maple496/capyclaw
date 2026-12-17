/** 通用耐久状态存储：原子 JSON 快照 + append-only journal + 命名 checkpoint。 */
import fs from 'node:fs'
import path from 'node:path'
import { tuning } from '../tuning.mjs'
import { writeJsonAtomic } from '../util/fs-lock.mjs'

export class JournalStore {
  constructor({ file, initialDoc = {} }) {
    this.file = file
    this.dir = path.dirname(file)
    this.journalFile = path.join(this.dir, 'journal.jsonl')
    this.checkpointDir = path.join(this.dir, 'checkpoints')
    this.doc = this._load(initialDoc)
  }

  _load(initialDoc) {
    let raw
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return { ...initialDoc }
      throw error
    }
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...initialDoc, ...parsed }
      }
      throw new Error('根节点不是对象')
    } catch {
      /* 坏文件不静默覆盖：挪开留证，避免下一次 save 用空态盖掉唯一证据。 */
      const quarantine = `${this.file}.corrupt-${Date.now()}`
      try { fs.renameSync(this.file, quarantine) } catch { /* 隔离失败继续空态 */ }
      console.error(`[journal-store] 状态文件损坏，已隔离到 ${quarantine}`)
    }
    return { ...initialDoc }
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true })
    writeJsonAtomic(this.file, this.doc)
    return this.doc
  }

  get() { return this.doc }

  journal(event) {
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      fs.appendFileSync(this.journalFile, JSON.stringify({ ...event, ts: Date.now() / 1000 }) + '\n')
      if (fs.statSync(this.journalFile).size > tuning().journalMaxBytes) {
        const rotated = this.journalFile + '.1'
        try { fs.rmSync(rotated, { force: true }) } catch { /* 忽略 */ }
        fs.renameSync(this.journalFile, rotated)
      }
    } catch { /* journal 失败不阻塞主状态 */ }
  }

  journalTail(limit = tuning().journalTailLimit) {
    try {
      const lines = fs.readFileSync(this.journalFile, 'utf8').trim().split(/\r?\n/).filter(Boolean)
      return lines.slice(-limit).map((line) => {
        try { return JSON.parse(line) } catch { return { type: 'invalid', raw: line.slice(0, 120) } }
      })
    } catch { return [] }
  }

  checkpoint(name, snapshot, meta = {}) {
    const safe = String(name || '')
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(safe)) throw new Error('checkpoint 名称必须是 1-64 位字母/数字/._-')
    fs.mkdirSync(this.checkpointDir, { recursive: true })
    const file = path.join(this.checkpointDir, safe + '.json')
    const payload = { name: safe, snapshot, meta: meta && typeof meta === 'object' ? meta : {}, createdAt: new Date().toISOString() }
    writeJsonAtomic(file, payload)
    this.journal({ type: 'checkpoint', name: safe })
    return { name: safe, createdAt: payload.createdAt, meta: payload.meta }
  }

  listCheckpoints() {
    try {
      return fs.readdirSync(this.checkpointDir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => {
          try {
            const payload = JSON.parse(fs.readFileSync(path.join(this.checkpointDir, name), 'utf8'))
            return { name: payload.name, createdAt: payload.createdAt, meta: payload.meta || {} }
          } catch { return null }
        })
        .filter(Boolean)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    } catch { return [] }
  }

  readCheckpoint(name) {
    const safe = String(name || '')
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(safe)) throw new Error('checkpoint 名称必须是 1-64 位字母/数字/._-')
    return JSON.parse(fs.readFileSync(path.join(this.checkpointDir, safe + '.json'), 'utf8'))
  }
}
