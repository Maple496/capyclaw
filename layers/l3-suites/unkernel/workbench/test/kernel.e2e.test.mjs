/**
 * 真内核端到端测试（默认跳过）：走真 unkernel SDK，boot 一台 Alpine、在交互式终端里跑命令、
 * 验证 /work 持久与干净停机。
 *
 *   UNKERNEL_E2E=1 node --test layers/l3-suites/unkernel/workbench/test/kernel.e2e.test.mjs
 *
 * 镜像缓存：UNKERNEL_CACHE_DIR 指到含 v<版本>/alpine.erofs 的目录即可离线；
 * 没设时若仓库里存在 .spike-unkernel/.cache（开发机），自动拷到临时目录复用，避免重复下载。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createKernelPool } from '../lib/vm.mjs'

const ENABLED = process.env.UNKERNEL_E2E === '1'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../../../../..')
const SPIKE_CACHE = path.join(REPO_ROOT, '.spike-unkernel', '.cache')
const SKIP = ENABLED ? false : '设 UNKERNEL_E2E=1 才跑真内核'

/** 准备一个可离线用的镜像缓存目录；返回目录路径（可能为空 = 走网络下载）。 */
function prepareCacheDir(workRoot) {
  const explicit = process.env.UNKERNEL_CACHE_DIR
  if (explicit) return explicit
  if (!fs.existsSync(SPIKE_CACHE)) return ''
  const target = path.join(workRoot, 'cache')
  fs.cpSync(SPIKE_CACHE, target, { recursive: true })
  return target
}

function makePool(root, overrides = {}) {
  const dataDir = path.join(root, 'data')
  const cacheDir = prepareCacheDir(root)
  return createKernelPool({
    config: { dataDir, memoryMiB: 256, ...(cacheDir ? { distroCacheDir: cacheDir } : {}), ...overrides },
    dataDir,
    log: { info: () => {}, warn: (message) => console.warn(message) },
  })
}

/**
 * 在真 pty 里跑一条命令并等它结束：写完命令后追加 `echo <mark>_$?`，
 * 用 mark 后面的数字当退出码（回显里的 `$?` 是字面量，骗不过正则）。
 */
