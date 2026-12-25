/**
 * 部署面卫生闸的测试（scripts/checks/check-profile-hygiene.mjs）。
 *
 * 守两件事：
 *   1. 闸还能咬人——真实目录副本 / 断链 / 同名嵌套副本，三种形态都要被抓到；
 *   2. 闸不乱咬——scope 不同名的包（`@jimp/core` vs `@capyclaw/core`）不许被当成重复。
 *
 * 第 2 条是实际踩到的：第一版扫描只按 basename 比对，`@jimp/core` 让闸立刻报了一个
 * 并不存在的重复。假阳性比漏报更贵——它会让人开始习惯性忽略这条闸。
 *
 * 另外跑一遍用户本机真 profile（存在才跑）：这是这条闸唯一有意义的实战场景。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { defaultProfileDir, findNestedCopies, inspectProfile } from '../checks/check-profile-hygiene.mjs'

/** 造一个最小 profile：顶层 scope 目录 + 若干包（真目录或链接）。 */
function makeProfile(t, { packages = {}, nested = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-hygiene-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const scope = path.join(dir, 'node_modules', '@capyclaw')
  fs.mkdirSync(scope, { recursive: true })

  /* 「工作区」：链接的合法目标。 */
  const workspace = path.join(dir, '_workspace')
  for (const [name, version] of Object.entries(packages)) {
    const real = path.join(workspace, name)
    fs.mkdirSync(real, { recursive: true })
    fs.writeFileSync(path.join(real, 'package.json'), JSON.stringify({ name: `@capyclaw/${name}`, version }))
    fs.symlinkSync(real, path.join(scope, name), 'junction')
  }
  /* 同名但真实目录的副本（= hoisted 残留）。它会覆盖链接，成为运行态的第二份实现。 */
  for (const [name, version] of Object.entries(nested)) {
    const real = path.join(dir, 'node_modules', name, 'node_modules', '@capyclaw', 'plugin-kit')
    fs.mkdirSync(real, { recursive: true })
    fs.writeFileSync(path.join(real, 'package.json'), JSON.stringify({ name: '@capyclaw/plugin-kit', version }))
  }
  return { dir, scope, workspace }
}

test('全链接 → 通过（这是目标状态）', (t) => {
  const { dir } = makeProfile(t, { packages: { foundation: '0.1.17', 'plugin-kit': '0.2.14' } })
  const result = inspectProfile(dir)
  assert.equal(result.ok, true, `不该报错：${result.errors.join('\n')}`)
  assert.equal(result.checked, 2)
})

test('真实目录副本 → 判红，并说清为什么这是第二份实现', (t) => {
  const { dir, scope } = makeProfile(t, { packages: { foundation: '0.1.17' } })
  const fake = path.join(scope, 'plugin-kit')
  fs.mkdirSync(fake, { recursive: true })
  fs.writeFileSync(path.join(fake, 'package.json'), JSON.stringify({ name: '@capyclaw/plugin-kit', version: '0.2.12' }))

  const result = inspectProfile(dir)
  assert.equal(result.ok, false)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /plugin-kit/)
  assert.match(result.errors[0], /真实目录/, '要说清它是真实目录而不是链接')
  assert.match(result.errors[0], /第二份实现/, '要点明危害，不然读者不知道为什么算故障')
  assert.match(result.errors[0], /链接/, '要给出处置办法')
})

test('断链 → 判红（能力静默缺席比报错更贵）', (t) => {
  const { dir, scope } = makeProfile(t)
  fs.symlinkSync(path.join(dir, 'nope-not-here'), path.join(scope, 'ghost'), 'junction')

  const result = inspectProfile(dir)
  assert.equal(result.ok, false)
  assert.match(result.errors.join('\n'), /断链/)
})

test('指向没有 package.json 的目录 → 判红', (t) => {
  const { dir, scope } = makeProfile(t)
  const empty = path.join(dir, '_empty')
  fs.mkdirSync(empty, { recursive: true })
  fs.symlinkSync(empty, path.join(scope, 'hollow'), 'junction')

  const result = inspectProfile(dir)
  assert.equal(result.ok, false)
  assert.match(result.errors.join('\n'), /package\.json/)
})

