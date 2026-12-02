/**
 * 孤儿进程兜底单测：纯函数（匹配/孤儿判定/平台输出解析）+ 注入假进程操作面的清扫逻辑。
 * 不碰真系统进程：list/kill 全部注入。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import {
  holdsProfile, isOrphan, isProfileLockError,
  parseWindowsProcessJson, parsePsOutput, reapOrphanBrowsers,
} from '../src/mcp/orphans.mjs'

const DIR = path.resolve('host', 'sessions', 's1', 'profile')
const cmdWith = (dir, quoted = false) => `chrome.exe --user-data-dir=${quoted ? `"${dir}"` : dir} --no-first-run`

/* 假进程操作面：固定进程表 + 记录 kill；killFail 里的 pid 杀时抛错（模拟已退出/无权限）。 */
function fakeOps(procs, { platform = process.platform, selfPid = 1, killFail = [] } = {}) {
  const killed = []
  return {
    platform, selfPid, killed,
    list: async () => procs,
    kill: async (pid) => { if (killFail.includes(pid)) throw new Error('ESRCH'); killed.push(pid) },
  }
}

test('holdsProfile: 精确匹配 --user-data-dir（含引号），拒绝前缀误匹配与无关进程', () => {
  assert.equal(holdsProfile(cmdWith(DIR), DIR), true)
  assert.equal(holdsProfile(cmdWith(DIR, true), DIR), true, '带引号也认')
  assert.equal(holdsProfile(cmdWith(DIR + '2'), DIR), false, 'profile2 不应被 profile 前缀误匹配')
  assert.equal(holdsProfile(cmdWith(path.resolve('other')), DIR), false, '别的 profile 不认')
  assert.equal(holdsProfile('chrome.exe --no-first-run', DIR), false, '无 user-data-dir 不认')
  assert.equal(holdsProfile('', DIR), false)
  assert.equal(holdsProfile(null, DIR), false)
})

test('holdsProfile: Windows 命令行大小写不敏感', (t) => {
  if (process.platform !== 'win32') { t.skip('非 Windows 平台跳过大小写用例'); return }
  assert.equal(holdsProfile(cmdWith(DIR.toUpperCase()), DIR, 'win32'), true)
  assert.equal(holdsProfile(cmdWith(DIR.toLowerCase()), DIR, 'win32'), true)
})

test('isOrphan: 父进程已死/无父进程信息 = 孤儿；父进程活着 = 不是', () => {
  const live = new Set([1, 2, 3])
  assert.equal(isOrphan({ ppid: 999 }, live), true)
  assert.equal(isOrphan({ ppid: 2 }, live), false)
  assert.equal(isOrphan({ ppid: 0 }, live), true)
  assert.equal(isOrphan({ ppid: NaN }, live), true)
  assert.equal(isOrphan({}, live), true)
})

test('isProfileLockError: 只认 profile 被占类报错，缺浏览器等硬伤不算', () => {
  assert.equal(isProfileLockError('Failed to launch: ProcessSingleton failed'), true)
  assert.equal(isProfileLockError('The profile appears to be in use by another process'), true)
  assert.equal(isProfileLockError('Opening in existing browser session.'), true)
  assert.equal(isProfileLockError('SingletonLock exists'), true)
  assert.equal(isProfileLockError("Executable doesn't exist at /ms-playwright/chromium"), false)
  assert.equal(isProfileLockError(''), false)
})

test('parseWindowsProcessJson: 数组/单对象都认，空命令行归一为空串，坏 JSON 返回空', () => {
  const arr = parseWindowsProcessJson('[{"ProcessId":10,"ParentProcessId":2,"CommandLine":"chrome --x"}]')
  assert.deepEqual(arr, [{ pid: 10, ppid: 2, commandLine: 'chrome --x' }])
  const single = parseWindowsProcessJson('{"ProcessId":10,"ParentProcessId":2,"CommandLine":null}')
  assert.deepEqual(single, [{ pid: 10, ppid: 2, commandLine: '' }])
  assert.deepEqual(parseWindowsProcessJson('not json'), [])
})

test('parsePsOutput: pid ppid command 三段解析', () => {
  const out = parsePsOutput('  10     2 chrome --user-data-dir=/x\n  11  1 node server.js\nbad line\n')
  assert.deepEqual(out, [
    { pid: 10, ppid: 2, commandLine: 'chrome --user-data-dir=/x' },
    { pid: 11, ppid: 1, commandLine: 'node server.js' },
  ])
})

test('常规清扫：只杀父进程已死的真孤儿，活宿主的浏览器与自身不碰', async () => {
  const procs = [
    { pid: 1, ppid: 0, commandLine: cmdWith(DIR) },        // selfPid：即使占 profile 也排除
    { pid: 2, ppid: 1, commandLine: 'node server.js' },     // 活宿主
    { pid: 100, ppid: 999, commandLine: cmdWith(DIR) },     // 真孤儿（父 999 已死）
    { pid: 200, ppid: 2, commandLine: cmdWith(DIR) },       // 活宿主的浏览器：不杀
    { pid: 300, ppid: 2, commandLine: cmdWith(path.resolve('other')) }, // 无关 profile
  ]
  const ops = fakeOps(procs)
  const out = await reapOrphanBrowsers({ profileDirs: [DIR], processOps: ops })
  assert.equal(out.scanned, 5)
  assert.equal(out.holders, 2, '占用本 profile 的可杀目标有 100/200（self 与系统 pid 已排除）')
  assert.deepEqual(out.killed, [100])
  assert.deepEqual(ops.killed, [100])
})

test('强制清扫：撞锁兜底杀掉全部占用者（含活父进程），仍排除自身', async () => {
  const procs = [
    { pid: 1, ppid: 0, commandLine: cmdWith(DIR) },
    { pid: 2, ppid: 1, commandLine: 'node server.js' },
    { pid: 100, ppid: 999, commandLine: cmdWith(DIR) },
    { pid: 200, ppid: 2, commandLine: cmdWith(DIR) },
  ]
  const ops = fakeOps(procs)
  const out = await reapOrphanBrowsers({ profileDirs: [DIR], processOps: ops, force: true })
  assert.deepEqual(out.killed.sort(), [100, 200])
})

test('清扫容错：kill 失败吞掉不抛；空 profileDirs 不枚举；多目录并集', async () => {
  const procs = [{ pid: 100, ppid: 999, commandLine: cmdWith(DIR) }]
  const ops = fakeOps(procs, { killFail: [100] })
  const out = await reapOrphanBrowsers({ profileDirs: [DIR], processOps: ops })
  assert.deepEqual(out.killed, [], '杀失败不计入也不抛')
  assert.equal(out.holders, 1)

  const empty = await reapOrphanBrowsers({ profileDirs: [], processOps: ops })
  assert.equal(empty.scanned, 0)

  const dir2 = path.resolve('host', 'sessions', 's2', 'profile')
  const multi = fakeOps([
    { pid: 100, ppid: 999, commandLine: cmdWith(DIR) },
    { pid: 101, ppid: 999, commandLine: cmdWith(dir2) },
  ])
  const m = await reapOrphanBrowsers({ profileDirs: [DIR, dir2], processOps: multi })
  assert.deepEqual(m.killed.sort(), [100, 101])
})
