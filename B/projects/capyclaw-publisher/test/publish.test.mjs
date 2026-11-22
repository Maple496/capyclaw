/**
 * publishStage 单元测试：发布 → 回读复核的完整状态机。
 *
 * 真 npm 只在「真发布」时才会被调用；这里注入假 npm，把成功、重试、回读对不上、dry-run
 * 四种结局都钉死。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { cleanupStage, publishStage } from '../../../official/capyclaw-publisher/server/drop.mjs'

function staging(manifest = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-publish-'))
  const pkg = {
    name: '@test/publish-stage',
    version: '0.1.0',
    publishConfig: { access: 'public' },
    ...manifest,
  }
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  return { dir, entries: [], manifest: pkg, name: pkg.name }
}

test('publishStage：第一次回读就命中 → 成功并给出 npm 链接', async () => {
  const stage = staging()
  const calls = []
  const npm = async (args) => {
    calls.push(args)
    if (args[0] === 'publish') return { status: 0, stdout: '{}', stderr: '' }
    return { status: 0, stdout: '0.1.0\n', stderr: '' }
  }
  const result = await publishStage(stage, { version: '0.1.0', npm })
  assert.equal(result.ok, true)
  assert.equal(result.version, '0.1.0')
  assert.match(result.url, /npmjs\.com\/package\/@test\/publish-stage\/v\/0\.1\.0/)
  assert.equal(calls.filter((args) => args[0] === 'view').length, 1)
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(stage.dir, 'package.json'), 'utf8')).version,
    '0.1.0',
  )
  cleanupStage(stage)
})

test('publishStage：回读慢半拍 → 重试后成功', async () => {
  const stage = staging()
  let views = 0
  const npm = async (args) => {
    if (args[0] === 'publish') return { status: 0, stdout: '{}', stderr: '' }
    views += 1
    return views < 3 ? { status: 1, stdout: '', stderr: 'E404' } : { status: 0, stdout: '0.1.0\n', stderr: '' }
  }
  const result = await publishStage(stage, { version: '0.1.0', npm, verifyDelayMs: 1 })
  assert.equal(result.ok, true)
  assert.equal(views, 3)
  cleanupStage(stage)
})

test('publishStage：npm 已接受但回读不到 → 成功但标记 verified:false（不吓用户）', async () => {
  const stage = staging()
  const npm = async (args) => (
    args[0] === 'publish'
      ? { status: 0, stdout: '{}', stderr: '' }
      : { status: 1, stdout: '', stderr: 'E404' }
  )
  const result = await publishStage(stage, { version: '0.1.0', npm, verifyAttempts: 3, verifyDelayMs: 1 })
  assert.equal(result.ok, true)
  assert.equal(result.verified, false)
  assert.match(result.warning, /已提交发布/)
  assert.match(result.url, /npmjs\.com\/package/)
  cleanupStage(stage)
})

test('publishStage：dry-run 只跑 npm publish --dry-run，不做回读', async () => {
  const stage = staging()
  const calls = []
  const npm = async (args) => {
    calls.push(args)
    return { status: 0, stdout: '{}', stderr: '' }
  }
  const result = await publishStage(stage, { version: '0.1.0', dryRun: true, npm })
  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'publish')
  assert.ok(calls[0].includes('--dry-run'))
  assert.equal(calls[0].includes('--access'), true)
  cleanupStage(stage)
})

test('publishStage：npm 拒绝 → 带 stderr 首行与尾巴，且不覆盖 package.json 之外的现场', async () => {
  const stage = staging()
  const npm = async () => ({
    status: 1,
    stdout: '',
    stderr: 'npm error code E403\nnpm error 403 Forbidden - PUT https://registry.npmjs.org/@test%2fpublish-stage\nnpm error 403 You do not have permission',
  })
  const result = await publishStage(stage, { version: '0.5.0', npm })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'publish-failed')
  assert.match(result.message, /E403/)
  assert.ok(result.detail.length >= 2)
  cleanupStage(stage)
})

test('publishStage：版本已存在 → version-exists 与能照做的提示', async () => {
  const stage = staging()
  const npm = async () => ({
    status: 1,
    stdout: '',
    stderr: 'npm error code E403\nnpm error 403 403 Forbidden - PUT https://registry.npmjs.org/@test%2fpublish-stage\nnpm error 403 You cannot publish over the previously published versions: 0.5.0.',
  })
  const result = await publishStage(stage, { version: '0.5.0', npm })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'version-exists')
  assert.match(result.message, /已经在 npm 上了/)
  cleanupStage(stage)
})

test('publishStage：未登录 → not-authenticated 提示去 npm login', async () => {
  const stage = staging()
  const npm = async () => ({
    status: 1,
    stdout: '',
    stderr: 'npm error code ENEEDAUTH\nnpm error need auth This command requires you to be logged in.',
  })
  const result = await publishStage(stage, { version: '0.5.0', npm })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'not-authenticated')
  assert.match(result.message, /npm login/)
  cleanupStage(stage)
})

test('publishStage：要求两步验证码 → otp-required', async () => {
  const stage = staging()
  const npm = async () => ({
    status: 1,
    stdout: '',
    stderr: 'npm error code EOTP\nnpm error This operation requires a one-time password from your authenticator.',
  })
  const result = await publishStage(stage, { version: '0.5.0', npm })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'otp-required')
  cleanupStage(stage)
})

test('publishStage：回读 1.0.10 不能冒充 1.0.1（精确边界，不是 startsWith）', async () => {
  const stage = staging()
  const npm = async (args) => (
    args[0] === 'publish'
      ? { status: 0, stdout: '{}', stderr: '' }
      : { status: 0, stdout: '1.0.10\n', stderr: '' } /* registry 上实际只有 1.0.10 */
  )
  const result = await publishStage(stage, { version: '1.0.1', npm, verifyAttempts: 2, verifyDelayMs: 1 })
  assert.equal(result.ok, true) /* npm publish 本身被接受了 */
  assert.equal(result.verified, false) /* 但回读对不上：绝不能宣称复核通过 */
  assert.match(result.warning, /已提交发布/)
  cleanupStage(stage)
})

test('publishStage：回读恰好相等（含首尾空白）→ verified:true', async () => {
  const stage = staging()
  const npm = async (args) => (
    args[0] === 'publish'
      ? { status: 0, stdout: '{}', stderr: '' }
      : { status: 0, stdout: ' 1.0.1 \n', stderr: '' }
  )
  const result = await publishStage(stage, { version: '1.0.1', npm, verifyDelayMs: 1 })
  assert.equal(result.ok, true)
  assert.equal(result.verified, true)
  cleanupStage(stage)
})
