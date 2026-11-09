/**
 * 极光皮肤的单测：不依赖浏览器，覆盖三类容易悄悄坏掉的东西。
 *
 *   1. token 完整性 —— 每个 token 明暗双值、颜色合法、数量足以覆盖界面；
 *   2. 可读性 —— 关键前景/背景组合的 WCAG 对比度；
 *   3. 宿主配置收敛 —— config 由用户手写，任何脏值都要被夹回合法范围。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { DEFAULTS, INTENSITY, SKIN, TOKENS } from '../src/skin.mjs'
import { normalizeConfig, tolerateDuplicateMount } from '../src/index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(HERE, '../src')
const COLOR_RE = /^(#[0-9a-fA-F]{6}|rgba?\([^)]*\)|transparent)$/

/** #rrggbb → WCAG 相对亮度。 */
function luminance(hex) {
  const value = hex.replace('#', '')
  const channels = [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16) / 255)
  const linear = channels.map((channel) => (
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  ))
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

function contrast(foreground, background) {
  const a = luminance(foreground)
  const b = luminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

test('token 表：名字、双模式、颜色格式、覆盖量', () => {
  const names = Object.keys(TOKENS)
  assert.ok(names.length >= 70, `token 只有 ${names.length} 个，覆盖不足`)
  for (const [name, modes] of Object.entries(TOKENS)) {
    assert.match(name, /^--dsw-/, `非法 token 名 ${name}`)
    assert.ok(modes && typeof modes === 'object', `${name} 缺少明暗模式对象`)
    for (const mode of ['light', 'dark']) {
      assert.equal(typeof modes[mode], 'string', `${name}.${mode} 缺失`)
      assert.match(modes[mode], COLOR_RE, `${name}.${mode} 不是合法颜色：${modes[mode]}`)
    }
  }
  assert.equal(TOKENS['--dsw-alias-bg-base'].light, 'transparent')
  assert.equal(TOKENS['--dsw-alias-bg-base'].dark, 'transparent')
})

test('可读性：正文、次级文字与品牌色达到 WCAG AA', () => {
  const cases = [
    ['暗色正文', TOKENS['--dsw-alias-label-primary'].dark, TOKENS['--dsw-alias-bg-layer-1'].dark, 7],
    ['暗色次级', TOKENS['--dsw-alias-label-secondary'].dark, TOKENS['--dsw-alias-bg-layer-1'].dark, 4.5],
    ['暗色品牌', TOKENS['--dsw-alias-brand-primary'].dark, TOKENS['--dsw-alias-bg-layer-1'].dark, 4.5],
    ['亮色正文', TOKENS['--dsw-alias-label-primary'].light, TOKENS['--dsw-alias-bg-layer-1'].light, 7],
    ['亮色次级', TOKENS['--dsw-alias-label-secondary'].light, TOKENS['--dsw-alias-bg-layer-1'].light, 4.5],
    ['亮色品牌', TOKENS['--dsw-alias-brand-primary'].light, TOKENS['--dsw-alias-bg-layer-1'].light, 4.5],
    ['主按钮暗色', TOKENS['--dsw-alias-label-primary-foreground'].dark, TOKENS['--dsw-alias-button-primary-fill'].dark, 4.5],
    ['主按钮亮色', TOKENS['--dsw-alias-label-primary-foreground'].light, TOKENS['--dsw-alias-button-primary-fill'].light, 4.5],
  ]
  for (const [label, foreground, background, minimum] of cases) {
    const ratio = contrast(foreground, background)
    assert.ok(ratio >= minimum, `${label} 对比度 ${ratio.toFixed(2)} < ${minimum}`)
  }
})

test('强度档位与缺省值都在允许区间内', () => {
  assert.equal(DEFAULTS.enabled, true)
  assert.ok(DEFAULTS.intensity >= INTENSITY.min && DEFAULTS.intensity <= INTENSITY.max)
  for (const [name, value] of Object.entries(INTENSITY.presets)) {
    assert.ok(value >= INTENSITY.min && value <= INTENSITY.max, `${name} 越界：${value}`)
  }
})

test('宿主配置收敛：脏值全部夹回合法范围', () => {
  assert.deepEqual(normalizeConfig(undefined), { enabled: true, intensity: 1 })
  assert.deepEqual(normalizeConfig(null), { enabled: true, intensity: 1 })
  assert.deepEqual(normalizeConfig({ enabled: false , intensity: 99 }), { enabled: false, intensity: 1.6 })
  assert.deepEqual(normalizeConfig({ enabled: 'no', intensity: -3 }), { enabled: true, intensity: 0.4 })
  assert.deepEqual(normalizeConfig({ enabled: true, intensity: 'abc' }), { enabled: true, intensity: 1 })
})

test('重复挂载：只吞 E_DUP_PLUGIN，返回空 disposer，其它错误继续抛', () => {
  const warnings = []
  const logger = { warn: (message) => warnings.push(message) }

  const duplicate = Object.assign(new Error('dup'), { code: 'E_DUP_PLUGIN' })
  const applyDuplicate = tolerateDuplicateMount({ apply: () => { throw duplicate } }, logger)
  const dispose = applyDuplicate({}, {})
  assert.equal(typeof dispose, 'function')
  assert.equal(typeof dispose(), 'undefined')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /重复挂载/)

  const capability = Object.assign(new Error('missing'), { code: 'E_CAP_MISSING' })
  const applyCapability = tolerateDuplicateMount({ apply: () => { throw capability } }, logger)
  assert.throws(() => applyCapability({}, {}), /missing/)

  let calls = 0
  const applyOnce = tolerateDuplicateMount({
    apply: () => {
      calls += 1
      return () => { calls -= 1 }
    },
  }, logger)
  const normalDispose = applyOnce({}, {})
  assert.equal(calls, 1)
  normalDispose()
  assert.equal(calls, 0)
})

test('浏览器半模板保留构建占位符与关键挂载点', () => {
  const template = fs.readFileSync(path.join(SRC, 'client.template.js'), 'utf8')
  for (const placeholder of ['__SKIN_TOKENS__', '__SKIN_DEFAULTS__', '__SKIN_INTENSITY__']) {
    assert.equal(template.split(placeholder).length - 1, 1, `${placeholder} 应出现一次`)
  }
  assert.match(template, /settings\.general\.item/)
  assert.match(template, /theme\.overrideTokens/)
  assert.match(template, /localStorage/)
})

test('包元信息与文案一致', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(SRC, 'package.json'), 'utf8'))
  const zh = JSON.parse(fs.readFileSync(path.join(SRC, 'locale/zh.json'), 'utf8'))
  const en = JSON.parse(fs.readFileSync(path.join(SRC, 'locale/en.json'), 'utf8'))
  assert.equal(pkg.name, SKIN.id)
  assert.equal(pkg.version, SKIN.version)
  assert.equal(pkg.meta.title, SKIN.title)
  assert.equal(zh.meta.title, SKIN.title)
  assert.equal(en.meta.title, SKIN.titleEn)
  assert.ok(fs.statSync(path.join(SRC, 'icon.svg')).size < 256 * 1024)
})