function termRunner(pool, name) {
  const dec = new TextDecoder()
  let text = ''
  const unsub = pool.termSubscribe(name, { onData: (buf) => { text += dec.decode(buf, { stream: true }) } })
  return {
    get text() { return text },
    stop: () => unsub(),
    async run(command, ms = 30000) {
      const mark = `E2E_${Math.random().toString(36).slice(2, 7)}`
      const from = text.length
      await pool.termWrite(name, `${command}; echo ${mark}_$?\n`)
      const re = new RegExp(`${mark}_(\\d+)`)
      const end = Date.now() + ms
      while (Date.now() < end) {
        const hit = text.slice(from).match(re)
        if (hit) return { exitCode: Number(hit[1]), out: text.slice(from) }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      throw new Error(`命令未在 ${ms}ms 内结束：${command}\n实际末尾：${JSON.stringify(text.slice(-400))}`)
    },
  }
}

test('真内核：status / boot / 终端里跑命令 / /work 持久 / 干净停机', { skip: SKIP }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unkernel-e2e-'))
  const pool = makePool(root)
  t.after(async () => {
    await pool.dispose().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true })
  })

  // 1. 自检
  const status = await pool.status()
  assert.equal(status.ok, true, `运行时自检失败：${JSON.stringify(status.support)}`)
  assert.equal(status.support.jspi, true)
  assert.equal(status.support.memory64, true)
  assert.equal(status.runtime.node, process.versions.node)

  // 2. 启动（第一次会 fetchDistro；有缓存时是 0ms）
  const bootStarted = Date.now()
  const entry = await pool.openTerm('e2e', { cols: 100, rows: 30 })
  const bootMs = Date.now() - bootStarted
  assert.equal(entry.name, 'e2e')
  assert.ok(bootMs < 120_000, `启动太慢：${bootMs}ms`)
  console.log(`  启动 + 终端 ${bootMs}ms`)

  const term = termRunner(pool, 'e2e')
  t.after(() => term.stop())

  // 3. 真 Linux、真 root
  const uname = await term.run('uname -a')
  assert.equal(uname.exitCode, 0)
  assert.match(uname.out, /Linux/)
  assert.match(uname.out, /aarch64/)
  console.log(`  ${uname.out.split('\n').find((line) => line.includes('Linux')).trim()}`)

  const id = await term.run('id -u')
  assert.equal(id.exitCode, 0)
  assert.match(id.out, /^0$/m, '终端默认 user=root（9p 挂载需要）')

  // 4. 退出码与 stderr 都透传到终端
  const failed = await term.run('(echo oops 1>&2; exit 1)')
  assert.equal(failed.exitCode, 1, '退出码要透传')
  assert.match(failed.out, /oops/)

  // 5. /work 是真 9p：guest 写的东西宿主文件系统里就能看到
  const written = await term.run('mkdir -p /work/out && echo guest-wrote > /work/out/result.txt')
  assert.equal(written.exitCode, 0)
  const hostFile = path.join(root, 'data', 'work', 'out', 'result.txt')
  assert.equal(fs.readFileSync(hostFile, 'utf8').trim(), 'guest-wrote')

  // 6. Alpine 环境
  const apk = await term.run('apk --version 2>&1 | head -n 1')
  assert.equal(apk.exitCode, 0)
  assert.match(apk.out, /apk-tools/i)

  // 7. 干净停机（终端随之关闭）
  const stopped = await pool.stop('e2e')
  assert.equal(stopped.stopped, true)
  assert.equal(stopped.clean, true, `期望干净 poweroff，实际 ${JSON.stringify(stopped)}`)
  assert.equal((await pool.status()).vm.length, 0)

  // 8. 停机后 /work 仍在宿主侧，重启后还能读到
  assert.ok(fs.existsSync(hostFile))
  await pool.openTerm('e2e', { cols: 100, rows: 30 })
  const again = termRunner(pool, 'e2e')
  t.after(() => again.stop())
  const cat = await again.run('cat /work/out/result.txt')
  assert.match(cat.out, /guest-wrote/)
})

test('真内核：交互式终端（pty）开/写/回显/退出/关闭', { skip: SKIP }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unkernel-e2e-'))
  const pool = makePool(root)
  t.after(async () => {
    await pool.dispose().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true })
  })

  await pool.openTerm('term-e2e', { cols: 100, rows: 30 })
  // 先订阅再写入（与 SSE 路由一致）：否则 shell 回显可能先于订阅者到达。
  const dec = new TextDecoder()
  let text = ''
  const unsub = pool.termSubscribe('term-e2e', { onData: (buf) => { text += dec.decode(buf, { stream: true }) } })
  const waitFor = async (re, ms = 15000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (re.test(text)) return
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error(`终端输出未出现 ${re}，实际：${JSON.stringify(text.slice(-400))}`)
  }

  await pool.termWrite('term-e2e', 'echo PTY_E2E_$((6*7)); tty; uname -m\n')
  await waitFor(/PTY_E2E_42/)
  await waitFor(/\/dev\/pts\//)
  await waitFor(/aarch64/)

  // 尺寸调整不抛错
  assert.deepEqual(pool.termResize('term-e2e', 120, 40), { cols: 120, rows: 40 })

  // 回放：后订阅者（since=0，即从头）也能拿到已有输出
  let replay = ''
  const unsub2 = pool.termSubscribe('term-e2e', { sinceBytes: 0, onData: (buf) => { replay += dec.decode(buf, { stream: true }) } })
  assert.match(replay, /PTY_E2E_42/)
  unsub2()
  unsub()

  // exit 结束会话，终端记录随之消失
  const ended = new Promise((resolve) => pool.termSubscribe('term-e2e', { onEnd: resolve }))
  await pool.termWrite('term-e2e', 'exit\n')
  const exit = await Promise.race([ended, new Promise((_, rej) => setTimeout(() => rej(new Error('exit 未结束会话')), 15000))])
  assert.equal(exit?.type, 'exit')
  assert.equal(pool.termInfo('term-e2e'), null)
  await assert.rejects(pool.termWrite('term-e2e', 'x'), (error) => error.code === 'term_closed')
})
