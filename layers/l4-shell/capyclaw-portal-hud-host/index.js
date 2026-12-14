/**
 * @capyclaw/portal-hud —— 宿主半。
 *
 * 只做一件事：回答「这个会话现在注册了哪些工作台」，交给浏览器半的舞台大脑去摆窗。
 *
 *   GET /__portal_hud__/state?sid=<会话id>  →  { ok, sid, mode, modeExplicit, surfaces }
 *
 * 给了 `sid` 时，每个工作台行再带一个 `hasContent`：探它「这个会话有没有内容」
 * （文档桥的会话级 `/status`，ppt 报 `has_deck`）。桥的挂载子路径不硬编码：先读
 * 工作台自描述 `<path>__host__` 的 `url`（桥基址），拼出 `<path>s/<sid><桥子路径>/status`。
 * 舞台大脑拿它做内容闸 —— 有内容才自动摆窗，没内容露宿主自己的主题背景板。
 * 探不到内容的工作台默认放行。
 *
 * 两个例外都围绕「展示墙」（注册行带 `config.idleDefault:true` 的选择器工作台）：
 *   - 行上透传 `idleDefault`：会话没绑定模式时，客户端拿它当空态兜底（摆选择器，
 *     而不是露背景板）。类型无关：只认标记，不认具体工作台。
 *   - `modeExplicit`：会话模式锁记录里的显式认领标记（用户在展示墙上点选的）。
 *     显式认领的种类豁免内容闸 —— 选了就要摆出来，哪怕那个会话还没内容。
 *
 * surfaces **按当前注册呈现**：读这个 profile 真正启用的套件
 * （`profiles/<profile>/package.json` 的 `dsh.profile.bundles`），
 * 每个套件 `dsh-suite.json` 里带 `config.mountPath` 的行就是一扇
 * 注册了的工作台（ppt / canvas / excel …认挂载路径，不认具体类型）。
 * profile 目录优先认 ABI 的 `os.profile.dir()`（内核从宿主 `profileContext` 归一的只读端口，
 * runProfile 必提供），`DSH_PROFILE` env 仅兜底——桌面宿主进程 env 不带它（只注入 shell 子进程）。
 * 注册表读不到时用台账补**候选**；
 * 成员资格最终由「此刻真的挂载在本进程」探活决定 —— 没挂载的一律不
 * 出现，一个活的都没有就一行都没有，主区露宿主自己的主题背景板。
 * 台账（`portal-ledger.json`）另用来补标题 / 最近使用时间。
 *
 * 会话产物页不再由这里列：浏览器半用通用链接拦截把 `/s/<会话id>/…` 链接开进舞台，
 * 地址本来就是聊天里的同源 markdown 链接，不需要服务端再枚举一份。
 *
 * 内置展示墙（空态选择器）：会话没绑定模式、又没有注册任何 idleDefault 套件时，
 * 不再露背景板，而是摆一扇内置的选择墙（`/__portal_hud__/wall/`，静态页在本包 wall/）。
 * 墙列出此刻注册的工作台类型，点选 → `POST /__portal_hud__/claim` 显式认领会话模式
 * （调 work-store 的 claimSessionMode，opts.explicit=true），舞台随后收墙、摆真实工作台。
 * 装了带 idleDefault 的套件时优先用它，内置墙自动退位。
 *
 * 边界：不开系统窗口、不记调用次数、本包自己不写任何文件；读侧只有 GET，唯一的写入口
 * 是 claim——它把「写会话模式锁」委托给 work-store 底座，本包不直接碰存储。
 */

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createPlugin, ownServer } from '@capyclaw/foundation/abi'
import { sessionState } from '@capyclaw/plugin-kit/store/session-state'

const PREFIX = '/__portal_hud__'
/** 内置展示墙页面挂载前缀（宿主半 serve 静态选择页）。 */
const WALL_PREFIX = `${PREFIX}/wall`
/** 本包目录：内置墙静态资源在 <包>/wall/ 下。 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOME = String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
/** 工作台探活结果缓存：`/state` 每 1.5s 轮询一次，不能每次都真打过去。 */
const SURFACE_TTL_MS = 15_000
const PROBE_TIMEOUT_MS = 1200
/** 内容旗标缓存比探活短：deck 是会话中途才建出来的，得快点认出来。 */
const CONTENT_TTL_MS = 3000

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/**
 * 界面台账：历史使用记录——补工作台标题 / 最近使用时间（排序线索），并作为**探活 gated**
 * 的候选补充源（见 surfaceRows 并集）：台账里卸载掉的套件探不通自然丢掉，不会画出来。
 * 老版本记的 `count` 丢掉。
 */
