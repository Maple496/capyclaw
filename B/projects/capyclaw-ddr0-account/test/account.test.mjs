/**
 * @capyclaw/ddr0-account 的单测：不起 DSH、不联网，全部打本地 mock 的 ddr0。
 *
 * 覆盖四类容易悄悄坏掉的东西：
 *   1. 清单与挂载 patch —— 包名、category/platform、禁用内置账号行、files 白名单；
 *   2. 服务契约 —— 未登录形态、登录后资料/余额投影、会话失效的两条判断路径；
 *   3. 登录链路 —— 人机验证真的解开、表单真的提交、账号真的落盘；
 *   4. 状态落盘 —— 状态文件位置与内容，卸载/退出后不留凭据。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { parse as parseYaml } from 'yaml'

import { apply, inject, name as pluginName } from '../src/index.js'
import { startMockDdr0 } from './mock-ddr0.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(HERE, '../src')

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

/** 捕获 apply() 用到的 ctx 面：provide / effect / emit。 */
function fakeCtx() {
  const provided = new Map()
  const events = []
  const disposers = []
  const ctx = {
    provide(key, value) {
      provided.set(key, value)
      return () => provided.delete(key)
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    emit(event, ...args) {
      events.push([event, ...args])
    },
    on() {
      return () => {}
    },
  }
  return {
    ctx,
    provided,
    events,
    dispose() {
      while (disposers.length > 0) {
        try {
          disposers.pop()()
        } catch {
          /* 清理失败不影响断言 */
        }
      }
    },
  }
}

async function probe(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1000) })
    return response.ok
  } catch {
    return false
  }
}

/**
 * 起一个插件实例（真实 listen 一个 127.0.0.1 端口）+ 一个 mock ddr0。
 * 端口冲突时换一个重来。
 */
async function boot(options = {}) {
  const mock = await startMockDdr0(options)
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddr0-account-test-'))
  const previousProfileDir = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profileDir

  for (let round = 0; round < 20; round += 1) {
    const port = 41000 + Math.floor(Math.random() * 3000)
    const runtime = fakeCtx()
    apply(runtime.ctx, { port, origin: mock.url })
    if (await probe(`http://127.0.0.1:${port}/health`)) {
      return {
        ...runtime,
        mock,
        port,
        profileDir,
        stateFile: path.join(profileDir, 'plugin-data', 'ddr0-account', 'state.json'),
        service: runtime.provided.get('deepseekAccount'),
        async close() {
          runtime.dispose()
          await mock.close()
          process.env.DSH_PROFILE_DIR = previousProfileDir
          fs.rmSync(profileDir, { recursive: true, force: true })
        },
      }
    }
    runtime.dispose()
  }

  await mock.close()
  process.env.DSH_PROFILE_DIR = previousProfileDir
  fs.rmSync(profileDir, { recursive: true, force: true })
  throw new Error('拿不到空闲端口，无法启动登录页')
}

