// 歸藏设计 · DeepSeek Harness 插件：Host 半边
// 1. 把插件自带的四个 skill（skills/）注册进 ctx.skills，模型和 /skill 命令都能用
//    以及给模型的两个工具（lib/tools.js）：登记作品、读写语气档案
// 2. /guizang-design/            展示库页面（gallery/）
//    /guizang-design/api/catalog  skill、工作流、官方示例、我的作品、语气档案
//    /guizang-design/examples/…   官方示例的文件（examples/）
//    /guizang-design/works/<id>/… 作品库里登记过的作品文件（只放行登记过的目录）
//                                 —— 装了网关时 301 到 /s/guizang-design/f/<id>/…
//
// 地址收敛：网关（@capyclaw/gateway）可用时作品会登记成 /s/guizang-design/f/<id>/，
// catalog 里每份作品多一个 gatewayUrl，老地址只做 301。网关是可选的，
// 没装就完全回退到老行为，见 lib/gateway-bridge.js。
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
// MIME 表全仓只有一份，在基建的 plugin-kit 里：插件再抄一遍就会各写各的类型。
import { mimeFor } from '@capyclaw/plugin-kit/util/http'
import { ensureAll, ensurePublished, gatewayUrl, unpublish } from './gateway-bridge.js'
import { dataDir, listWorks, removeWork } from './library.js'
import { nextIssue, nextOfWork, recipesFor, skillsFor, voiceFor } from './recipes.js'
import { createSkillProvider, readSkills } from './skills.js'
import { TOOLS } from './tools.js'
import { corpusPath, voicePath } from './voice.js'
import { writeCorpus } from './history.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE = '/guizang-design'
// 插件自带的 skill：独立仓库的快照（tools/vendor-skills.mjs）+ 插件自己的（语气档案）
const SKILL_DIRS = [join(ROOT, 'skills'), join(ROOT, 'own-skills')]

export const name = 'guizang-design'
export const inject = ['webServer', 'skills', 'tools']

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}
function notFound(res) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('not found')
}

// 只在 dir 里面找文件：拒绝 ..、点文件和目录外的符号链接
function safeFile(dir, rel) {
  if (!dir || rel.split('/').some((p) => p.startsWith('.'))) return null
  let base
  try { base = realpathSync(dir) } catch { return null }
  const file = normalize(join(base, rel))
  if (!file.startsWith(base + sep) || !existsSync(file)) return null
  const real = realpathSync(file)
  return real.startsWith(base + sep) && statSync(real).isFile() ? real : null
}

function serveFile(req, res, file) {
  const type = mimeFor(file)
  res.writeHead(200, { 'content-type': type, 'content-length': statSync(file).size, 'cache-control': 'no-cache' })
  if (req.method === 'HEAD') return res.end()
  createReadStream(file).pipe(res)
}

// 只接受同源页面发来的 JSON
function readJson(req, max = 16 * 1024) {
  return new Promise((resolve, reject) => {
    const origin = req.headers.origin
    if (req.method !== 'POST') return reject(Object.assign(new Error('method'), { status: 405 }))
    if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return reject(Object.assign(new Error('type'), { status: 415 }))
    if (origin && origin.replace(/^https?:\/\//, '') !== req.headers.host) return reject(Object.assign(new Error('origin'), { status: 403 }))
    let size = 0
    const chunks = []
    req.on('data', (c) => { size += c.length; if (size > max) req.destroy(); else chunks.push(c) })
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch (e) { reject(Object.assign(e, { status: 400 })) } })
    req.on('error', reject)
  })
}

// 官方示例：英文客户端用 examples/en/ 这一套，缺的话退回中文
const examples = (lang) => {
  for (const file of lang === 'en' ? [join('en', 'manifest.json'), 'manifest.json'] : ['manifest.json']) {
    try { return JSON.parse(readFileSync(join(ROOT, 'examples', file), 'utf8')).examples } catch {}
  }
  return []
}

function voiceInfo() {
  const file = voicePath()
  // 页面上只显示，不用它读写：家目录缩成 ~，截图和录屏不露用户名
  const shown = file.startsWith(homedir() + sep) ? `~${file.slice(homedir().length)}` : file
  if (!existsSync(file)) return { exists: false, path: shown }
  const text = readFileSync(file, 'utf8')
  return { exists: true, path: shown, updated: (text.match(/^(?:更新：|Updated:\s*)(.+)$/m) || [])[1] || '', text }
}

function columns(lang) {
  const by = new Map()
  for (const w of listWorks()) if (w.column) (by.get(w.column) || by.set(w.column, []).get(w.column)).push(w)
  return [...by].map(([name, ws]) => {
    const latest = ws.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
    return { name, issues: ws.length, latest: { id: latest.id, title: latest.title, skill: latest.skill, updatedAt: latest.updatedAt }, next: nextIssue(name, latest, lang) }
  })
}

