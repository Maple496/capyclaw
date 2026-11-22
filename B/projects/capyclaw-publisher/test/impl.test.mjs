/**
 * 发布引擎纯逻辑单测（无网络、无 npm 调用）。
 * publisher_execute 发布本包自身时会跑这份测试（dogfood）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  publishGateErrors, libraryGateErrors, packGateErrors, orderGate, resolveRoot,
  scanDirForSecrets, DEFAULT_SUPPORT_LIBS, FAILURE_STATUSES,
} from '../../../official/capyclaw-publisher/server/impl.mjs'

const basePkg = {
  name: '@capyclaw/x',
  version: '0.1.0',
  private: false,
  publishConfig: { access: 'public' },
  engines: { dsh: '^0.2.0-rc.2' },
  dsh: { bundle: { patch: './cordis.patch.yml' } },
}

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-test-'))
  try {
    return await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('publishGateErrors：合格的插件包零错误', () => withTempDir((dir) => {
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), '- insert: []\n')
  assert.deepEqual(publishGateErrors(basePkg, dir), [])
}))

test('publishGateErrors：private/缺 access/缺 engines.dsh/patch 缺文件逐一报错', () => withTempDir((dir) => {
  const errors = publishGateErrors(
    { ...basePkg, private: true, publishConfig: undefined, engines: {}, dsh: { bundle: { patch: './nope.yml' } } },
    dir,
  )
  assert.ok(errors.some((e) => e.includes('private')))
  assert.ok(errors.some((e) => e.includes('publishConfig.access')))
  assert.ok(errors.some((e) => e.includes('engines.dsh')))
  assert.ok(errors.some((e) => e.includes('不存在')))
}))

test('publishGateErrors：link:/file: 依赖被拦', () => withTempDir((dir) => {
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), '')
  const errors = publishGateErrors(
    { ...basePkg, dependencies: { '@capyclaw/plugin-kit': 'link:../../packages/capyclaw-plugin-kit' } },
    dir,
  )
  assert.equal(errors.length, 1)
  assert.match(errors[0], /link:/)
}))

test('libraryGateErrors：缺 license/version 与 link: 依赖', () => {
  const errors = libraryGateErrors({ name: '@capyclaw/lib', version: '', optionalDependencies: { foo: 'file:./x' } })
  assert.ok(errors.some((e) => e.includes('license')))
  assert.ok(errors.some((e) => e.includes('version')))
  assert.ok(errors.some((e) => e.includes('file:')))
})

test('packGateErrors：必需文件不在 npm pack 清单里时报错', () => withTempDir(async (dir) => {
  fs.writeFileSync(path.join(dir, 'package.json'), '{}')
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), '')
  const npm = {
    rawNpmRun: () => ({
      status: 0,
      stdout: JSON.stringify([{ files: [{ path: 'package.json' }, { path: 'server/relay.mjs' }] }]),
    }),
  }
  const errors = await packGateErrors({ ...basePkg, main: './lib/host.mjs' }, dir, npm)
  /* 假 npm 的第二次 pack 调用产不出真 tarball，解包失败按「无法扫描」降级报告 */
  assert.deepEqual(errors, [
    '分发必需文件未进包: lib/host.mjs',
    '分发必需文件未进包: cordis.patch.yml',
    'tarball 解包失败（无法做密钥扫描）',
  ])
}))

test('scanDirForSecrets：凭据/本机路径形态逐一识别，干净目录零命中', () => withTempDir((dir) => {
  fs.writeFileSync(path.join(dir, 'clean.mjs'), 'export const x = 1\n')
  assert.deepEqual(scanDirForSecrets(dir), [])

  fs.writeFileSync(path.join(dir, 'leak.txt'), [
    'key = sk-abcdefghijklmnopqrstuvwx',
    'token = npm_abcdefghijklmnopqrst',
    '//registry.npmjs.org/:_authToken=zzz',
    'path = C:\\Users\\bob\\secret',
    'home = /home/alice/x',
  ].join('\n'))
  const hits = scanDirForSecrets(dir)
  assert.equal(hits.length, 5)
  assert.ok(hits.every((h) => h.startsWith('leak.txt: ')), hits.join('|'))
}))