test('同名嵌套实体副本 → 判红（这就是 capyclaw@0.14.29 那次）', (t) => {
  const { dir } = makeProfile(t, {
    packages: { 'plugin-kit': '0.2.14' },
    nested: { capyclaw: '0.2.13' },
  })
  const result = inspectProfile(dir)
  assert.equal(result.ok, false, '顶层是链接，但 capyclaw 里还藏着一份真实副本——必须报')
  assert.match(result.errors.join('\n'), /plugin-kit/)
  assert.match(result.errors.join('\n'), /两份实体/)
})

test('不同 scope 的同名包不算重复（@jimp/core ≠ @capyclaw/core）', (t) => {
  const { dir } = makeProfile(t, { packages: { core: '0.3.7' } })
  /* 另一家 scope 下的 core，跟 @capyclaw/core 毫无关系 */
  const jimpCore = path.join(dir, 'node_modules', '@jimp', 'core')
  fs.mkdirSync(jimpCore, { recursive: true })
  fs.writeFileSync(path.join(jimpCore, 'package.json'), JSON.stringify({ name: '@jimp/core', version: '1.0.0' }))

  const result = inspectProfile(dir)
  assert.equal(result.ok, true, `不该把别的 scope 算成重复：${result.errors.join('\n')}`)
  assert.deepEqual(findNestedCopies(dir, new Set(['core'])), [])
})

test('profile 不存在 / 没有 @capyclaw 目录 → 跳过，不判红', (t) => {
  const missing = path.join(os.tmpdir(), 'definitely-not-a-profile-xyz')
  const skipped = inspectProfile(missing)
  assert.equal(skipped.ok, true)
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.errors.length, 0)

  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-bare-'))
  t.after(() => fs.rmSync(bare, { recursive: true, force: true }))
  const empty = inspectProfile(bare)
  assert.equal(empty.ok, true)
  assert.equal(empty.skipped, true)
})

test('声明 @capyclaw/* 却挂在别的 scope 下 → 判红（2026-11-30 的 @local/skin-clean）', (t) => {
  const { dir, workspace } = makeProfile(t, { packages: { 'skin-clean': '0.2.7' } })
  /* 工作区里再造一份「错名副本」：包自己声明 @capyclaw/skin-clean，却挂到 @local 下 */
  const stray = path.join(workspace, 'stray-skin')
  fs.mkdirSync(stray, { recursive: true })
  fs.writeFileSync(path.join(stray, 'package.json'), JSON.stringify({ name: '@capyclaw/skin-clean', version: '0.1.1' }))
  const localScope = path.join(dir, 'node_modules', '@local')
  fs.mkdirSync(localScope, { recursive: true })
  fs.symlinkSync(stray, path.join(localScope, 'skin-clean'), 'junction')

  const result = inspectProfile(dir)
  assert.equal(result.ok, false, '同一个包名挂两处、且其中一处 scope 是错的——必须报')
  const text = result.errors.join('\n')
  assert.match(text, /@local\/skin-clean/)
  assert.match(text, /@capyclaw\/skin-clean/, '要说清包自己声明的名字')
  assert.match(text, /处置/, '要给出处置办法')
})

test('第三方 scope 里的别名链接不算错名（@local/x → 声明 @jimp/x）', (t) => {
  const { dir, workspace } = makeProfile(t, { packages: { core: '0.3.7' } })
  const aliased = path.join(workspace, 'jimp-tool')
  fs.mkdirSync(aliased, { recursive: true })
  fs.writeFileSync(path.join(aliased, 'package.json'), JSON.stringify({ name: '@jimp/core', version: '1.0.0' }))
  const localScope = path.join(dir, 'node_modules', '@local')
  fs.mkdirSync(localScope, { recursive: true })
  fs.symlinkSync(aliased, path.join(localScope, 'jimp-core'), 'junction')

  const result = inspectProfile(dir)
  assert.equal(result.ok, true, `别家 scope 的别名不是我们的卫生问题：${result.errors.join('\n')}`)
})

test('真 profile（显式开启才跑）：@capyclaw 下不该有实体副本', {
  skip: process.env.CAPYCLAW_TEST_REAL_PROFILE === '1'
    ? false
    : '本机真实 profile 检查走 npm run check:profile，避免单测依赖机器状态',
}, (t) => {
  const real = process.env.CAPYCLAW_PROFILE_DIR || defaultProfileDir()
  if (!fs.existsSync(real)) {
    t.skip(`本机没有 profile：${real}`)
    return
  }
  const result = inspectProfile(real)
  assert.equal(
    result.ok,
    true,
    `真 profile 有卫生问题（${real}）：\n${result.errors.join('\n')}`,
  )
})
