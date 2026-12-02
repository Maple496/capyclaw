/**
 * 单通道 e2e 回归：产物进公共文件夹 → 派发的子会话取用 → 变成邮件附件。
 *
 * 这条链路上「字节怎么走」只允许一条实现：先 `file_put` 入库拿到 `@file/<id>`，
 * 再把引用交给下游工具，由文件中心物化成真实路径。历史上有三份服务解析各写各的，
 * 结果正是这条链在真实宿主上断掉（`fileCenter:false` → `@file` 一进 mail_compose 就抛
 * 「fileCenter 服务不可用」），而每个包的单测都是绿的——它们各自的 mock ctx 都比
 * 桌面宿主的真实形状更宽松。
 *
 * 所以这个用例的第一件事，是把桌面宿主的 ctx 形状**如实**摆出来：
 *
 *   ctx.get('fileCenter')      → undefined（Cordis 只认 inject 声明过的服务）
 *   ctx.reflect.get('fileCenter') → 抛 `cannot get property "fileCenter" without inject`
 *   ctx.fileCenter             → 抛（Proxy 上属性访问未 inject 的服务直接炸）
 *   真身                        → 另一个隔离层的 store 里（root.store 的 Symbol 键下）
 *
 * 然后同一份 ctx 依次喂给三段：基石层 `getService` → 套件 `resolveFiles` →
 * mail 的 `@file` 物化。任何一段退回自写解析，这条用例都会红。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { getService } from '@capyclaw/foundation/service'
import { safeGet, resolveFiles } from '@capyclaw/suite-kit/host'

import { isFileRef, resolveAttachmentPaths } from '../../layers/l3-suites/mail/workbench/lib/assets.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 文件中心的替身：只实现调用方真正用到的那几个方法。 */
function fakeFileCenter() {
  const materialized = []
  return {
    materialized,
    put: async () => ({ fileId: 'f_stub' }),
    get: () => null,
    list: () => [],
    materialize(ref) {
      const fileId = String(ref).replace(/^@file\//, '')
      const file = path.join(os.tmpdir(), 'dsh-e2e-materialized', `${fileId}.pptx`)
      materialized.push({ ref, fileId, path: file })
      return { path: file, fileId }
    },
  }
}

/**
 * 桌面宿主的 ctx 形状。`services` 是要「跨隔离」暴露的服务，模拟 Cordis 的 store：
 * 键是 Symbol，值是 `{ name, value }`（foundation 的 findServiceByStore 就按这个形状扫）。
 */
function desktopCtx(services = {}) {
  const store = {}
  for (const [name, value] of Object.entries(services)) store[Symbol(`isolation:${name}`)] = { name, value }
  return {
    root: { store },
    children: [],
    // Cordis：只认 inject 声明，未 inject 的一律 undefined
    get: () => undefined,
    // Cordis：权威读法，但桌面宿主里对未 inject 的服务会抛
    reflect: {
      get(name) {
        throw new Error(`cannot get property "${name}" without inject`)
      },
    },
    // 属性访问同样会抛（Proxy 的 has/getOwnPropertyDescriptor 陷阱）
    get fileCenter() {
      throw new Error('cannot get property "fileCenter" without inject')
    },
  }
}

/* ---------- 第 0 段：文件中心的替身本身要像真的 ---------- */

test('替身自检：@file 引用格式与 mail 的判定一致', () => {
  assert.equal(isFileRef('@file/f_mwy6di8ycc22347b'), true)
  assert.equal(isFileRef('C:/tmp/a.pptx'), false)
})

/* ---------- 第 1 段：基石层解析 ---------- */

test('getService：桌面宿主形状下，跨隔离拿到 fileCenter', () => {
  const fileCenter = fakeFileCenter()
  const ctx = desktopCtx({ fileCenter })

  assert.equal(ctx.get('fileCenter'), undefined, '前提：ctx.get 取不到未 inject 的服务')
  assert.throws(() => ctx.reflect.get('fileCenter'), /without inject/, '前提：reflect.get 会抛')
  assert.throws(() => ctx.fileCenter, /without inject/, '前提：属性访问会抛')

  assert.equal(getService(ctx, 'fileCenter'), fileCenter, '唯一解析必须扫 root.store 才拿得到')
  assert.equal(getService(ctx, 'not-there'), undefined, '缺席返回 undefined，绝不抛')
  assert.equal(getService(null, 'fileCenter'), undefined)
})

test('safeGet 是薄委托：同一个 ctx 必须给出同一个答案', () => {
  const fileCenter = fakeFileCenter()
  const ctx = desktopCtx({ fileCenter })
  // 这条断言挡的是「套件又自己写一份 reflect.get ?? ctx[name]」——那种实现在这里返回 undefined
  assert.equal(safeGet(ctx, 'fileCenter'), fileCenter)
})

/* ---------- 第 2 段：套件的统一判定点 ---------- */

test('resolveFiles：os.files 优先，回退服务名，两者都按跨隔离取', () => {
  const fileCenter = fakeFileCenter()

  // 能力面在场（内核已宣告 os.files）→ 直接用
  assert.equal(resolveFiles(desktopCtx({ os: { files: fileCenter } })), fileCenter)
  // 能力面缺席 → 回退按服务名取，仍要跨隔离成功
  assert.equal(resolveFiles(desktopCtx({ fileCenter })), fileCenter)
  // 都没有 → null（消费者按降级走，不抛）
  assert.equal(resolveFiles(desktopCtx({})), null)
})

/* ---------- 第 3 段：端到端 ---------- */

test('e2e：@file 引用在发送前被物化成真实路径（ppt 出稿 → 公共文件夹 → 邮件附件）', async () => {
  const fileCenter = fakeFileCenter()
  const ctx = desktopCtx({ fileCenter, os: { files: fileCenter } })

  // 父会话的做法：产物入库拿到引用，只把引用交给下游（子会话/prompt）
  const ref = '@file/f_mwy6di8ycc22347b'

  // 下游会话的做法：按同一套规则解析出服务，再交给自己那份工具实现
  const resolved = resolveFiles(ctx)
  assert.equal(resolved, fileCenter, '下游必须解析到同一个文件中心实例')

  const paths = await resolveAttachmentPaths(resolved, [ref, 'C:/tmp/local-file.pdf'])

  assert.equal(paths.length, 2)
  assert.equal(paths[0], fileCenter.materialized[0].path, '@file 必须换成本机路径')
  assert.equal(paths[1], 'C:/tmp/local-file.pdf', '本机路径原样透传，不走文件中心')
  assert.equal(fileCenter.materialized.length, 1)
})

test('e2e：文件中心缺席时报 bad_input，而不是静默把附件丢掉', async () => {
  const ctx = desktopCtx({}) // 没有 file-center
  assert.equal(resolveFiles(ctx), null)

  await assert.rejects(
    () => resolveAttachmentPaths(resolveFiles(ctx), ['@file/f_mwy6di8ycc22347b']),
    (error) => {
      assert.equal(error.code, 'bad_input')
      assert.match(error.message, /文件中心引用/)
      return true
    },
    '用户以为带上了附件、实际没带，是最坏的结果——必须显式报错',
  )
})

/* ---------- 产物守门：运行态加载的那份也必须是这条实现 ---------- */

test('产物守门：每个套件 vendor 进去的 foundation 都导出 ./service 且带 store 扫描', () => {
  const suitesDir = path.join(ROOT, 'artifacts/suites')
  const suites = fs.readdirSync(suitesDir).filter((name) => {
    return fs.existsSync(path.join(suitesDir, name, 'package', 'assemble.json'))
  })
  assert.ok(suites.length >= 8, `应当至少 8 个套件，实得 ${suites.length}`)

  for (const suite of suites) {
    const pkgDir = path.join(suitesDir, suite, 'package', 'node_modules', '@capyclaw')
    const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'foundation', 'package.json'), 'utf8'))
    assert.ok(manifest.exports['./service'], `${suite}: foundation 必须导出 ./service`)
    const code = fs.readFileSync(path.join(pkgDir, 'foundation', 'lib', 'ctx-service.mjs'), 'utf8')
    assert.match(code, /findServiceByStore/, `${suite}: 必须是带跨隔离扫描的那份实现`)

    // 有 suite-kit 的套件，safeGet 只能是委托
    const kitPath = path.join(pkgDir, 'suite-kit', 'src', 'host.mjs')
    if (fs.existsSync(kitPath)) {
      const kit = fs.readFileSync(kitPath, 'utf8')
      assert.match(kit, /export function safeGet\(ctx, serviceName\) \{\s*return getService/, `${suite}: safeGet 必须是薄委托`)
      assert.match(kit, /export function resolveFiles/, `${suite}: 必须导出 resolveFiles`)
    }
  }
})