function readLedger() {
  const parsed = readJsonFile(path.join(HOME, 'portal-ledger.json'), null)
  const list = parsed && Array.isArray(parsed.ports) ? parsed.ports : []
  return {
    updatedAt: String((parsed && parsed.updatedAt) || ''),
    entries: list
      .map((one) => ({
        id: String((one && one.id) || ''),
        title: String((one && one.title) || ''),
        url: String((one && one.url) || ''),
        lastAt: String((one && one.lastAt) || ''),
      }))
      .filter((one) => one.id || one.url),
  }
}

/* 宿主源在 own-server 的 start({ os }) 时拿到；懒取是为了 `getOrigin()` 之后才可用。 */
let getOrigin = () => ''
/* 作品底座（work-store）同样懒取：它是核心基建，但本包不硬 inject——缺席就降级，
 * 主区选择退回「没有绑定模式」，露聊天窗，绝不因缺底座而报错或乱摆窗。 */
let getWorkStore = () => null
/* 运行时能力注册表（tool-host 描述符面）：工作台成员的**富化主源**，不是唯一来源。
 * 它在场时其 surface 投影（listSurfaces）参与候选并集；但混装世代/热重载会让部分活着的
 * 工作台不在注册表里，故 manifest 与台账（探活 gated）始终并入，见 surfaceRows。 */
let getToolHost = () => null
/* profile 目录（经 ABI 只读端口 `os.profile.dir()`，内核从宿主 profileContext 归一）。
 * 桌面宿主进程的 env 未必带 DSH_PROFILE——它只由 dsh-shell-env 注入到 shell 子进程，
 * 宿主自身读不到。故优先认这个端口，env 仅作兜底（CLI / 测试）。 */
let getProfileContext = () => null

/**
 * 这个会话绑定的主区模式（ppt / browser / canvas …），由 work-store 的会话模式锁给出。
 * 类型无关：只读 kind 这个不透明字符串，不认任何具体工作台。读不到（无底座 / 无绑定 /
 * 空 sid）一律返回 ''，客户端据此露聊天窗。每 sid 现算，不进 surfaceCache。
 */
function sessionMode(sid) {
  return sessionModeInfo(sid).kind
}

/** 同 sessionMode，但连显式认领标记一起读回：{kind, explicit}。
 * explicit=true = 用户在展示墙上点选的（而非工具首写懒认领），内容闸对它豁免。 */
function sessionModeInfo(sid) {
  const s = String(sid || '').trim()
  if (!s) return { kind: '', explicit: false }
  try {
    const ws = getWorkStore()
    if (ws && typeof ws.getSessionMode === 'function') {
      const m = ws.getSessionMode(s)
      return { kind: String((m && m.kind) || ''), explicit: !!(m && m.explicit) }
    }
  } catch {
    /* 底座抖动不该挡住主区：降级成「无绑定」。 */
  }
  return { kind: '', explicit: false }
}

function origin() {
  try {
    return String(getOrigin() || '').replace(/\/+$/, '')
  } catch {
    return ''
  }
}

/**
 * 把一条地址收敛成「宿主源下的相对路径」；不同源就返回空串。
 * 目录式入口统一补尾斜杠：少了它，页面里的 `./app-v*.js` 会解析到上一级。
 */