test('orderGate：依赖不可解析且不在批次 → 拦截；同批 → 警告放行', async () => {
  const pkg = { name: '@capyclaw/a', dependencies: { '@capyclaw/dep': '^1.0.0' } }
  const npmView = () => ({ status: 1 }) /* registry 不可解析 */
  const blocked = await orderGate(pkg, new Map(), new Set(), { npmView })
  assert.equal(blocked.errors.length, 1)
  assert.match(blocked.errors[0], /404\/ETARGET/)
  const sameBatch = await orderGate(pkg, new Map(), new Set(['@capyclaw/dep']), { npmView })
  assert.deepEqual(sameBatch.errors, [])
  assert.equal(sameBatch.warnings.length, 1)
})

test('orderGate：闭包沿本地包继续展开（传递依赖也要可解析）', async () => {
  const localMap = new Map([
    ['@capyclaw/dep', { pkg: { name: '@capyclaw/dep', dependencies: { '@capyclaw/deep': '^0.1.0' } } }],
  ])
  const npmView = (spec) => ({ status: spec.startsWith('@capyclaw/dep@') ? 0 : 1 })
  const { errors } = await orderGate(
    { name: '@capyclaw/a', dependencies: { '@capyclaw/dep': '^1.0.0' } }, localMap, new Set(), { npmView },
  )
  assert.equal(errors.length, 1)
  assert.match(errors[0], /@capyclaw\/deep/)
})

test('orderGate：已 bundled 的依赖免于顺序约束（装包不查 registry）', async () => {
  const pkg = {
    name: '@capyclaw/a',
    dependencies: { '@capyclaw/dep': '^1.0.0', '@capyclaw/other': '^2.0.0' },
    bundledDependencies: ['@capyclaw/dep'],
  }
  const npmView = () => ({ status: 1 }) /* 两个依赖在 registry 上都不可解析 */
  const { errors } = await orderGate(pkg, new Map(), new Set(), { npmView })
  /* dep 已随包携带 → 放行；other 未 bundled 且不在批次 → 仍然拦截 */
  assert.equal(errors.length, 1)
  assert.match(errors[0], /@capyclaw\/other/)
  assert.doesNotMatch(errors.join(' '), /@capyclaw\/dep@/)
})

test('orderGate：bundleDependencies 别名同样生效', async () => {
  const pkg = {
    name: '@capyclaw/a',
    dependencies: { '@capyclaw/dep': '^1.0.0' },
    bundleDependencies: ['@capyclaw/dep'],
  }
  const { errors } = await orderGate(pkg, new Map(), new Set(), { npmView: () => ({ status: 1 }) })
  assert.deepEqual(errors, [])
})

test('resolveRoot：缺 root 与非工作区路径给出明确错误', () => {
  const prev = process.env.DSH_PUBLISHER_ROOT
  delete process.env.DSH_PUBLISHER_ROOT
  assert.match(resolveRoot(undefined).error, /DSH_PUBLISHER_ROOT/)
  assert.match(resolveRoot(os.tmpdir()).error, /不是插件工程工作区/)
  process.env.DSH_PUBLISHER_ROOT = prev
})

test('默认支撑库与失败状态集完整', () => {
  /* 支撑库清单会随基建增删而变（端口收敛时刚加过一轮），钉死数量只会让
   * 每次新增一个基建包都红一次。守契约：非空、都是仓库内相对路径、关键项在。 */
  assert.ok(DEFAULT_SUPPORT_LIBS.length >= 4)
  assert.ok(DEFAULT_SUPPORT_LIBS.every((dir) => dir.startsWith('C/packages/')))
  assert.equal(new Set(DEFAULT_SUPPORT_LIBS).size, DEFAULT_SUPPORT_LIBS.length, '支撑库不该重复')
  for (const required of ['C/packages/capyclaw-plugin-kit', 'C/packages/capyclaw-host-shell']) {
    assert.ok(DEFAULT_SUPPORT_LIBS.includes(required), `支撑库应包含 ${required}`)
  }
  assert.ok(FAILURE_STATUSES.includes('version-drift'))
  assert.ok(FAILURE_STATUSES.includes('order-blocked'))
  assert.ok(!FAILURE_STATUSES.includes('skipped-exists'))
})
