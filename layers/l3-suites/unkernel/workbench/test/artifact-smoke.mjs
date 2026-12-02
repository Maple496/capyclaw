/**
 * 产物级端到端冒烟（真内核）：直接从拼装产物 artifacts/suites/unkernel/package 里加载
 * 已经自包含的 workbench / tool-host / service-host，走真 unkernel 内核跑一遍完整链路。
 *
 *   node layers/l3-suites/unkernel/workbench/test/artifact-smoke.mjs
 *
 * 与单元测试的区别：这里不 import 源码，import 的是产物里的 vendored 副本 —— 用来证明
 * 「拼装出来的包自己就能跑」（尤其 unkernel 是否被正确 vendor、import('unkernel') 在哪解析）。
 *
 * 契约：工具面只有 linux_term_exec，执行入口只有终端（/api/term/*）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../../../../..')
const ARTIFACT = path.join(REPO_ROOT, 'artifacts/suites/unkernel/package')
const MEMBER = path.join(ARTIFACT, 'node_modules/@capyclaw/unkernel-workbench')

const results = []
function check(name, fn) {
  return (async () => {
    const started = Date.now()
    try {
      await fn()
      results.push({ name, ok: true, ms: Date.now() - started })
      console.log(`  ✔ ${name} (${Date.now() - started}ms)`)
    } catch (error) {
      results.push({ name, ok: false, ms: Date.now() - started, error: error?.message || String(error) })
      console.log(`  ✘ ${name}: ${error?.message || error}`)
      throw error
    }
  })()
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

/** 离线复用仓库里的 Alpine 镜像缓存（有就用，没有就让 SDK 自己下载）。 */
function resolveCacheDir() {
  if (process.env.UNKERNEL_CACHE_DIR) return process.env.UNKERNEL_CACHE_DIR
  const spike = path.join(REPO_ROOT, '.spike-unkernel/.cache')
  return fs.existsSync(spike) ? spike : ''
}

const importArtifact = (relative) => import(pathToFileURL(path.join(ARTIFACT, relative)).href)

const mod = (name) => path.join(ARTIFACT, 'node_modules', name, 'package.json')

