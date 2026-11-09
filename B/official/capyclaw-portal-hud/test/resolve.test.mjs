/**
 * 开窗前「端口还活着吗」的判定链（`index.js` 的 `resolveTarget`）。
 *
 * 背景：台账记的是「上次被操作时」的端口，而 workbench 的端口是 auto 分配的，
 * 服务重启就会换号。曾经出现过台账写 `127.0.0.1:13209`、实际 relay 已在 `:8608`，
 * 用户点面板上的端口 → 打不开。所以这里钉住三条：
 *   ① 注册表里的当前地址优先；
 *   ② 两个候选都要过 `/healthz`；
 *   ③ 一个都不通就抛 502，而不是把死端口画成窗口。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const home = mkdtempSync(path.join(tmpdir(), 'portal-hud-resolve-'))
process.env.DSH_HOME = home
writeFileSync(
  path.join(home, 'services.json'),
  JSON.stringify({ version: 1, services: { 'ppt-workbench': { id: 'ppt-workbench', state: 'running', url: 'http://127.0.0.1:PORT' } } }),
  'utf8',
)

const live = createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end('{"ok":false}')
})
await new Promise((resolve) => live.listen(0, '127.0.0.1', resolve))
const livePort = live.address().port
writeFileSync(
  path.join(home, 'services.json'),
  JSON.stringify({ version: 1, services: { 'ppt-workbench': { id: 'ppt-workbench', state: 'running', url: `http://127.0.0.1:${livePort}` } } }),
  'utf8',
)

const hud = await import('../index.js')
const { registryUrl, resolveTarget, probeHealth } = hud.__hudInternals

/* 一个确定没人监听的端口：先 listen 再关掉，拿到的端口不会立刻被别人抢走。 */
const dead = createServer(() => {})
await new Promise((resolve) => dead.listen(0, '127.0.0.1', resolve))
const deadPort = dead.address().port
await new Promise((resolve) => dead.close(resolve))

test('registryUrl 读注册表里的当前地址', () => {
  assert.equal(registryUrl('ppt-workbench'), `http://127.0.0.1:${livePort}`)
  assert.equal(registryUrl('no-such-service'), '')
})

test('probeHealth：活端口 true、死端口 false', async () => {
  assert.equal(await probeHealth(`http://127.0.0.1:${livePort}`, 1200), true)
  assert.equal(await probeHealth(`http://127.0.0.1:${deadPort}`, 1200), false)
})

test('台账端口已死时，用注册表里的当前端口开窗', async () => {
  const target = await resolveTarget({ id: 'ppt-workbench', url: `http://127.0.0.1:${deadPort}` })
  assert.equal(target.url, `http://127.0.0.1:${livePort}`)
  assert.equal(target.live, true)
})

test('注册表里没有时，台账端口活着也能开', async () => {
  const target = await resolveTarget({ id: 'legacy-only', url: `http://127.0.0.1:${livePort}` })
  assert.equal(target.url, `http://127.0.0.1:${livePort}`)
  assert.equal(target.live, false)
})

test('两个候选都不通：502，而不是把死端口画成窗口', async () => {
  await assert.rejects(
    () => resolveTarget({ id: 'no-such-service', url: `http://127.0.0.1:${deadPort}` }),
    (error) => error.status === 502 && /端口没在服务/.test(String(error.message)),
  )
})

test.after(async () => {
  await new Promise((resolve) => live.close(resolve))
  rmSync(home, { recursive: true, force: true })
})
