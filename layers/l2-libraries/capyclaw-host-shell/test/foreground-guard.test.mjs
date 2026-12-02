import test from 'node:test'
import assert from 'node:assert/strict'
import process from 'node:process'
import { ForegroundGuard } from '../src/foreground-guard.mjs'

/* process.platform 是只读语义的全局量：临时改平台跑分支，测完务必还原，
 * 否则同进程里后续用例（以及真实 wmic/ps 调用）会被污染。 */
function withPlatform(platform, fn) {
  const orig = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return fn()
  } finally {
    Object.defineProperty(process, 'platform', orig)
  }
}

/* 造一个「TTY 正常、父进程名可控」的守卫，避免真去查 wmic/ps。 */
function guardWithParent(parentName, { platform = 'darwin', grandparent = null } = {}) {
  const guard = new ForegroundGuard({ allowCI: false })
  guard.isInteractiveTTY = () => true
  guard.getParentProcessName = () => parentName
  if (grandparent !== null) guard.checkGrandparentTerminal = () => grandparent
  return guard
}

test('darwin：常见 shell/终端父进程放行', () => withPlatform('darwin', () => {
  for (const name of ['zsh', 'bash', 'sh', 'fish', 'tmux', 'login', 'Terminal', 'iTerm2']) {
    const guard = guardWithParent(name)
    const result = guard.check()
    assert.equal(result.allowed, true, `${name} 应放行`)
  }
}))

test('darwin：非终端父进程拒绝，且建议文案不再提 .cmd', () => withPlatform('darwin', () => {
  const guard = guardWithParent('launchd')
  const result = guard.check()
  assert.equal(result.allowed, false)
  assert.match(result.reason, /父进程不是终端/)
  assert.ok(!result.suggestion.includes('.cmd'), 'macOS 不应建议双击 .cmd')
  assert.match(result.suggestion, /终端窗口/)
}))

test('darwin：父进程是 node 时看祖父进程（wrapper 场景）', () => withPlatform('darwin', () => {
  assert.equal(guardWithParent('node', { grandparent: true }).check().allowed, true)
  assert.equal(guardWithParent('node', { grandparent: false }).check().allowed, false)
}))

test('darwin：非交互式 TTY 拒绝', () => withPlatform('darwin', () => {
  const guard = guardWithParent('zsh')
  guard.isInteractiveTTY = () => false
  const result = guard.check()
  assert.equal(result.allowed, false)
  assert.match(result.reason, /交互式终端/)
}))

test('后台运行标记（DETACHED）一律拒绝，与平台无关', () => withPlatform('darwin', () => {
  const guard = guardWithParent('zsh')
  process.env.DETACHED = '1'
  try {
    const result = guard.check()
    assert.equal(result.allowed, false)
    assert.match(result.reason, /后台运行/)
  } finally {
    delete process.env.DETACHED
  }
}))

test('isAllowedParent：POSIX 大小写不敏感 + Linux comm 15 字符截断补偿', () => withPlatform('linux', () => {
  const guard = new ForegroundGuard()
  assert.equal(guard.isAllowedParent('ZSH'), true)
  assert.equal(guard.isAllowedParent('iTerm2'), true)
  // gnome-terminal-server 被 Linux comm 截成 15 字符前缀，仍应认出
  assert.equal(guard.isAllowedParent('gnome-terminal-'), true)
  assert.equal(guard.isAllowedParent('someRandomDaemon'), false)
}))

test('isAllowedParent：win32 只认 .exe 终端，不认 POSIX 名', () => withPlatform('win32', () => {
  const guard = new ForegroundGuard()
  assert.equal(guard.isAllowedParent('cmd.exe'), true)
  assert.equal(guard.isAllowedParent('powershell.exe'), true)
  assert.equal(guard.isAllowedParent('zsh'), false)
}))

test('win32：拒绝文案仍建议 .cmd（保持原行为）', () => withPlatform('win32', () => {
  const guard = guardWithParent('services.exe', { platform: 'win32' })
  const result = guard.check()
  assert.equal(result.allowed, false)
  assert.match(result.suggestion, /\.cmd/)
}))
