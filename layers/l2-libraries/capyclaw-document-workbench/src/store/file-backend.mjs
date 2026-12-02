/**
 * 文档持久化后端：原子 JSON 状态 + append-only journal（可轮转）+ 命名 checkpoint。
 *
 * 从 @capyclaw/state-service 移入 document-workbench：
 * 桥的持久化是「文档会话」的一部分，不该让每个 workbench 都依赖 state 插件包。
 * state-service 已于 2026-11-15 退役删包，这里是唯一实现源。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectCheckpoint } from './projection.mjs'

export class FileStateBackend {
  /* journalMaxBytes 默认 512KB 由 NSGA-II 进化搜索固化（evolution/，2026-11-01）：
   * 尾读 p95 4.3→1.9ms、磁盘占用 -33%、追加吞吐 +8%，恢复 0 失败。
   *
   * fsyncEvery 默认 16：状态写是「write tmp → rename」的原子替换，进程崩溃时
   * 页缓存中的数据已对其它进程可见（rename 原子），只有掉电才需要 fsync 保证落盘。
   * 实测每写一次 fsync 使 157KB 状态从 0.67ms 涨到 1.80ms（+1.13ms），而
   * document-workbench 每个编辑批次会写 2 次状态——节流到每 16 次写一次 fsync，
   * 把该链路成本从 ~3.6ms/批降到 ~1.5ms/批；checkpoint 仍强制 fsync（里程碑语义）。
   * 设为 1 恢复「每次写都 fsync」的旧行为；设为 0 则完全不做 fsync。 */
  constructor(file, { initialDoc = {}, journalMaxBytes = 512 * 1024, fsyncEvery = 16, project = null } = {}) {
    if (!file) throw new Error('FileStateBackend 需要 file')
    this.file = file
    this.dir = path.dirname(file)
    this.journalFile = path.join(this.dir, 'journal.jsonl')
    this.checkpointDir = path.join(this.dir, 'checkpoints')
    this.initialDoc = initialDoc
    this.journalMaxBytes = Math.max(64 * 1024, Number(journalMaxBytes) || 512 * 1024)
    this.fsyncEvery = Math.max(0, Number(fsyncEvery) || 0)
    /* checkpoint 列表的套件投影（形状声明）：内核默认只回通用信封，
     * PPT 的 slides/title 等业务字段由套件适配层显式传入（见 projection.mjs）。 */
    this.project = typeof project === 'function' ? project : null
    this._writeCount = 0
    /** 最近一次读状态失败的原因；ENOENT 不算错误。 */
    this.lastStateError = null
  }

  readState() {
    let raw
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return null
      this.lastStateError = { code: 'STATE_IO', message: error.message }
      return null
    }
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...structuredClone(this.initialDoc), ...parsed }
      }
      throw new Error('state 根节点不是 object')
    } catch (error) {
      /* 坏状态不能静默当成空库：先隔离原文件，避免下一次保存直接覆盖证据。 */
      this.lastStateError = { code: 'STATE_CORRUPT', message: error.message }
      const quarantine = `${this.file}.corrupt-${Date.now()}`
      try { fs.renameSync(this.file, quarantine) } catch { /* 隔离失败也要保持只读语义 */ }
      console.error(`[document-workbench] state 损坏，已隔离到 ${quarantine}: ${error.message}`)
      return null
    }
  }

  /** 强制把当前状态文件刷盘（checkpoint/退出等里程碑用；失败不抛）。 */
  flush() {
    try {
      const fd = fs.openSync(this.file, 'r+')
      try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    } catch { /* 文件不存在或文件系统不支持 fsync */ }
  }

  writeState(doc) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    fs.writeFileSync(tmp, JSON.stringify(doc))
    this._writeCount += 1
    /* fsyncEvery=0 → 从不周期刷盘；=1 → 每次刷盘（旧行为）；=N → 每 N 次写刷一次。 */
    const due = this.fsyncEvery > 0 && (this.fsyncEvery === 1 || this._writeCount % this.fsyncEvery === 0)
    if (due) {
      try {
        const fd = fs.openSync(tmp, 'r+')
        try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      } catch { /* fsync 在部分文件系统不可用 */ }
    }
    fs.renameSync(tmp, this.file)
  }

  appendJournal(event) {
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      fs.appendFileSync(this.journalFile, JSON.stringify({ ...event, ts: Date.now() / 1000 }) + '\n')
      if (fs.statSync(this.journalFile).size > this.journalMaxBytes) {
        const rotated = this.journalFile + '.1'
        try { fs.rmSync(rotated, { force: true }) } catch { /* 忽略 */ }
        try { fs.renameSync(this.journalFile, rotated) } catch (error) {
          console.error('[document-workbench] journal 轮转失败（继续追加）:', error.message)
        }
      }
    } catch { /* journal 失败不阻塞主状态 */ }
  }

  journalTail(limit = 8) {
    const read = (file) => {
      try {
        return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean)
      } catch { return [] }
    }
    /* 轮转后的 .1 仍是最近历史的一部分，tail 必须跨文件读取。 */
    const lines = [...read(this.journalFile + '.1'), ...read(this.journalFile)]
    return lines.slice(-limit).map((line) => {
      try { return JSON.parse(line) } catch { return { type: 'invalid', raw: line.slice(0, 120) } }
    })
  }

  writeCheckpoint(name, payload) {
    const safe = checkpointName(name)
    fs.mkdirSync(this.checkpointDir, { recursive: true })
    const file = path.join(this.checkpointDir, safe + '.json')
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    fs.writeFileSync(tmp, JSON.stringify(payload))
    /* checkpoint 是恢复里程碑：无视 fsyncEvery 节流，强制落盘。 */
    try {
      const fd = fs.openSync(tmp, 'r+')
      try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    } catch { /* fsync 在部分文件系统不可用 */ }
    fs.renameSync(tmp, file)
  }

  listCheckpoints() {
    try {
      return fs.readdirSync(this.checkpointDir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => {
          try {
            const file = path.join(this.checkpointDir, name)
            const raw = fs.readFileSync(file, 'utf8')
            const parsed = JSON.parse(raw)
            const payload = parsed && typeof parsed === 'object' ? parsed : {}
            /* 通用信封（V2-5）：不解析 payload 内部业务形状；
             * seq/slides 等扩展字段由 this.project（套件声明）叠加。 */
            const base = {
              name: payload.name ?? name.slice(0, -5),
              ts: fs.statSync(file).mtimeMs,
              createdAt: payload.createdAt,
              size: Buffer.byteLength(raw, 'utf8'),
              meta: payload.meta && typeof payload.meta === 'object' ? payload.meta : {},
            }
            return projectCheckpoint(payload, base, this.project)
          } catch { return null }
        })
        .filter(Boolean)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    } catch { return [] }
  }

  readCheckpoint(name) {
    return JSON.parse(fs.readFileSync(path.join(this.checkpointDir, checkpointName(name) + '.json'), 'utf8'))
  }
}

export function checkpointName(name) {
  const safe = String(name || '')
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(safe)) throw new Error('checkpoint 名称必须是 1-64 位字母/数字/._-')
  return safe
}
