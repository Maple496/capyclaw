import test from 'node:test'
import assert from 'node:assert/strict'
import process from 'node:process'
import { spawnSync } from 'node:child_process'
import { computeWindowRect, DarwinPortalAgent, findDarwinBrowser } from '../lib/portal-darwin.mjs'

/* 这些用例刻意不真起浏览器/不真杀进程：几何是纯函数，账本逻辑用「活 pid=本进程、
 * 死 pid=已回收的子进程」来驱动，保证在 Windows/Linux/macOS 的 CI 上都能跑。 */
function deadPid() {
  const r = spawnSync(process.execPath, ['-e', '0'], { stdio: 'ignore' })
  return r.pid
}

const SCREEN = { x: 0, y: 0, width: 1440, height: 900 }

test('computeWindowRect：right 贴右缘，超高窗被夹进屏幕', () => {
  const rect = computeWindowRect(SCREEN, { width: 820, height: 940, anchor: 'right', margin: 24 })
  assert.equal(rect.x, 1440 - 820 - 24)
  assert.equal(rect.width, 820)
  assert.equal(rect.height, 900) // 940 > 屏高 900 → 夹到 900
  assert.equal(rect.y, 0)        // 夹到屏内
})

test('computeWindowRect：left / center / 缺省=right', () => {
  const decl = { width: 820, height: 600, margin: 24 }
  assert.equal(computeWindowRect(SCREEN, { ...decl, anchor: 'left' }).x, 24)
  assert.equal(computeWindowRect(SCREEN, { ...decl, anchor: 'center' }).x, Math.round((1440 - 820) / 2))
  assert.equal(computeWindowRect(SCREEN, decl).x, 1440 - 820 - 24)
})

test('computeWindowRect：小屏把窗夹到不越界、不负坐标', () => {
  const rect = computeWindowRect({ x: 0, y: 0, width: 500, height: 400 }, { width: 820, height: 940, margin: 24 })
  assert.deepEqual(rect, { x: 0, y: 0, width: 500, height: 400 })
})

test('computeWindowRect：副屏（非零原点）坐标跟着屏幕走', () => {
  const rect = computeWindowRect({ x: 1440, y: 0, width: 1920, height: 1080 }, { width: 820, height: 940, anchor: 'right', margin: 24 })
  assert.equal(rect.x, 1440 + 1920 - 820 - 24)
  assert.equal(rect.y, 24)
})

test('DarwinPortalAgent：active 随账本变化', () => {
  const agent = new DarwinPortalAgent()
  assert.equal(agent.active, false)
  agent.windows.set('k', { pid: process.pid, url: 'http://x', rect: {}, title: 't' })
  assert.equal(agent.active, true)
})

test('state：剪掉已死 pid，只报活窗（hwnd=pid、iconic=false）', async () => {
  const agent = new DarwinPortalAgent()
  agent.windows.set('live', { pid: process.pid, url: 'http://x', rect: { x: 1, y: 2, width: 3, height: 4 }, title: 't' })
  agent.windows.set('dead', { pid: deadPid(), url: 'http://y', rect: {}, title: 't' })
  const state = await agent.request('state', {})
  assert.equal(state.windows.length, 1)
  assert.equal(state.windows[0].key, 'live')
  assert.equal(state.windows[0].pid, process.pid)
  assert.equal(state.windows[0].hwnd, process.pid)
  assert.equal(state.windows[0].iconic, false)
  assert.equal(agent.windows.has('dead'), false)
})

test('close：死窗返回 closed:false 并清账', async () => {
  const agent = new DarwinPortalAgent()
  agent.windows.set('dead', { pid: deadPid(), url: 'http://y', rect: {}, title: 't' })
  const result = await agent.request('close', { key: 'dead' })
  assert.equal(result.closed, false)
  assert.equal(agent.windows.has('dead'), false)
})

test('open：已开着的窗直接复用（reused:true），不另起进程', async () => {
  const agent = new DarwinPortalAgent()
  const rect = { x: 0, y: 0, width: 820, height: 900 }
  agent.windows.set('k', { pid: process.pid, url: 'http://x', rect, title: 't' })
  const result = await agent.request('open', { key: 'k', url: 'http://x', activate: false })
  assert.equal(result.reused, true)
  assert.equal(result.pid, process.pid)
  assert.equal(result.hwnd, process.pid)
  assert.deepEqual(result.rect, rect)
})

test('ping/move/focus(无此窗)：macOS 降级为空操作但不报错', async () => {
  const agent = new DarwinPortalAgent()
  assert.equal((await agent.request('ping', { key: 'k' })).ok, true)
  assert.equal((await agent.request('move', { key: 'k' })).ok, true)
  assert.equal((await agent.request('focus', { key: 'missing' })).ok, true)
})

test('shutdown：清账本（不杀用户的窗）', async () => {
  const agent = new DarwinPortalAgent()
  agent.windows.set('k', { pid: process.pid, url: 'http://x', rect: {}, title: 't' })
  await agent.request('shutdown', {})
  assert.equal(agent.active, false)
})

test('findDarwinBrowser：没装返回 null，装了返回非空路径（不抛）', () => {
  const found = findDarwinBrowser()
  assert.ok(found === null || (typeof found === 'string' && found.length > 0))
})
