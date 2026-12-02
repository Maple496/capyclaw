// 我的作品 · 作品库存储
//
// 一份作品只记「根目录 + 入口文件 + 文件清单 + 元信息」，不复制文件。数据落在
// $DSH_HOME/my-works/library.json（没有 DSH_HOME 时是 ~/.dsh），Host 半边的
// /my-works 页面和登记工具共用这一份读写逻辑。
//
// 作品有三种来源：
//   - 单个 HTML（网页 / PPT）        → 入口是它自己
//   - 单个图片（或 PDF）             → 入口是它自己
//   - 任务目录（图文卡片）           → 有 output/*.png 就收图；否则找 index.html
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'

const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'])
const PDF = new Set(['.pdf'])

export const dataDir = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'my-works')
const libraryFile = () => join(dataDir(), 'library.json')

export const kindOf = (file) => {
  const ext = extname(file).toLowerCase()
  if (ext === '.html' || ext === '.htm') return 'html'
  if (IMAGE.has(ext)) return 'image'
  if (PDF.has(ext)) return 'pdf'
  return 'file'
}

export const CATEGORIES = ['page', 'ppt', 'card', 'image', 'doc', 'other']

// 用于搜索 / 筛选用：skill 名比扩展名更能说明这是什么作品
export function categoryOf(work) {
  const skill = String(work.skill || '').toLowerCase()
  if (/ppt|slide|deck|presentation/.test(skill)) return 'ppt'
  if (/card|xhs|social|note/.test(skill)) return 'card'
  if (work.kind === 'image') return 'image'
  if (work.kind === 'html') return 'page'
  if (work.kind === 'pdf') return 'doc'
  return 'other'
}

export function readLibrary() {
  const file = libraryFile()
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return [] // 文件不存在/不可读：空库（正常初始态）
  }
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    data = null
  }
  if (data && Array.isArray(data.works)) return data.works
  // 文件存在但损坏 / schema 不符：先备份成 .corrupt（单一有界备份）再返回空，
  // 否则下一次 addWork 会静默覆盖、抹掉全部旧登记（schema 无迁移的数据丢失）。
  // 备份失败（如 Windows 上 .corrupt 已存在）不阻塞读取。
  try { renameSync(file, `${file}.corrupt`) } catch { /* best-effort */ }
  return []
}

function writeLibrary(works) {
  mkdirSync(dataDir(), { recursive: true })
  const tmp = `${libraryFile()}.${process.pid}`
  writeFileSync(tmp, `${JSON.stringify({ works }, null, 2)}\n`)
  renameSync(tmp, libraryFile())
}

// 把一个路径归一成「作品」：返回 root / entry / files。
function collect(target) {
  const abs = resolve(target)
  if (!existsSync(abs)) throw new Error(`找不到 ${abs}`)
  if (statSync(abs).isFile()) {
    return { root: dirname(abs), entry: basename(abs), files: [basename(abs)] }
  }
  const out = join(abs, 'output')
  const images = existsSync(out)
    ? readdirSync(out)
        .filter((f) => IMAGE.has(extname(f).toLowerCase()) && !/pair-preview/i.test(f))
        .sort()
    : []
  if (images.length) {
    // 卡片任务：小红书首图优先，其次带 cover 的图
    const cover = images.find((f) => /^xhs-?0?1\b/i.test(f)) || images.find((f) => /cover/i.test(f)) || images[0]
    return {
      root: abs,
      entry: `output/${cover}`,
      files: [cover, ...images.filter((f) => f !== cover)].map((f) => `output/${f}`),
    }
  }
  const html = existsSync(join(abs, 'index.html'))
    ? 'index.html'
    : readdirSync(abs).find((f) => /\.html?$/i.test(f))
  if (html) return { root: abs, entry: html, files: [html] }
  throw new Error(`${abs} 里没有 HTML 或 output/ 图片，请指定具体文件再登记`)
}

export function addWork(target, { skill = '', title = '', theme = '', column = '', note = '' } = {}) {
  const { root, entry, files } = collect(target)
  const works = readLibrary()
  const isDir = statSync(resolve(target)).isDirectory()
  // 重复登记只更新、不新增：改完一版再登记很常见
  const old = works.find((w) => w.root === root && (w.entry === entry || (isDir && w.files.length > 1)))
  const now = new Date().toISOString()
  const work = {
    id: old?.id || randomUUID().slice(0, 8),
    skill: skill || old?.skill || '',
    title: title || old?.title || basename(root),
    theme: theme || old?.theme || '',
    column: column || old?.column || '',
    note: note || old?.note || '',
    root,
    entry,
    files,
    kind: kindOf(entry),
    createdAt: old?.createdAt || now,
    updatedAt: now,
  }
  writeLibrary([work, ...works.filter((w) => w !== old)])
  return work
}

export function removeWork(id) {
  const works = readLibrary()
  const next = works.filter((w) => w.id !== id)
  if (next.length === works.length) return false
  writeLibrary(next)
  return true
}

// 展示用：标出文件是否还在（用户可能删了或挪了任务目录），并给出分类
export const listWorks = () =>
  readLibrary()
    .map((w) => {
      const missing = !existsSync(join(w.root, w.entry))
      return { ...w, missing, category: categoryOf(w) }
    })
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