async function main() {
  console.log(`产物：${ARTIFACT}`)
  assert(fs.existsSync(MEMBER), `产物缺少成员：${MEMBER}`)
  assert(fs.existsSync(mod('unkernel')), '产物没有 vendor unkernel')

  const { createToolHost } = await importArtifact('node_modules/@capyclaw/tool-host/src/index.mjs')
  const { createServiceHost } = await importArtifact('node_modules/@capyclaw/service-host/src/index.mjs')
  const { validateCapabilityDescriptor } = await importArtifact('node_modules/@capyclaw/suite-kit/src/capability.mjs')
  const { createLinuxWorkbench } = await importArtifact('node_modules/@capyclaw/unkernel-workbench/lib/workbench.mjs')
  const { LINUX_CONTRACT_VERSION } = await importArtifact('node_modules/@capyclaw/unkernel-workbench/lib/descriptors.mjs')

  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unkernel-artifact-'))
  const dataDir = path.join(hostDir, 'data')
  const cacheDir = resolveCacheDir()
  const toolHost = createToolHost({})
  const serviceHost = createServiceHost({})

  const wb = createLinuxWorkbench({
    toolHost,
    serviceHost,
    config: { mountPath: '/capyclaw/linux', dataDir, version: '0.2.0', ...(cacheDir ? { distroCacheDir: cacheDir } : {}) },
    dataDir,
  })

  const listener = await wb.app.listen({ port: 0, hostDir })
  const published = await wb.publishDescriptors(listener.url, { validate: validateCapabilityDescriptor })

  const call = async (name, args = {}) => {
    const raw = await wb.registry.TOOL_IMPL[name](args)
    const text = raw?.content?.[0]?.text ?? ''
    let json = null
    try { json = JSON.parse(text) } catch { /* 文本结果 */ }
    return { raw, text, json, isError: !!raw?.isError }
  }
  const get = async (p) => {
    const response = await fetch(`${listener.url}${p}`)
    const text = await response.text()
    let body = null
    try { body = JSON.parse(text) } catch { /* 非 JSON */ }
    return { status: response.status, body, text }
  }
  const post = async (p, payload) => {
    const response = await fetch(`${listener.url}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const text = await response.text()
    let body = null
    try { body = JSON.parse(text) } catch { /* 非 JSON */ }
    return { status: response.status, body, text }
  }

  try {
    await check('产物可以 import，契约版本 / 描述符已注册', async () => {
      assert(LINUX_CONTRACT_VERSION === '0.2.0', `契约版本 ${LINUX_CONTRACT_VERSION}`)
      assert(published.length === 1, `注册描述符 ${published.length} 条`)
      assert(wb.registry.TOOLS.length === 1, `工具 ${wb.registry.TOOLS.length} 个`)
      assert(wb.registry.TOOLS[0].name === 'linux_term_exec', `工具名 ${wb.registry.TOOLS[0].name}`)
      assert(wb.registry.ROUTING?.title, '缺少路由卡')
    })

    await check('GET /api/status：宿主运行时 + JSPI 自检', async () => {
      const res = await get('/api/status')
      assert(res.status === 200, `HTTP ${res.status}: ${res.text.slice(0, 200)}`)
      assert(res.body.ok === true, `自检未通过：${JSON.stringify(res.body.support)}`)
      assert(res.body.support.jspi === true, 'JSPI 不可用')
      assert(res.body.support.memory64 === true, 'memory64 不可用')
      console.log(`      runtime node=${res.body.runtime.node} electron=${res.body.runtime.electron || '-'} arch=${res.body.runtime.arch}`)
    })

    await check('linux_term_exec：终端里跑真 Linux 命令（自动起内核）', async () => {
      const res = await call('linux_term_exec', { command: 'uname -a; id -un' })
      assert(!res.isError, `工具报错：${res.text.slice(0, 300)}`)
      assert(res.json.exitCode === 0, `退出码 ${res.json.exitCode}：${res.text.slice(0, 300)}`)
      assert(/Linux/.test(res.json.output), `output=${JSON.stringify(res.json.output)}`)
      assert(/aarch64/.test(res.json.output), 'CPU 架构不是 aarch64')
      assert(/^root$/m.test(res.json.output), '默认不是 root')
      assert(!/__BEGIN|__DONE|printf/.test(res.json.output), '哨兵/回显污染了输出')
      console.log(`      ${res.json.output.trim().split('\n')[0]}`)
    })

    await check('linux_term_exec：终端是持久的（cd/变量跨命令保留）', async () => {
      const first = await call('linux_term_exec', { command: 'cd /work && export MARK=artifact-ok && echo set' })
      assert(!first.isError, first.text.slice(0, 300))
      const second = await call('linux_term_exec', { command: 'pwd; echo $MARK' })
      assert(/\/work/.test(second.json.output), `cwd 没保留：${JSON.stringify(second.json.output)}`)
      assert(/artifact-ok/.test(second.json.output), `变量没保留：${JSON.stringify(second.json.output)}`)
    })

    await check('linux_term_exec：非零退出码如实返回', async () => {
      // 注意：不能直接写 `exit 3`——那会结束这块持久终端的 shell 本身。
      const res = await call('linux_term_exec', { command: "sh -c 'echo boom 1>&2; exit 3'" })
      assert(!res.isError, '工具本身不该报错（命令失败是结果，不是异常）')
      assert(res.json.exitCode === 3, `退出码 ${res.json.exitCode}`)
      assert(/boom/.test(res.json.output), `stderr 丢失：${JSON.stringify(res.json.output)}`)
    })

    await check('linux_term_exec：shell 被 exit 掉后自动重开终端', async () => {
      const ended = await call('linux_term_exec', { command: 'exit', timeoutMs: 3000 })
      assert(ended.json.timedOut === true, 'exit 后不该再等到哨兵')
      const next = await call('linux_term_exec', { command: 'echo alive-again' })
      assert(!next.isError, `重开失败：${next.text.slice(0, 300)}`)
      assert(/alive-again/.test(next.json.output), JSON.stringify(next.json.output))
    })

    await check('HTTP 终端：/api/term/input 写入 + /api/term/buffer 读回', async () => {
      const opened = await post('/api/term/open', { name: 'default', cols: 80, rows: 24 })
      assert(opened.status === 200, `open HTTP ${opened.status}: ${opened.text.slice(0, 200)}`)
      const typed = await post('/api/term/input', { name: 'default', data: 'echo browser-path-ok\n' })
      assert(typed.status === 200, `input HTTP ${typed.status}: ${typed.text.slice(0, 200)}`)
      let seen = false
      const deadline = Date.now() + 8000
      while (Date.now() < deadline && !seen) {
        const buf = await get('/api/term/buffer?name=default&since=0')
        const text = Buffer.from(buf.body?.b64 || '', 'base64').toString('utf8')
        if (/browser-path-ok/.test(text)) seen = true
        else await new Promise((resolve) => setTimeout(resolve, 100))
      }
      assert(seen, '缓冲区里没有页面输入的回显')
    })

    await check('执行入口只有一个：/api/exec 与 /api/stop 返回 404', async () => {
      for (const route of ['/api/exec', '/api/stop']) {
        const res = await post(route, { command: 'echo x' })
        assert(res.status === 404, `${route} 返回 ${res.status}（应该是 404）`)
      }
    })

    await check('冗余只读面已删：/api/limits 与 /api/files 返回 404', async () => {
      for (const route of ['/api/limits', '/api/files']) {
        const res = await get(route)
        assert(res.status === 404, `${route} 返回 ${res.status}（应该是 404）`)
      }
    })

    await check('/mcp tools/list 只暴露 linux_term_exec', async () => {
      const mcp = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      assert(mcp.status === 200, `MCP HTTP ${mcp.status}`)
      const names = (mcp.body.result?.tools || []).map((tool) => tool.name)
      assert(names.length === 1, `MCP 工具数 ${names.length}: ${names.join(',')}`)
      assert(names[0] === 'linux_term_exec', `MCP 工具名 ${names[0]}`)
    })

    await check('UI 可访问；surface 由 workbench@1 适配器装配（业务 app 不自挂）', async () => {
      const index = await get('/')
      assert(index.status === 200 && /<html/i.test(index.text), `UI HTTP ${index.status}`)
      const surface = await get('/api/surface')
      assert(surface.status === 404, `业务 app 不应自挂 /api/surface（HTTP ${surface.status}）`)
    })
  } finally {
    await wb.close().catch(() => {})
    fs.rmSync(hostDir, { recursive: true, force: true })
  }

  const failed = results.filter((item) => !item.ok)
  console.log(`\n产物级冒烟：${results.length - failed.length}/${results.length} 通过`)
  if (failed.length) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
