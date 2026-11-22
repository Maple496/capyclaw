/**
 * 主站同步 —— 预装作品的「拉一次、之后只在版本更新时再拉、拉完落盘」。
 *
 * 用户语义（2026-11-17）：连接主站更新预装作品版本；每件线上作品只拉一次，
 * 之后只有版本更新才拉；拉取后落盘本地。触发=手动 API/CLI（离线优先，不偷偷出网）；
 * 落盘=work-store + mirror 都更新；范围=更新已预装 + 发现并预装新公开作品。
 *
 * 机制：
 *  1. 一遍轻量列表 pass（8 频道，item 自带 latest_version）收集上游公开作品；
 *  2. 版本台账 work_meta 'ddr0.sync' 记录每件已落盘的 {version,sha256,...}：
 *     台账 version === 上游 latest_version 且非 force → 跳过（**零代码请求**）；
 *  3. 新作品 / 升版 → 拉该版本代码（有装饰器再拉 decorator.js），sha256 与台账比对，
 *     内容相同只刷台账不重复升版；
 *  4. 落盘单事务 store.tx{ensureWork/updateWork(meta.ddr0 含 latest_version)
 *     + writeState{title,code,view_source?} + saveVersion({code})}，再 setMeta 台账；
 *  5. mirror 同步刷新：代码/装饰器/详情/列表快照写新文件 + manifest 替换同 key 条目
 *     （原子写）。mirror-index 按 manifest mtime 自动失效重建；
 *  6. 逐件失败隔离不中断；任何网络失败不影响本地 serving（离线优先）。
 *  7. 媒体物化（2026-11-17）：作品引用的外部/源站媒体（media.url / launch.media.url /
 *     attachments / 代码内媒体 URL）下载进本地内容寻址资产仓（lib/media.mjs），引用改写
 *     成本地直出路径——外部源失效不再影响离线放映。媒体作品（has_code:false）不再要求代码；
 *     版本门控跳过的作品也做媒体 healed（台账 media 映射幂等，不重下）。
 *
 * 分层（STANDARD v2 附录 A）：传输在 lib/remote.mjs（可注入 mock）；本模块只做
 * 台账比对 + 编排 + 双落盘，不自己发请求、不私开 work-store 句柄（store 由装配层注入）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { writeFileAtomic, writeJsonAtomic } from './atomic.mjs'
import { CHANNELS, categoryOfItem } from './wire.mjs'
import { scanMediaUrls, itemMediaUrls, materializeMedia, rewriteMedia, rewriteItemMedia } from './media.mjs'

const SUITE = 'ddr0'
const SYNC_META_KEY = 'ddr0.sync'
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const nowIso = () => new Date().toISOString()
const tagsArr = (it) => String((it && it.tags) || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean)

/** content-type → 镜像文件扩展名（与 capture-mirror 一致）。 */
function extOf(ct, p) {
  const c = String(ct || '')
  if (c.includes('application/json')) return 'json'
  if (c.includes('javascript')) return 'js'
  if (c.includes('text/html')) return 'html'
  if (c.includes('text/css')) return 'css'
  if (c.includes('text/markdown') || c.includes('text/plain')) return 'txt'
  const m = /\.([a-z0-9]{1,5})(?:\?|$)/i.exec(p || '')
  return m ? m[1].toLowerCase() : 'bin'
}

/**
 * @param {object} opts
 * @param {object} opts.store        ctx.workStore 服务（含 tx/getMeta/setMeta/...）
 * @param {object} opts.remote       lib/remote.mjs 客户端（get/getJson/fetchUrl）
 * @param {string} opts.mirrorDir    mirror/ 目录（manifest.json + files/）
 * @param {object} [opts.wsSource]   画廊桥（同步后清代码缓存，可选）
 * @param {object} [opts.mediaStore] 本地媒体资产仓（lib/media.mjs createMediaStore；缺省不做媒体物化）
 * @param {object} [opts.log]
 * @param {string[]} [opts.sections] 频道（缺省 CHANNELS 8 个）
 * @param {number} [opts.concurrency] 拉取并发（缺省 6）
 * @param {number} [opts.listLimit]  列表单页条数（缺省 100）
 */
