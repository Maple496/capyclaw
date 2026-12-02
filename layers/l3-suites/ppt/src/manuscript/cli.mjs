#!/usr/bin/env node
/**
 * 稿件编译器 CLI。
 *
 *   node src/manuscript/cli.mjs check  demo/deck.ms.md        # 编译 + 报告问题（CI 用）
 *   node src/manuscript/cli.mjs html   demo/deck.ms.md out.html
 *   node src/manuscript/cli.mjs serve  demo/deck.ms.md --port 39400
 *   node src/manuscript/cli.mjs bench  demo/deck.ms.md --n 300
 *
 * 存在的意义：把"稿件 → deck"做成可测量、可回归的一步，而不是一串 MCP 往返。
 */
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { compileManuscript } from '../core/manuscript/compile.mjs'
import { renderSlidesHtml, renderStandaloneHtml } from '../core/manuscript/render-html.mjs'
import { auditDeck } from '../core/audit.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const EDITOR_HTML = path.join(HERE, 'editor.html')

function parseArgs(argv) {
  const out = { cmd: argv[0] || 'check', file: '', rest: [], flags: {} }
  const args = argv.slice(1)
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = args[i + 1]
      if (next && !next.startsWith('--')) { out.flags[key] = next; i++ }
      else out.flags[key] = true
    } else if (!out.file) out.file = a
    else out.rest.push(a)
  }
  return out
}

const readSrc = (file) => fs.readFileSync(file, 'utf8')

function fmtFindings(findings, limit = 40) {
  const order = { error: 0, warn: 1, info: 2 }
  const rows = [...findings].sort((a, b) => (order[a.level] ?? 9) - (order[b.level] ?? 9))
  return rows.slice(0, limit).map((f) => `  ${f.level.padEnd(5)} ${String(f.where || '').padEnd(5)} ${f.message}`).join('\n')
}

function summarize(r) {
  const s = r.stats
  return `${r.deck.title || '(无标题)'} · ${s.slides} 页 · preset ${r.meta.preset || 'clean'} · ${s.bytes}B 稿件 → ${s.deckBytes}B deck · ${s.ms.toFixed(2)}ms`
}

function cmdCheck(file, flags) {
  const r = compileManuscript(readSrc(file))
  if (flags.json) {
    process.stdout.write(JSON.stringify({
      ok: r.ok, stats: r.stats, blockIds: r.blockIds,
      findings: r.findings, deck: flags.deck ? r.deck : undefined,
    }, null, 2) + '\n')
  } else {
    console.log(summarize(r))
    const n = { error: 0, warn: 0, info: 0 }
    for (const f of r.findings) n[f.level]++
    console.log(`  error ${n.error} · warn ${n.warn} · info ${n.info}`)
    if (r.findings.length) console.log(fmtFindings(r.findings))
    console.log(`  块 id：${r.blockIds.join(' → ')}`)
  }
  // 编译产物继续走同一套审计（不留"编译出来的东西没人管"的口子）
  if (flags.audit) {
    const a = auditDeck(r.deck)
    console.log(`  audit ${a.pass ? 'pass' : 'block'} · score ${a.score} · ${a.issues.length} 条 · ${JSON.stringify(a.summary)}`)
    for (const it of a.issues.slice(0, 12)) {
      console.log(`   ${it.level || 'warn'} ${it.slide != null ? 'p' + (it.slide + 1) : ''} ${it.message || it.msg || JSON.stringify(it)}`)
    }
  }
  process.exitCode = r.ok ? 0 : 1
}

function cmdHtml(file, flags, rest) {
  const out = rest[0] || flags.out || path.join(path.dirname(file), path.basename(file).replace(/\.ms\.md$|\.md$/, '') + '.html')
  const r = compileManuscript(readSrc(file))
  fs.writeFileSync(out, renderStandaloneHtml(r.deck), 'utf8')
  console.log(`已写出 ${out}（${r.deck.slides.length} 页，${r.stats.ms.toFixed(2)}ms 编译）`)
  if (!r.ok) console.error(fmtFindings(r.findings.filter((f) => f.level === 'error')))
}