/** 走一遍完整登录：点登录 → 拿页面 → 提交表单。 */
async function signIn(instance, username = 'test', password = 'test') {
  const view = await instance.service.startSignIn()
  assert.equal(view.attempt?.phase, 'waiting-browser')

  const page = await fetch(view.attempt.authorizeUrl)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.ok(html.includes('name="password"'), '登录页必须有密码输入框')
  assert.ok(html.includes('登录 ddr0'), '登录页必须写明登录 ddr0')

  const response = await fetch(`http://127.0.0.1:${instance.port}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ attempt: view.attempt.id, username, password }),
  })
  const body = await response.text()
  return { status: response.status, html: body }
}

test('清单：包名、分类、挂载 patch 与 files 白名单自洽', () => {
  const pkg = readJson(path.join(SRC, 'package.json'))
  const patch = parseYaml(fs.readFileSync(path.join(SRC, 'cordis.patch.yml'), 'utf8'))

  assert.equal(pkg.name, '@capyclaw/ddr0-account')
  assert.equal(pkg.version, '0.1.0')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, './index.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.category, 'service')
  assert.equal(pkg.dsh.platform, 'both')
  assert.equal(pkg.dsh.client, undefined, '本包没有页面半')
  assert.equal(pkg.private, undefined)
  assert.equal(pkg.publishConfig.access, 'public')
  assert.ok(pkg.dependencies['@capyclaw/foundation'], '发布闸要求依赖 foundation')
  assert.ok(pkg.engines.dsh)

  // 先关掉内置账号行，再插入本包 —— 顺序就是语义
  assert.equal(Array.isArray(patch), true)
  assert.equal(patch[0].id, 'deepseek-account')
  assert.equal(patch[0].disabled, true)
  const rows = patch.flatMap((entry) => entry.insert ?? [])
  assert.deepEqual(rows.map((row) => row.id), ['ddr0-account'])
  assert.equal(rows[0].name, pkg.name)
  assert.equal(typeof rows[0].config.port, 'number')
  assert.match(rows[0].config.origin, /^https:\/\//)

  // files 白名单里的每个字面量条目都必须真的在 src 里
  for (const entry of pkg.files) {
    if (entry.includes('*')) continue
    assert.ok(fs.existsSync(path.join(SRC, entry)), `files 声明了不存在的文件：${entry}`)
  }
  for (const name of ['index.js', 'cordis.patch.yml', 'README.md', 'LICENSE', 'icon.svg']) {
    assert.ok(pkg.files.includes(name), `files 白名单缺少 ${name}`)
  }
})

test('插件导出面：name / inject / apply', () => {
  assert.equal(pluginName, 'ddr0-account')
  assert.deepEqual(inject, [])
  assert.equal(typeof apply, 'function')
})

test('未登录形态：getState 的链接、空资料与空余额', async () => {
  const instance = await boot()
  try {
    const view = await instance.service.getState()
    assert.equal(view.status, 'signed-out')
    assert.equal(view.attempt, null)
    assert.equal(view.links.usageUrl, `${instance.mock.url}/usage`)
    assert.equal(view.links.topUpUrl, `${instance.mock.url}/top_up`)

    assert.equal(await instance.service.getProfile(), null)
    assert.equal(await instance.service.getBalance(), null)
    assert.equal(await instance.service.getUnnotifiedBonuses(), null)
    assert.equal(await instance.service.ackBonusNotified(), false)
    assert.equal(await instance.service.resolveToken(), undefined)
    assert.equal(await instance.service.getPlatformSession(), null)
    assert.equal(typeof (await instance.service.getDeviceIdentity()).osVersion, 'string')
  } finally {
    await instance.close()
  }
})

test('登录链路：页面 → 表单 → 账号落盘 → 资料与余额', async () => {
  const instance = await boot()
  try {
    const result = await signIn(instance)
    assert.equal(result.status, 200)
    assert.ok(result.html.includes('登录成功'), '登录成功后必须给出成功页')
    assert.ok(result.html.includes('2135.00'), '成功页必须显示换算后的余额')

    // 人机验证这一环真的被解开了（mock 会拒绝解错的 altcha）
    assert.ok(instance.mock.hits.includes('GET /api/auth/captcha-challenge'))

    const state = await instance.service.getState()
    assert.equal(state.status, 'credential-stored')
    assert.equal(state.attempt, null)

    const profile = await instance.service.getProfile()
    assert.deepEqual(profile, {
      status: 'ready',
      value: { id: '1', name: '站长', contact: 'root@ddr0.com', avatarUrl: null },
    })

    // points / 100 保留两位：213500 → 2135.00
    assert.deepEqual(await instance.service.getBalance(), {
      status: 'ready',
      value: [{ currency: 'CNY', balance: '2135.00' }],
      bonusWallets: [],
    })

    // 落盘位置固定，且只存会话不存密码
    const saved = readJson(instance.stateFile)
    assert.equal(typeof saved.account.session, 'string')
    assert.equal(saved.account.password, undefined)
    assert.equal(saved.account.username, 'station')
    assert.equal(saved.account.nickname, '站长')
  } finally {
    await instance.close()
  }
})

test('登录失败：密码错误不写状态，页面回显原因', async () => {
  const instance = await boot()
  try {
    const result = await signIn(instance, 'test', 'wrong-password')
    assert.equal(result.status, 200)
    assert.ok(result.html.includes('用户名或密码错误'), '失败原因要回显在登录页')
    assert.equal(await instance.service.getProfile(), null)
    assert.equal(fs.existsSync(instance.stateFile), false, '失败不应写出状态文件')
  } finally {
    await instance.close()
  }
})

test('会话失效（401）：清账号 + 抛 session-expired 事件', async () => {
  const instance = await boot()
  try {
    await signIn(instance)
    assert.equal((await instance.service.getState()).status, 'credential-stored')

    instance.mock.state.meMode = 'unauthorized'
    assert.equal(await instance.service.getProfile(), null)
    assert.ok(
      instance.events.some(([event]) => event === 'deepseek-account/session-expired'),
      '失效必须通知面板刷新',
    )
    assert.equal((await instance.service.getState()).status, 'signed-out')
    assert.equal(readJson(instance.stateFile).account, null)
  } finally {
    await instance.close()
  }
})

test('会话失效（游客载荷 id=null）：同样按失效处理', async () => {
  const instance = await boot()
  try {
    await signIn(instance)
    instance.mock.state.meMode = 'guest'
    assert.equal(await instance.service.getBalance(), null)
    assert.equal((await instance.service.getState()).status, 'signed-out')
  } finally {
    await instance.close()
  }
})

test('联系人回退：无邮箱时手机号脱敏，再退化到用户名', async () => {
  const withMobile = await boot({ user: { id: 2, username: 'capy', nickname: '', email: '', mobile: '13800001234', avatar_url: '', points: 100 } })
  try {
    await signIn(withMobile)
    const profile = await withMobile.service.getProfile()
    assert.equal(profile.value.contact, '138****1234')
    assert.equal(profile.value.name, 'capy')
    assert.deepEqual((await withMobile.service.getBalance()).value, [{ currency: 'CNY', balance: '1.00' }])
  } finally {
    await withMobile.close()
  }

  const noContact = await boot({ user: { id: 3, username: 'onlyname', nickname: '', email: '', mobile: null, avatar_url: '', points: 0 } })
  try {
    await signIn(noContact)
    const profile = await noContact.service.getProfile()
    assert.equal(profile.value.contact, 'onlyname')
    assert.equal(profile.value.id, '3')
  } finally {
    await noContact.close()
  }
})

test('watch：登录后立刻推出新状态，abort 后收尾', async () => {
  const instance = await boot()
  const controller = new AbortController()
  try {
    await signIn(instance)
    const iterator = instance.service.watch(controller.signal)
    const first = await iterator.next()
    assert.equal(first.done, false)
    assert.equal(first.value.status, 'credential-stored')
    controller.abort()
    await iterator.return()
  } finally {
    controller.abort()
    await instance.close()
  }
})

test('退出登录：清状态文件并通知远端', async () => {
  const instance = await boot()
  try {
    await signIn(instance)
    const view = await instance.service.signOut()
    assert.equal(view.status, 'signed-out')
    assert.equal(readJson(instance.stateFile).account, null)
    // 退出是异步通知远端，给它一点时间落地
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.ok(instance.mock.hits.includes('POST /api/auth/logout'))
  } finally {
    await instance.close()
  }
})