function sameOriginPath(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  const base = origin()
  try {
    const url = new URL(text, base || 'http://127.0.0.1')
    if (!base || url.origin !== base) return ''
    return url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`
  } catch {
    return ''
  }
}

/** 这个工作区此刻用的 profile 目录。优先认进程内 profileContext 服务的 dir
 * （runProfile 必提供；桌面宿主 env 不带 DSH_PROFILE），env 兜底（CLI / 测试）。拿不到 → 空。 */
function profileDir() {
  try {
    const dir = String((getProfileContext() || {}).dir || '').trim()
    if (dir) return dir
  } catch {
    /* 服务抖动退回 env 兜底 */
  }
  const profile = String(process.env.DSH_PROFILE || '').trim()
  if (!profile) return ''
  return path.join(HOME, 'profiles', profile)
}

/** 挂载路径 → 宿主源下的相对目录（补首尾斜杠）；写绝对 URL 时只认同源。 */
function mountToPath(mount) {
  const text = String(mount || '').trim()
  if (!text) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return sameOriginPath(text)
  const normalized = text.startsWith('/') ? text : `/${text}`
  return normalized.endsWith('/') ? normalized : `${normalized}/`
}

/**
 * 表面 slug 的唯一派生点（宿主半）：`ppt-workbench` → `ppt`。
 *
 * 客户端 `client.js` 的 `surfaceSlug()` 只在「行上缺 slug」的旧数据/台账上按同一条
 * 规则兜底；除此之外两边都不认识具体工作台类型——认的是这个不透明 slug
 * （约定见 docs/SURFACE-LIFECYCLE-STANDARD.md §6）。本函数是宿主里唯一的派生点，
 * 别再在调用点旁边另算一次。
 */
function surfaceSlugOf(id) {
  return String(id || '').replace(/-workbench$/i, '')
}

/**
 * 台账候选的挂载路径：同源 URL 直接收路径；URL 端口是记录时的旧端口（重启换端口后
 * 会过期）→ 按 id 推 `/capyclaw/<slug>/`（`ppt-workbench`→`ppt`）。最终通不通由探活裁决，
 * 所以推错的路径（chatbox / 别 profile 的残留）探不通自然丢掉。
 */
function ledgerPath(entry) {
  const direct = sameOriginPath(entry && entry.url)
  if (direct) return direct
  const slug = surfaceSlugOf(entry && entry.id)
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(slug)) return ''
  return `/capyclaw/${slug}/`
}

/**
 * 注册表 → 注册了的工作台候选（未探活）。
 *
 * `dsh.profile.bundles` 才是「此刻启用了哪些套件」；逐个套件读 `dsh-suite.json`，
 * 带 `config.mountPath` 的行就是一扇工作台。类型无关：ppt/canvas/excel 都走同一条路。
 * 读不到 profile / 没有带挂载路径的行 → 返回空（= 没注册，主区露背景板）。
 */
function readRegistration() {
  const dir = profileDir()
  if (!dir) return []
  const pkg = readJsonFile(path.join(dir, 'package.json'), null)
  const bundles =
    pkg && pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles)
      ? pkg.dsh.profile.bundles
      : []
  const out = []
  for (const bundle of bundles) {
    const name = String(bundle || '').trim()
    if (!name) continue
    const suite = readJsonFile(path.join(dir, 'node_modules', name, 'dsh-suite.json'), null)
    if (!suite || !Array.isArray(suite.rows)) continue
    for (const row of suite.rows) {
      const target = mountToPath(row && row.config && row.config.mountPath)
      if (!target) continue
      if (out.some((one) => one.path === target)) continue
      out.push({
        id: String((row && row.id) || '') || target,
        title: String((row && row.title) || ''),
        path: target,
        lastAt: '',
        /* 空态兜底标记：带它的工作台（展示墙）在会话没绑定模式时顶上。只认标记不认类型。 */
        idleDefault: !!(row && row.config && row.config.idleDefault),
      })
    }
  }
  return out
}

/** 探一次「这个相对路径在宿主源下还通不通」。
 *
 * 401/403 也算「通」：DSH 0.3 的 webServer 先按命名路由匹配、再做准入鉴权
 * （没命中的路径走 fallback → 404；准入拒绝带 `cache-control: no-store`）。
 * 宿主侧自探活不带渲染端凭据，启用凭据验证后只能看到 401——把它当「没挂载」，
 * 整面墙会被抽空。鉴权放不放行不影响「这个前缀此刻挂在本进程上」这个事实。 */
function probePath(pathname, timeoutMs = PROBE_TIMEOUT_MS) {
  const base = origin()
  if (!base || !pathname) return Promise.resolve(false)
  return new Promise((resolve) => {
    const req = http.get(`${base}${pathname}`, { timeout: timeoutMs }, (res) => {
      res.resume()
      const status = Number(res.statusCode)
      resolve((status >= 200 && status < 400) || status === 401 || status === 403)
    })
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.on('error', () => resolve(false))
  })
}

let probe = probePath
let surfaceCache = { at: 0, key: '', rows: [] }

/**
 * 读工作台自描述 `<path>__host__`，取出文档桥的挂载子路径（类型无关）。
 * `url` 是桥基址（如 `/capyclaw/ppt/api/desktop/works/ppt-bridge`）；剥掉挂载前缀
 * 得到子路径，内容探活拼在会话段后面。`url` 与入口同址（无桥）→ 子路径空。
 * 探不到 / 解析失败 → null（调用方按「无桥」处理，内容默认放行）。
 */
function describeWorkbench(pathname, timeoutMs = PROBE_TIMEOUT_MS) {
  const base = origin()
  if (!base || !pathname) return Promise.resolve(null)
  return new Promise((resolve) => {
    const req = http.get(`${base}${pathname}__host__`, { timeout: timeoutMs }, (res) => {
      const status = Number(res.statusCode)
      if (status < 200 || status >= 300) {
        res.resume()
        resolve(null)
        return
      }
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        text += chunk
        if (text.length > 64 * 1024) {
          req.destroy()
          resolve(null)
        }
      })
      res.on('end', () => {
        try {
          const body = JSON.parse(text)
          const mount = String(pathname).replace(/\/+$/, '')
          let bridgePath = ''
          const url = body && body.url ? new URL(String(body.url), base) : null
          if (url && url.origin === base && url.pathname.startsWith(mount)) {
            bridgePath = url.pathname.slice(mount.length)
            if (bridgePath && !bridgePath.startsWith('/')) bridgePath = `/${bridgePath}`
            if (bridgePath === '/') bridgePath = ''
          }
          resolve({ bridgePath })
        } catch {
          resolve(null)
        }
      })
    })
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
    req.on('error', () => resolve(null))
  })
}

let describeFn = describeWorkbench

/** 工作台行：成员资格=此刻真挂载在本进程（探活）；候选优先注册表，读不到注册用台账补。去重、按最近使用排序。 */
async function surfaceRows() {
  const ledgerById = new Map()
  for (const entry of readLedger().entries) if (entry.id) ledgerById.set(entry.id, entry)
  /* 成员资格 = 此刻真挂载在本进程（下面探活裁决）；候选取「注册表 ∪ manifest ∪ 台账」并集。
   * 注册表（tool-host 描述符面）是富化主源，但**不能**在它在场时短路掉 manifest/台账：
   * 混装世代里老工作台（rsp）根本不注册描述符，热重载后新表也只含重载过的套件，
   * 只认注册表会把活着的工作台静默丢掉（「墙上只剩 ppt」的根因）。并集后统一探活：
   * 没挂载的（卸载/别 profile 残留）探不通自然丢掉；挂着的无论哪源登记都上墙 →
   * 「要消失一起消失（宿主死、全探不通），要不消失一起不消失（活着都上墙)」。 */
  const toolHost = getToolHost()
  const registryLive = !!(toolHost && typeof toolHost.listSurfaces === 'function')
  const sources = []
  if (registryLive) sources.push(...toolHost.listSurfaces())
  sources.push(...readRegistration())
  for (const entry of readLedger().entries) {
    const target = ledgerPath(entry)
    if (target) sources.push({ id: entry.id || target, title: entry.title, path: target, lastAt: entry.lastAt || '' })
  }
  /* 同路径去重；idleDefault 跨源取或（manifest 才带空态兜底标记），标题/最近使用填缺。 */
  const byPath = new Map()
  for (const one of sources) {
    if (!one || !one.path) continue
    const prev = byPath.get(one.path)
    const enrich = ledgerById.get(one.id)
    const slug = surfaceSlugOf(one.id)
    byPath.set(one.path, {
      id: (prev && prev.id) || one.id || one.path,
      title: one.title || (prev && prev.title) || (enrich && enrich.title) || `${slug} 工作台`,
      path: one.path,
      lastAt: (enrich && enrich.lastAt) || one.lastAt || (prev && prev.lastAt) || '',
      idleDefault: !!one.idleDefault || !!(prev && prev.idleDefault),
    })
  }
  const candidates = [...byPath.values()]
  /* 最近用过的排前（台账 lastAt 仅作排序线索）；没记录的按注册顺序稳定排后。 */
  candidates.sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))
  const key = candidates.map((one) => one.path).join('|')
  if (key === surfaceCache.key && Date.now() - surfaceCache.at < SURFACE_TTL_MS) return surfaceCache.rows
  /* 成员资格取两个信号的或：静态入口 `/x/` 能开（200），**或**挂载自描述 `/x/__host__` 能答。
   * 只看静态入口时，「工作台真挂着、这一拍静态面读不到 / 还没起来」会把整面墙抽空——2026-12-11
   * 套件目录迁移后运行中的旧宿主就是这种形状（六个工作台 __host__ 全 200、静态入口全 404，
   * 主区连默认展示墙都没了）。两者都不通的（反注册 / 卸载 / 别 profile 残留）照旧下墙。
   *
   * 探测分两轮跑：第一轮并行探所有入口（健康宿主只花这一轮）；只有入口不通的才补探自描述，
   * 避免坏一整排时 Σ(timeout) 把 `/state` 拖过客户端的看门狗。 */
  const entryOk = await Promise.all(candidates.map((one) => probe(one.path)))
  const dark = candidates.filter((one, i) => !entryOk[i])
  const selfOk = new Set()
  if (dark.length) {
    const verdicts = await Promise.all(dark.map((one) => probe(`${one.path}__host__`)))
    dark.forEach((one, i) => { if (verdicts[i]) selfOk.add(one.path) })
  }
  const alive = candidates.filter((one, i) => entryOk[i] || selfOk.has(one.path))
  const rows = await Promise.all(
    alive.map(async (one) => {
      const desc = await describeFn(one.path)
      return Object.assign({}, one, { slug: surfaceSlugOf(one.id), bridgePath: (desc && desc.bridgePath) || '' })
    }),
  )
  surfaceCache = { at: Date.now(), key, rows }
  return rows
}

/**
 * 探一次「这个会话在这个工作台有没有内容」。读文档桥的**会话级** `/status`：
 * `<path>s/<sid><桥子路径>/status`（桥子路径来自 `__host__` 自描述，类型无关）。
 * 它走会话 dispatch，认的是地址里那个 sid；`/healthz` 不行（它在会话 dispatch
 * 之前就被处理，只会落到 active 会话）。无桥的工作台子路径为空，探不到 → 默认放行。
 * 返回解析出的 JSON；探不到 / 非 2xx / 解析失败 → null（调用方按「没法判定」处理）。
 */
function probeContent(pathname, timeoutMs = PROBE_TIMEOUT_MS) {
  const base = origin()
  if (!base || !pathname) return Promise.resolve(null)
  return new Promise((resolve) => {
    const req = http.get(`${base}${pathname}`, { timeout: timeoutMs }, (res) => {
      const status = Number(res.statusCode)
      if (status < 200 || status >= 300) {
        res.resume()
        resolve(null)
        return
      }
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        text += chunk
        if (text.length > 64 * 1024) {
          req.destroy()
          resolve(null)
        }
      })
      res.on('end', () => {
        try {
          resolve(JSON.parse(text))
        } catch {
          resolve(null)
        }
      })
    })
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
    req.on('error', () => resolve(null))
  })
}

let probeContentFn = probeContent

/**
 * 内容旗标：文档桥报 `has_deck`（ppt）或 `has_content` 就认它；报不出 → 默认放行。
 * 默认放行是为了不装文档桥的工作台（browser / canvas）不被误判成「没内容」而永不自动摆。
 */
function contentFlag(body) {
  if (!body || typeof body !== 'object') return true
  if (typeof body.has_deck === 'boolean') return body.has_deck
  if (typeof body.has_content === 'boolean') return body.has_content
  return true
}

const contentCache = new Map()

async function surfaceContent(row, sid) {
  const key = `${row.path}|${sid}`
  const hit = contentCache.get(key)
  if (hit && Date.now() - hit.at < CONTENT_TTL_MS) return hit.hasContent
  const url = `${row.path}s/${encodeURIComponent(sid)}${row.bridgePath || ''}/status`
  const hasContent = contentFlag(await probeContentFn(url))
  contentCache.set(key, { at: Date.now(), hasContent })
  if (contentCache.size > 240) {
    for (const [k, v] of contentCache) if (Date.now() - v.at > CONTENT_TTL_MS) contentCache.delete(k)
  }
  return hasContent
}

/** 给每行挂 `hasContent`（按会话）。没给会话 → 一律放行（旧行为）。
 * modeInfo（{kind, explicit}）给出显式认领时，被选种类那一行豁免内容闸：
 * 用户在展示墙上点了它，哪怕这个会话还没内容也要摆出来（hasContent=true，不探）。 */
async function withContent(rows, sid, modeInfo) {
  const session = String(sid || '').trim()
  if (!session) return rows.map((row) => Object.assign({}, row, { hasContent: true }))
  const exemptKind = modeInfo && modeInfo.explicit ? String(modeInfo.kind || '') : ''
  const out = []
  for (const row of rows) {
    const exempt = !!exemptKind && String(row.slug || '') === exemptKind
    out.push(Object.assign({}, row, { hasContent: exempt ? true : await surfaceContent(row, session) }))
  }
  return out
}

/** 内置空态展示墙行：类型无关的占位选择器。idleDefault=true 让客户端空态兜底摆它；
 * builtin=true 标明它是宿主半自带（非注册套件），hasContent 恒真（自己的页，不探活）。
 * slug='wall'：墙页面与客户端都按它把墙自己滤掉。 */
function builtinWallRow() {
  return {
    id: 'wall-builtin',
    title: '选择要做什么',
    path: `${WALL_PREFIX}/`,
    slug: 'wall',
    idleDefault: true,
    builtin: true,
    bridgePath: '',
    lastAt: '',
    hasContent: true,
  }
}

/** 读内置墙静态资源（小文件，每次现读，改完刷新即生效，不做模块级缓存）。读不到 → null。 */
function wallAsset(name) {
  try {
    return fs.readFileSync(path.join(HERE, 'wall', name), 'utf8')
  } catch {
    return null
  }
}

/**
 * serve 内置墙页面（前缀路由）。舞台把会话写在地址里：`/__portal_hud__/wall/s/<sid>/`，
 * 相对资源随之变成 `…/s/<sid>/app.js`。这里不依赖 service-host 剥会话段（本包直接挂
 * webServer），自己把 `/s/<sid>` 摘掉再映射到 wall/ 下的静态文件。
 */
function handleWall(req, res) {
  const method = String(req.method || '').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return send(res, 405, { ok: false, error: '只接受 GET' })
  let pathname = '/'
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname
  } catch {
    pathname = '/'
  }
  let rel = pathname.startsWith(WALL_PREFIX) ? pathname.slice(WALL_PREFIX.length) : pathname
  rel = rel.replace(/\/s\/[A-Za-z0-9][A-Za-z0-9._~-]{0,127}(?=\/|$)/, '')
  if (rel === '' || rel === '/') rel = '/index.html'
  const types = {
    '/index.html': 'text/html; charset=utf-8',
    '/app.js': 'text/javascript; charset=utf-8',
    '/style.css': 'text/css; charset=utf-8',
  }
  const type = types[rel]
  if (!type) return send(res, 404, { ok: false, error: 'not found' })
  const body = wallAsset(rel.slice(1))
  if (body == null) return send(res, 503, { ok: false, error: 'wall asset missing' })
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) })
  res.end(method === 'HEAD' ? '' : body)
}

/** 收请求体（限长，防滥用）。 */
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let text = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      text += chunk
      if (text.length > limit) {
        req.destroy()
        reject(new Error('body too large'))
      }
    })
    req.on('end', () => resolve(text))
    req.on('error', reject)
  })
}

/**
 * 展示墙点选 → 显式认领会话模式。这是本包唯一的写入口，且只把写委托给 work-store：
 * 校验 kind 是此刻注册的工作台 slug（不认未注册的、不认墙自己），再调
 * claimSessionMode(sid, kind, 'portal-hud', {explicit:true})。底座缺席 → skipped 降级。
 * 已固化为别的种类 → ok:false + lockedTo（墙页面据此提示「请新开会话」）。
 */
async function handleClaim(req, res) {
  const method = String(req.method || '').toUpperCase()
  if (method !== 'POST') return send(res, 405, { ok: false, error: '只接受 POST' })
  let body = {}
  try {
    body = JSON.parse((await readBody(req)) || '{}')
  } catch {
    return send(res, 400, { ok: false, error: '请求体不是合法 JSON' })
  }
  const sid = String((body && body.sid) || '').trim()
  const kind = String((body && body.kind) || '').trim()
  if (!sid || !kind) return send(res, 400, { ok: false, error: '需要 sid 和 kind' })
  if (kind === 'wall') return send(res, 400, { ok: false, error: '不能认领展示墙自身' })
  let rows = []
  try {
    rows = await surfaceRows()
  } catch {
    rows = []
  }
  if (!rows.some((r) => String((r && r.slug) || '') === kind)) {
    return send(res, 400, { ok: false, error: `未注册的工作台类型：${kind}` })
  }
  const ws = getWorkStore()
  if (!ws || typeof ws.claimSessionMode !== 'function') return send(res, 200, { ok: true, kind, skipped: true })
  let result
  try {
    result = ws.claimSessionMode(sid, kind, 'portal-hud', { explicit: true })
  } catch (error) {
    return send(res, 500, { ok: false, error: String((error && error.message) || error) })
  }
  if (result && result.ok) {
    return send(res, 200, { ok: true, kind, fresh: !!result.fresh, skipped: !!result.skipped, explicit: !!result.explicit })
  }
  return send(res, 200, { ok: false, kind, lockedTo: (result && result.lockedTo) || '', error: '本会话已固化为其他类型' })
}

function send(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function handleState(req, res) {
  const method = String(req.method || '').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return send(res, 405, { ok: false, error: '只接受 GET' })
  try {
    let sid = ''
    try {
      sid = String(new URL(req.url || '/', origin() || 'http://127.0.0.1').searchParams.get('sid') || '').trim()
    } catch {
      sid = ''
    }
    /* 会话绑定的主区模式：选择由它驱动（见客户端 defaultSurfaceRow），不由「装了哪些
     * 工作台 + 谁最近用过」驱动。mode 每 sid 现算，与 surfaces 的成员/排序解耦。
     * modeExplicit=显式认领（展示墙点选）：被选种类豁免内容闸（withContent）。 */
    const modeInfo = sessionModeInfo(sid)
    const surfaces = await withContent(await surfaceRows(), sid, modeInfo)
    /* 内置空态墙：**恒在**——哪怕这一拍一个工作台都没探到（宿主刚起、套件目录搬家、
     * 探活全线下、profile 里还没装 app），主区也要有这扇入口和它的自动重试，不能露空白。
     * 装了自己的 idleDefault 套件就优先它，内置墙退位。
     * 注意：mode 已认领后也保留这行——客户端「模式让位」要靠它在 surfaces 里认回
     * 摆着的墙（idleDefault）才能收掉；抽掉它墙就收不掉了。 */
    if (!surfaces.some((r) => r && r.idleDefault)) surfaces.push(builtinWallRow())
    /* 把探内容用的 sid 原样回给客户端：它只认「为当前会话探过的那份」，
     * 换会话后旧数据先别动窗（见客户端内容闸 effect）。 */
    send(res, 200, { ok: true, sid, mode: modeInfo.kind, modeExplicit: modeInfo.explicit, surfaces })
  } catch (error) {
    /* 读盘出错就如实说，别伪装成「还没有界面」。 */
    send(res, 503, { ok: false, error: String((error && error.message) || error), surfaces: [] })
  }
}

/**
 * 0.3 接线（2026-12-13）：不再 `inject: ['webServer']`、不再自己 register。
 * 唯一前缀挂载交给 @capyclaw/foundation 的 own-server 适配器（webServer 本体只在
 * 宿主内核里，插件拿不到）；本包只给 handler(req,res) + start/stop。
 * `os.web.origin()` 是插件可读的宿主源，register 本体不下放——这正是 0.3 的契约。
 *
 * 宿主服务同样只经 ABI 的只读端口：`os.profile.dir()`（profile 目录）与
 * `os.surfaces.list()`（此刻挂载的工作台描述符），由内核从宿主 profileContext /
 * toolHost 归一；两端口缺席时 requires 先在装配期拦下，本包不做服务探测。
 */
function bindOrigin(next) {
  getOrigin = typeof next === 'function' ? next : () => ''
}

let installedDiagnostics = null

/** 把 ABI 只读端口接到本包的读取函数上。
 * `ports.os` 来自 own-server 的 start({ os })；`ports.effect` 只给测试模拟卸载。 */
function activate(ports = {}) {
  const osPorts = ports && typeof ports === 'object' ? ports.os : null
  getWorkStore = () => sessionState()
  getToolHost = () => (osPorts && osPorts.surfaces && typeof osPorts.surfaces.list === 'function'
    ? { listSurfaces: () => osPorts.surfaces.list() }
    : null)
  getProfileContext = () => (osPorts && osPorts.profile && typeof osPorts.profile.dir === 'function'
    ? { dir: osPorts.profile.dir() }
    : null)
  /* 诊断出口：控制台里 `__DSH_PORTAL_HUD__` 能看到宿主半当前读到的行。
   * 捕获成常量，卸载时按身份归还（只删自己装的那份，二次装载的新实例不误删）。 */
  const diagnostics = {
    prefix: PREFIX,
    origin: () => origin(),
    profile: () => profileDir(),
    registration: () => readRegistration(),
    ledger: path.join(HOME, 'portal-ledger.json'),
    surfaces: () => surfaceRows(),
    mode: (sid) => sessionMode(sid),
  }
  installedDiagnostics = diagnostics
  globalThis.__DSH_PORTAL_HUD__ = diagnostics
  if (ports && typeof ports.effect === 'function') {
    ports.effect(() => () => {
      try {
        if (globalThis.__DSH_PORTAL_HUD__ === diagnostics) delete globalThis.__DSH_PORTAL_HUD__
      } catch {
        /* 忽略 */
      }
    })
  }
}

/** 服务卸载时归还诊断出口；identity 校验与 effect 分支一致。 */
function deactivate() {
  try {
    if (installedDiagnostics && globalThis.__DSH_PORTAL_HUD__ === installedDiagnostics) {
      delete globalThis.__DSH_PORTAL_HUD__
    }
  } catch {
    /* 忽略 */
  }
  installedDiagnostics = null
}

/** 单前缀分发：own-server 挂在 `/__portal_hud__`，handler 收到**完整** req.url，
 * 所以 state / claim / wall 三条路径在这里按 pathname 分派（前缀常量不改，客户端同源硬编码）。 */
function route(req, res) {
  let pathname = '/'
  try {
    pathname = new URL(String(req.url || '/'), 'http://127.0.0.1').pathname
  } catch {
    pathname = '/'
  }
  const exact = pathname.replace(/\/+$/, '')
  if (exact === `${PREFIX}/state`) return handleState(req, res)
  if (exact === `${PREFIX}/claim`) return handleClaim(req, res)
  if (pathname === WALL_PREFIX || pathname.startsWith(`${WALL_PREFIX}/`)) return handleWall(req, res)
  return send(res, 404, { ok: false, error: 'not found' })
}

/* 插件名必须与浏览器半 `@capyclaw/portal-hud` 区分开：0.3 的 ABI 按 name 查重
 * （E_DUP_PLUGIN「插件 portal-hud 已挂载」），两半同名会让宿主半永远挂不上。
 * 这是 2026-12-13 主区 404 的第二个根因（第一个是包在解析链上找不到）。 */
const plugin = createPlugin({
  name: 'capyclaw-portal-hud-host',
  requires: ['os.web@^1.0.0', 'os.profile@^1.0.0', 'os.surfaces@^1.0.0'],
  implements: [
    ownServer({
      id: 'capyclaw-portal-hud',
      mounts: [{ path: PREFIX, handler: route }],
      start({ os }) {
        activate({ os })
        bindOrigin(() => {
          try {
            return String((os && os.web && typeof os.web.origin === 'function' && os.web.origin()) || '')
          } catch {
            return ''
          }
        })
      },
      stop() {
        deactivate()
        bindOrigin(null)
      },
    }),
  ],
}, import.meta.url)

export const { name, inject, spec } = plugin

export function apply(ctx, config) {
  /* 不在这里碰宿主服务：两个只读端口由 own-server 的 start({ os }) 注入。 */
  return plugin.apply(ctx, config)
}

/* 测试用：探活可以注入（真探活只认宿主源）。 */
export const __hudInternals = {
  PREFIX,
  route,
  bindOrigin,
  activate,
  deactivate,
  readLedger,
  profileDir,
  mountToPath,
  ledgerPath,
  readRegistration,
  sameOriginPath,
  probePath,
  describeWorkbench,
  surfaceRows,
  setProbe(next) {
    probe = typeof next === 'function' ? next : probePath
    surfaceCache = { at: 0, key: '', rows: [] }
  },
  setDescribe(next) {
    describeFn = typeof next === 'function' ? next : describeWorkbench
    surfaceCache = { at: 0, key: '', rows: [] }
  },
  resetCache() {
    surfaceCache = { at: 0, key: '', rows: [] }
  },
  /* 内容闸：探会话级 /status、把 has_deck 归一成 hasContent。测试可注入探内容函数。 */
  probeContent,
  contentFlag,
  withContent,
  setContentProbe(next) {
    probeContentFn = typeof next === 'function' ? next : probeContent
    contentCache.clear()
  },
  resetContentCache() {
    contentCache.clear()
  },
  /* 会话模式锁：测试可注入底座（或直接 setWorkStore）。mode 不缓存，无需重置。 */
  sessionMode,
  sessionModeInfo,
  setWorkStore(next) {
    getWorkStore = typeof next === 'function' ? next : () => next || null
  },
  /* 注册表注入：测试给 fake toolHost（带 listSurfaces）其 surface 投影并入候选；null 时仅 manifest∪台账。 */
  setToolHost(next) {
    getToolHost = typeof next === 'function' ? next : () => next || null
    surfaceCache = { at: 0, key: '', rows: [] }
  },
  /* profileContext 注入：测试给 fake {name,dir}；null 时 profileDir 退回 DSH_PROFILE env。 */
  setProfileContext(next) {
    getProfileContext = typeof next === 'function' ? next : () => next || null
  },
  /* 内置展示墙：空态行 + 页面 serve + 显式认领。测试可直接调 handler（伪造 req/res）。 */
  WALL_PREFIX,
  builtinWallRow,
  handleState,
  handleWall,
  handleClaim,
}