export function createSync({
  store,
  remote,
  mirrorDir,
  wsSource,
  mediaStore,
  log,
  sections = CHANNELS,
  concurrency = 6,
  listLimit = 100,
} = {}) {
  if (!store || typeof store.tx !== 'function') throw new Error('createSync 需要 work-store 服务（含 tx）')
  if (!remote || typeof remote.getJson !== 'function') throw new Error('createSync 需要 remote 客户端（含 getJson）')

  const filesDir = path.join(mirrorDir, 'files')
  const manifestFile = path.join(mirrorDir, 'manifest.json')
  let running = false

  /* ---- 台账 ---- */
  function readLedger() {
    const l = store.getMeta(SYNC_META_KEY, null)
    if (l && typeof l === 'object' && l.works && typeof l.works === 'object') return l
    return { lastSyncAt: null, works: {} }
  }
  function writeLedger(ledger) {
    store.setMeta(SYNC_META_KEY, ledger)
  }

  /* ---- mirror 写入（manifest 内存累积，收尾一次原子落盘） ---- */
  function loadManifest() {
    try {
      const list = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
      return Array.isArray(list) ? list : []
    } catch { return [] }
  }
  function nextSeq(manifest) {
    let max = 0
    for (const e of manifest) {
      const n = Number(String((e && e.file) || '').split('.')[0])
      if (Number.isFinite(n) && n > max) max = n
    }
    return max + 1
  }
  /** 写一个快照条目（替换同 key），返回 entry。body 为 Buffer。 */
  function putMirrorEntry(manifest, seqRef, { path: p, method = 'GET', status, contentType, body }) {
    const ct = String(contentType || 'application/octet-stream')
    const file = `${String(seqRef.n++).padStart(5, '0')}.${extOf(ct, p)}`
    writeFileAtomic(path.join(filesDir, file), body, { encoding: undefined })
    const entry = {
      key: `${method} ${p}`, method, path: p, status,
      contentType: ct, file, size: body.length, host: remote.originHost || 'ddr0.com',
    }
    const idx = manifest.findIndex((e) => e && e.key === entry.key)
    if (idx >= 0) manifest[idx] = entry
    else manifest.push(entry)
    return entry
  }

  /* ---- 列表 pass：收集上游公开作品（首见频道为准） ---- */
  async function collectUpstream() {
    const items = new Map()
    const listSnapshots = [] // {path, body} 供 mirror 刷新
    for (const section of sections) {
      let offset = 0
      for (let page = 0; page < 50; page += 1) {
        const p = `/api/community/category/${section}?limit=${listLimit}&offset=${offset}`
        const body = await remote.getJson(p)
        if (!body || !Array.isArray(body.items)) break
        listSnapshots.push({ path: p, body })
        for (const it of body.items) {
          if (it && it.id != null && !items.has(it.id)) {
            items.set(it.id, { cat: section, it })
          }
        }
        if (!body.has_more || body.items.length < listLimit) break
        offset += body.items.length
      }
    }
    return { items, listSnapshots }
  }

  /* ---- 媒体物化（外部/源站媒体 → 本地资产仓 + 引用改写；失败降级保留原 URL） ---- */
  /** 收集一件作品的全部媒体 URL（结构化字段 + 代码/view_source 内嵌）。 */
  function collectWorkMediaUrls(it, code, viewSource) {
    const urls = new Set(itemMediaUrls(it))
    for (const u of scanMediaUrls(code)) urls.add(u)
    for (const u of scanMediaUrls(viewSource)) urls.add(u)
    return [...urls]
  }
  /** 物化并返回 {it(改写后), code, viewSource, fetched, failed, bytes}；无 mediaStore 时原样返回。 */
  async function materializeWorkMedia({ it, code, viewSource }) {
    if (!mediaStore) return { it, code, viewSource, fetched: [], failed: [], bytes: 0 }
    const urls = collectWorkMediaUrls(it, code, viewSource)
    if (!urls.length) return { it, code, viewSource, fetched: [], failed: [], bytes: 0 }
    const { map, fetched, failed, bytes } = await materializeMedia({ urls, remote, store: mediaStore, log })
    return {
      it: rewriteItemMedia(it, map),
      code: code ? rewriteMedia(code, map) : code,
      viewSource: viewSource ? rewriteMedia(viewSource, map) : viewSource,
      fetched, failed, bytes,
    }
  }
  /** 媒体作品判定：has_code:false 且带媒体引用（视频/音频，launch.inline 播放，无代码）。 */
  function isMediaWork(it) {
    return Boolean(it && it.has_code === false && itemMediaUrls(it).length)
  }

  /* ---- 单件落盘（work-store 单事务 + mirror） ---- */
  function persistWork({ id, cat, it, code, decoratorCode, viewSource, ledger, manifest, seqRef }) {
    const sessionId = `ddr0-${id}`
    const natural = store.naturalId({ suite: SUITE, kind: cat, sessionId })
    const version = Number(it.latest_version || it.default_version || 1)
    const codeSha = code ? sha256(code) : ''
    const prev = ledger.works[String(id)]
    const tags = tagsArr(it)
    const mediaWork = isMediaWork(it)
    const ddr0 = {
      id,
      ref: it.ref || `WORKS-${id}`,
      decorator: (it.view && it.view.decorator) || '',
      category: cat,
      emoji: it.emoji || '',
      author: it.author || 'ddr0',
      description: it.description || '',
      tags,
      latest_version: version,
      default_version: Number(it.default_version || version),
      // 媒体作品：物化后的 media/launch/view/attachments 存进 meta.ddr0，wire 透传给前端播放。
      ...(mediaWork ? {
        media: it.media || null,
        launch: it.launch || null,
        view: it.view || null,
        attachments: Array.isArray(it.attachments) ? it.attachments : [],
      } : {}),
    }
    const title = it.name || `WORKS-${id}`
    const existing = store.getWork(natural)
    // 内容未变（sha256 相同）且已有作品：只刷台账与元数据，不重复 saveVersion。
    const unchanged = existing && prev && prev.sha256 && prev.sha256 === codeSha && code
    let savedVersion = null
    store.tx((s) => {
      if (!existing) {
        s.ensureWork({
          suite: SUITE, kind: cat, sessionId,
          title, brief: it.brief || '', tags, status: 3, meta: { ddr0 },
        })
      } else {
        s.updateWork(natural, { title, brief: it.brief || '', tags, meta: { ddr0 } })
      }
      const doc = { seq: version, title, ...(code ? { code } : {}) }
      if (typeof viewSource === 'string' && viewSource) doc.view_source = viewSource
      s.writeState(natural, doc)
      if (code && !unchanged) {
        savedVersion = s.saveVersion(natural, { code }, { note: `sync v${version}` })
      }
    })
    // mirror：代码 / 装饰器 / 详情（列表快照在收尾统一刷）。
    if (code) {
      putMirrorEntry(manifest, seqRef, {
        path: `/api/works/works/${id}/version/${version}/js`,
        status: 200, contentType: 'application/javascript', body: Buffer.from(code, 'utf8'),
      })
    }
    if (decoratorCode) {
      putMirrorEntry(manifest, seqRef, {
        path: `/api/works/works/${id}/version/${version}/decorator.js`,
        status: 200, contentType: 'application/javascript', body: Buffer.from(decoratorCode, 'utf8'),
      })
    }
    putMirrorEntry(manifest, seqRef, {
      path: `/api/works/${id}`,
      status: 200, contentType: 'application/json',
      body: Buffer.from(JSON.stringify({ status: 'ok', item: { ...it, latest_version: version } }), 'utf8'),
    })
    ledger.works[String(id)] = {
      version, sha256: codeSha, fetchedAt: nowIso(), name: title, workId: natural,
      ...(savedVersion ? { savedVersion: savedVersion.version } : {}),
    }
    return { natural, unchanged, seeded: !existing, version }
  }

  /* ---- 拉取单件代码（版本门控后才会走到这里；媒体作品无代码可拉） ---- */
  async function fetchWorkCode(id, it) {
    if (isMediaWork(it)) return { code: null, decoratorCode: null, viewSource: null }
    const version = Number(it.latest_version || it.default_version || 1)
    const codeRes = await remote.get(`/api/works/works/${id}/version/${version}/js`)
    const code = codeRes.status === 200 ? codeRes.body.toString('utf8') : null
    let decoratorCode = null
    const dec = (it.view && it.view.decorator) || ''
    if (dec) {
      const decRes = await remote.get(`/api/works/works/${id}/version/${version}/decorator.js`)
      if (decRes.status === 200) decoratorCode = decRes.body.toString('utf8')
    }
    let viewSource = null
    const vsRes = await remote.get(`/api/works/${id}/description-md`)
    if (vsRes.status === 200) {
      try {
        const j = JSON.parse(vsRes.body.toString('utf8'))
        if (typeof j.view_source === 'string') viewSource = j.view_source
      } catch { /* 非 JSON 忽略 */ }
    }
    return { code, decoratorCode, viewSource }
  }

  /**
   * 跑一次同步。
   * @param {object} [opts]
   * @param {boolean} [opts.force]      忽略版本门控强制重拉（仍 sha256 去重升版）
   * @param {boolean} [opts.includeNew] 是否预装新公开作品（缺省 true）
   * @returns {Promise<object>} 报告 {ok,checked,fetched,updated,seeded,skipped,failed,details,lastSyncAt}
   */
  async function run({ force = false, includeNew = true } = {}) {
    if (running) {
      const err = new Error('同步正在进行中')
      err.code = 'E_SYNC_BUSY'
      throw err
    }
    running = true
    const report = {
      ok: true, checked: 0, fetched: 0, updated: 0, seeded: 0, skipped: 0, failed: 0,
      mediaFetched: 0, mediaBytes: 0, mediaFailed: 0,
      details: [], lastSyncAt: null,
    }
    try {
      fs.mkdirSync(filesDir, { recursive: true })
      const ledger = readLedger()
      const manifest = loadManifest()
      const seqRef = { n: nextSeq(manifest) }
      const { items, listSnapshots } = await collectUpstream()
      report.checked = items.size
      if (!items.size) {
        report.ok = false
        report.error = '上游列表为空或不可达（离线？令牌缺失？）'
        return report
      }

      // 决定每件是否需要拉取（版本门控）。媒体 healed 候选：版本跳过但带媒体引用的作品。
      const jobs = []
      const mediaHealJobs = []
      for (const [id, { cat, it }] of [...items.entries()].sort((a, b) => a[0] - b[0])) {
        const prev = ledger.works[String(id)]
        const upstreamVersion = Number(it.latest_version || it.default_version || 1)
        const natural = store.naturalId({ suite: SUITE, kind: cat, sessionId: `ddr0-${id}` })
        const existing = store.getWork(natural)
        const isNew = !existing
        if (isNew && !includeNew) { report.skipped++; continue }
        const versionMatch = prev && prev.version === upstreamVersion
        if (!force && versionMatch && !isNew) {
          report.skipped++
          if (mediaStore && itemMediaUrls(it).length) mediaHealJobs.push({ id, cat, it, natural })
          continue
        }
        jobs.push({ id, cat, it })
      }

      // 并发拉取 + 落盘（逐件失败隔离）。
      const queue = [...jobs]
      const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
        while (queue.length) {
          const job = queue.shift()
          const { id, cat, it } = job
          try {
            const mediaWork = isMediaWork(it)
            const fetched = await fetchWorkCode(id, it)
            if (!mediaWork && !fetched.code) {
              report.failed++
              report.details.push({ id, name: it.name, status: 'failed', reason: '代码拉取失败（非200或网络）' })
              continue
            }
            // 媒体物化：外部/源站媒体 → 本地资产仓 + 引用改写（失败降级保留原 URL）。
            const mm = await materializeWorkMedia({ it, code: fetched.code, viewSource: fetched.viewSource })
            report.mediaFetched += mm.fetched.length
            report.mediaBytes += mm.bytes
            report.mediaFailed += mm.failed.length
            if (!mediaWork) report.fetched++
            const r = persistWork({
              id, cat, it: mm.it, code: mm.code, decoratorCode: fetched.decoratorCode,
              viewSource: mm.viewSource, ledger, manifest, seqRef,
            })
            if (r.seeded) report.seeded++
            else if (!r.unchanged && !mediaWork) report.updated++
            report.details.push({
              id, name: it.name,
              status: mediaWork ? (r.seeded ? 'seeded' : 'media') : (r.seeded ? 'seeded' : (r.unchanged ? 'refreshed' : 'updated')),
              version: r.version,
              ...(mm.fetched.length ? { mediaFetched: mm.fetched.length } : {}),
              ...(mm.failed.length ? { mediaFailed: mm.failed.map((f) => f.url) } : {}),
            })
          } catch (err) {
            report.failed++
            report.details.push({ id, name: it.name, status: 'failed', reason: err?.message || String(err) })
            log?.warn?.(`[sync] 作品 ${id} 同步失败：${err?.message || err}`)
          }
        }
      })
      await Promise.all(workers)

      // 媒体 healed：版本门控跳过的媒体作品，只补媒体物化（零代码请求；已本地幂等跳过）。
      for (const { id, cat, it, natural } of mediaHealJobs) {
        try {
          const doc = store.readState(natural) || {}
          const mm = await materializeWorkMedia({ it, code: doc.code || null, viewSource: doc.view_source || null })
          if (!mm.fetched.length && !mm.failed.length) continue
          report.mediaFetched += mm.fetched.length
          report.mediaBytes += mm.bytes
          report.mediaFailed += mm.failed.length
          if (mm.fetched.length) {
            // 只更新媒体相关落盘（不升版）：meta.ddr0 媒体字段 + doc 内改写后的代码 + mirror 详情。
            const work = store.getWork(natural)
            const ddr0 = { ...((work && work.meta && work.meta.ddr0) || {}), media: mm.it.media || null, launch: mm.it.launch || null, view: mm.it.view || null, attachments: Array.isArray(mm.it.attachments) ? mm.it.attachments : [] }
            store.tx((s) => {
              s.updateWork(natural, { meta: { ...((work && work.meta) || {}), ddr0 } })
              const newDoc = { ...doc, title: doc.title || it.name }
              if (mm.code) newDoc.code = mm.code
              if (mm.viewSource) newDoc.view_source = mm.viewSource
              s.writeState(natural, newDoc)
            })
            putMirrorEntry(manifest, seqRef, {
              path: `/api/works/${id}`,
              status: 200, contentType: 'application/json',
              body: Buffer.from(JSON.stringify({ status: 'ok', item: { ...mm.it, latest_version: Number(it.latest_version || it.default_version || 1) } }), 'utf8'),
            })
            report.details.push({ id, name: it.name, status: 'media-healed', mediaFetched: mm.fetched.length })
          }
        } catch (err) {
          report.mediaFailed++
          log?.warn?.(`[sync] 作品 ${id} 媒体 healed 失败：${err?.message || err}`)
        }
      }

      // 列表快照刷新（让 mirror 直出的列表也带新版本号）。
      for (const snap of listSnapshots) {
        try {
          putMirrorEntry(manifest, seqRef, {
            path: snap.path, status: 200, contentType: 'application/json',
            body: Buffer.from(JSON.stringify(snap.body), 'utf8'),
          })
        } catch (err) { log?.warn?.(`[sync] 列表快照写入失败 ${snap.path}: ${err?.message || err}`) }
      }

      // 收尾：台账 + manifest 原子落盘 + 清桥代码缓存。
      ledger.lastSyncAt = nowIso()
      writeLedger(ledger)
      const clean = manifest.filter((e) => e && e.status === 200)
      writeJsonAtomic(manifestFile, clean)
      try { wsSource?.invalidateCodeCache?.() } catch { /* ignore */ }
      report.lastSyncAt = ledger.lastSyncAt
      log?.info?.(`[sync] 完成：检查 ${report.checked}，拉取 ${report.fetched}，升版 ${report.updated}，新装 ${report.seeded}，跳过 ${report.skipped}，失败 ${report.failed}，媒体物化 ${report.mediaFetched}（${report.mediaBytes}B，失败 ${report.mediaFailed}）`)
      return report
    } finally {
      running = false
    }
  }

  /** 台账摘要（GET /api/local/sync）。 */
  function status() {
    const ledger = readLedger()
    const works = Object.entries(ledger.works || {}).map(([id, w]) => ({
      id: Number(id), name: w.name, version: w.version, fetchedAt: w.fetchedAt,
    }))
    return {
      lastSyncAt: ledger.lastSyncAt || null,
      tracked: works.length,
      running,
      works: works.sort((a, b) => a.id - b.id),
    }
  }

  return { run, status, get running() { return running } }
}