function cmdBench(file, flags) {
  const src = readSrc(file)
  const N = Math.max(10, Number(flags.n) || 300)
  const times = []
  for (let i = 0; i < Math.min(30, N); i++) compileManuscript(src) // warmup
  for (let i = 0; i < N; i++) times.push(compileManuscript(src).stats.ms)
  times.sort((a, b) => a - b)
  const pick = (q) => times[Math.min(times.length - 1, Math.floor(q * times.length))]
  const r = compileManuscript(src)

  // 单块修改成本：稿件按 ## 切成页块，量"改一页"需要重写的字节量
  const blocks = src.split(/\n(?=## )/)
  const blockBytes = blocks.map((b) => Buffer.byteLength(b, 'utf8'))
  const avgBlock = Math.round(blockBytes.reduce((a, b) => a + b, 0) / blockBytes.length)

  console.log(summarize(r))
  console.log(`  编译延迟  n=${N}  min ${times[0].toFixed(2)}ms · p50 ${pick(0.5).toFixed(2)}ms · p95 ${pick(0.95).toFixed(2)}ms · max ${times[times.length - 1].toFixed(2)}ms`)
  console.log(`  整稿重写  ${r.stats.bytes}B`)
  console.log(`  单块重写  ${avgBlock}B（均值，${blocks.length} 块）→ 是整稿的 ${(avgBlock / r.stats.bytes * 100).toFixed(1)}%`)
  console.log(`  deck JSON ${r.stats.deckBytes}B（可丢弃的产物）`)
}

function send(res, code, type, body) {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}
const sendJson = (res, obj, code = 200) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj))

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function cmdServe(file, flags) {
  const port = Number(flags.port) || 39400
  const abs = path.resolve(file)
  const clients = new Set()

  const broadcast = () => {
    let src = ''
    try { src = readSrc(abs) } catch { return }
    const payload = `event: source\ndata: ${JSON.stringify({ src })}\n\n`
    for (const c of clients) { try { c.write(payload) } catch { clients.delete(c) } }
  }

  let watchTimer = null
  try {
    fs.watch(abs, () => { clearTimeout(watchTimer); watchTimer = setTimeout(broadcast, 150) })
  } catch (e) {
    console.warn(`[warn] 无法监听文件变更：${e.message}`)
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
    try {
      if (url.pathname === '/' || url.pathname === '/editor') {
        return send(res, 200, 'text/html; charset=utf-8', fs.readFileSync(EDITOR_HTML, 'utf8'))
      }
      if (url.pathname === '/api/source') {
        return sendJson(res, { name: path.basename(abs), src: (() => { try { return readSrc(abs) } catch { return '' } })() })
      }
      if (url.pathname === '/api/save' && req.method === 'POST') {
        const { src } = JSON.parse((await readBody(req)) || '{}')
        fs.writeFileSync(abs, String(src ?? ''), 'utf8')
        return sendJson(res, { ok: true })
      }
      if (url.pathname === '/api/compile' && req.method === 'POST') {
        const { src } = JSON.parse((await readBody(req)) || '{}')
        try {
          const r = compileManuscript(src)
          return sendJson(res, { ok: r.ok, slidesHtml: renderSlidesHtml(r.deck), findings: r.findings, stats: r.stats, blockIds: r.blockIds })
        } catch (err) {
          return sendJson(res, {
            ok: false, slidesHtml: '',
            findings: [{ level: 'error', kind: 'crash', where: 'compile', message: String((err && err.message) || err) }],
            stats: { ms: 0, slides: 0, errors: 1, warns: 0, infos: 0, bytes: 0, deckBytes: 0 },
          })
        }
      }
      if (url.pathname === '/deck' || url.pathname === '/deck.html') {
        const r = compileManuscript(readSrc(abs))
        return send(res, 200, 'text/html; charset=utf-8', renderStandaloneHtml(r.deck))
      }
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        res.write(': connected\n\n')
        clients.add(res)
        req.on('close', () => clients.delete(res))
        return
      }
      return send(res, 404, 'text/plain; charset=utf-8', 'not found')
    } catch (err) {
      return send(res, 500, 'text/plain; charset=utf-8', String((err && err.stack) || err))
    }
  })

  server.listen(port, '127.0.0.1', () => {
    console.log(`稿件编译台  http://127.0.0.1:${port}/`)
    console.log(`放映视图    http://127.0.0.1:${port}/deck`)
    console.log(`监听文件    ${abs}`)
  })
  process.on('SIGINT', () => { server.close(() => process.exit(0)) })
}

const { cmd, file, rest, flags } = parseArgs(process.argv.slice(2))
if (!file) {
  console.error('用法: node cli.mjs <check|html|serve|bench> <manuscript.ms.md> [--port N] [--n N] [--json]')
  process.exit(2)
}
if (!fs.existsSync(file)) { console.error(`找不到文件：${file}`); process.exit(2) }

switch (cmd) {
  case 'check': cmdCheck(file, flags); break
  case 'html': cmdHtml(file, flags, rest); break
  case 'bench': cmdBench(file, flags); break
  case 'serve': cmdServe(file, flags); break
  default: console.error(`未知命令：${cmd}`); process.exit(2)
}