async function catalog(lang) {
  const installed = new Set(readSkills(SKILL_DIRS).map((s) => s.name))
  const manifest = (() => { try { return JSON.parse(readFileSync(join(ROOT, 'skills', 'manifest.json'), 'utf8')).skills } catch { return [] } })()
  const works = listWorks()
  // 登记进网关（没装网关时 ensureAll 直接返回 false，什么都不做）。
  // await 是必要的：gatewayUrl 字段要在响应里就有值，界面不该自己拼地址。
  const hasGateway = await ensureAll(works)
  return {
    version: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version,
    gateway: hasGateway,
    skills: skillsFor(lang).filter((s) => installed.has(s.name)).map((s) => ({ ...s, source: manifest.find((m) => m.name === s.name) })),
    recipes: recipesFor(lang),
    voice: { ...voiceInfo(), prompts: { articles: voiceFor(lang).articles } },
    columns: columns(lang),
    examples: examples(lang).map((e) => ({ ...e, url: `${BASE}/examples/${e.entry}`, thumb: e.thumb && `${BASE}/examples/${e.thumb}`, files: (e.files || [e.entry]).map((f) => `${BASE}/examples/${f}`), next: nextOfWork({ ...e, root: join(ROOT, 'examples'), entry: e.entry }, lang) })),
    works: works.map((w) => ({
      ...w,
      // url 保持老形状：旧调用方按 /guizang-design/works/... 判断，改掉会全部失配。
      url: `${BASE}/works/${w.id}/${w.entry}`,
      gatewayUrl: hasGateway ? gatewayUrl(w) : '',
      thumb: existsSync(join(dataDir(), 'thumbs', `${w.id}.jpg`)) ? `${BASE}/thumbs/${w.id}.jpg?v=${encodeURIComponent(w.updatedAt)}` : null,
      files: w.files.map((f) => `${BASE}/works/${w.id}/${f}`),
      next: nextOfWork(w, lang),
    })),
  }
}

export function apply(ctx) {
  ctx.effect(() => ctx.skills.registerProvider(() => createSkillProvider(SKILL_DIRS, ROOT)))
  // tools.register 返回注销 disposer（与 skills/webServer 同），必须经 ctx.effect 跟踪，
  // 否则插件卸载/热重载时工具不注销 → 重挂重复注册。
  for (const tool of TOOLS) ctx.effect(() => ctx.tools.register(tool))

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: BASE,
      async handler(req, res) {
        const url = new URL(req.url || '/', 'http://x')
        const rest = decodeURIComponent(url.pathname.slice(BASE.length)) || '/'
        if (rest === '/api/catalog') return sendJson(res, 200, await catalog(url.searchParams.get('lang') === 'en' ? 'en' : 'zh'))
        if (rest === '/api/voice/collect') {
          try {
            const body = await readJson(req)
            const r = { ...writeCorpus(corpusPath()), path: corpusPath() }
            return sendJson(res, 200, { ok: true, ...r, prompt: r.messages ? voiceFor(body.lang).history(r) : null })
          } catch (e) {
            return sendJson(res, e.status || 500, { ok: false, error: e.message })
          }
        }
        if (rest === '/api/works/remove') {
          try {
            const body = await readJson(req)
            const id = String(body.id || '')
            const ok = removeWork(id)
            if (ok) await unpublish(id)
            return sendJson(res, 200, { ok })
          } catch (e) {
            return sendJson(res, e.status || 400, { ok: false, error: e.message })
          }
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res)
        let m
        if ((m = rest.match(/^\/examples\/(.+)$/))) {
          const f = safeFile(join(ROOT, 'examples'), m[1])
          return f ? serveFile(req, res, f) : notFound(res)
        }
        if ((m = rest.match(/^\/thumbs\/([\w-]+\.jpg)$/))) {
          const f = safeFile(join(dataDir(), 'thumbs'), m[1])
          return f ? serveFile(req, res, f) : notFound(res)
        }
        if ((m = rest.match(/^\/works\/([\w-]+)\/(.+)$/))) {
          const work = listWorks().find((w) => w.id === m[1])
          if (!work) return notFound(res)
          // 装了网关就把老地址 301 到网关：地址栏收敛成 /s/guizang-design/f/<id>/<file>。
          // 网关不可用或登记失败时继续用老路径发文件，绝不因可选依赖而 404。
          if (await ensurePublished(work)) {
            const target = gatewayUrl(work, m[2])
            if (target) {
              res.writeHead(301, { location: target, 'cache-control': 'no-store' })
              return res.end()
            }
          }
          const f = safeFile(work.root, m[2])
          return f ? serveFile(req, res, f) : notFound(res)
        }
        const f = safeFile(join(ROOT, 'gallery'), rest === '/' ? 'index.html' : rest.slice(1))
        return f ? serveFile(req, res, f) : notFound(res)
      },
    }),
  )
}
