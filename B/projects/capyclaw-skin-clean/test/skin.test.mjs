/**
 * CapyClaw 品牌皮肤的单测：不依赖浏览器，覆盖四类容易悄悄坏掉的东西。
 *
 *   1. 配置收敛 —— config 由用户手写，脏值必须被夹回可放进 CSS 的字符串；
 *   2. 数据源完整性 —— 缺省文案、长度上限、字体与徽标颜色的形状；
 *   3. 清单/文案/patch 一致性 —— 包元信息与 brand.mjs 不许漂移；
 *   4. 成品 —— 浏览器半占位符已替换、缺省值已注入、关键选择器仍在。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { parse as parseYaml } from 'yaml'

import { DEFAULTS, LIMITS, SKIN, STYLE, cleanText, normalizeConfig } from '../src/brand.mjs'
import { tolerateDuplicateMount } from '../src/index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(HERE, '../src')
const OFFICIAL = path.resolve(HERE, '../../../official/capyclaw-skin-clean')

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

test('配置收敛：缺省值与非法输入都落到安全值', () => {
  assert.deepEqual(normalizeConfig(undefined), { brand: 'CapyClaw.com', headline: 'CapyClaw' })
  assert.deepEqual(normalizeConfig(null), { brand: 'CapyClaw.com', headline: 'CapyClaw' })
  assert.deepEqual(normalizeConfig('nope'), { brand: 'CapyClaw.com', headline: 'CapyClaw' })
  assert.deepEqual(normalizeConfig({}), { brand: 'CapyClaw.com', headline: 'CapyClaw' })
  assert.deepEqual(
    normalizeConfig({ brand: 'Acme Co', headline: 'Acme' }),
    { brand: 'Acme Co', headline: 'Acme' },
  )
  // 空串 / 纯空白 / 非字符串 → 缺省值
  assert.deepEqual(normalizeConfig({ brand: '   ', headline: 42 }), {
    brand: 'CapyClaw.com',
    headline: 'CapyClaw',
  })
})

test('配置收敛：去掉会破坏 CSS 字符串的字符并压空白', () => {
  assert.equal(cleanText('  A   "B"  \\ C ', 'fallback', 32), 'A B C')
  assert.equal(cleanText('a\nb\tc', 'fallback', 32), 'a b c')
  // 控制字符被替换成空格后压成单个空格
  assert.equal(cleanText('a\u0000\u0007b', 'fallback', 32), 'a b')
  assert.equal(cleanText('x'.repeat(40), 'fallback', LIMITS.brand), 'x'.repeat(LIMITS.brand))
  assert.equal(cleanText(undefined, 'fallback', 32), 'fallback')
  assert.equal(cleanText('', 'fallback', 32), 'fallback')
})

test('数据源：缺省文案在长度上限内，配色是 6 位 hex', () => {
  for (const key of ['brand', 'headline']) {
    assert.equal(typeof DEFAULTS[key], 'string')
    assert.ok(DEFAULTS[key].trim().length > 0, `${key} 不能为空`)
    assert.ok(DEFAULTS[key].length <= LIMITS[key], `${key} 超过上限 ${LIMITS[key]}`)
  }
  assert.ok(LIMITS.brand >= 16 && LIMITS.headline >= 8, '长度上限过小，正常品牌名会被截断')
  for (const key of ['markFrom', 'markTo', 'logoTile']) {
    assert.match(STYLE[key], /^#[0-9a-f]{6}$/i, `${key} 不是 6 位 hex`)
  }
  assert.ok(STYLE.font.includes('sans-serif'), '字体栈应以 sans-serif 收尾')
  assert.equal(SKIN.bootGlobal, '__DSH_SKIN_CLEAN__')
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

test('清单、文案与 patch 一致', () => {
  const pkg = readJson(path.join(SRC, 'package.json'))
  const zh = readJson(path.join(SRC, 'locale/zh.json'))
  const en = readJson(path.join(SRC, 'locale/en.json'))
  const patch = parseYaml(fs.readFileSync(path.join(SRC, 'cordis.patch.yml'), 'utf8'))

  assert.equal(pkg.name, SKIN.id)
  assert.equal(pkg.version, SKIN.version)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, './index.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert.equal(pkg.dsh.category, 'ui')
  assert.equal(pkg.dsh.platform, 'web')
  assert.ok(pkg.dependencies['@capyclaw/foundation'], '必须依赖 @capyclaw/foundation')
  assert.ok(pkg.engines.dsh, '必须声明 engines.dsh')
  assert.equal(pkg.publishConfig.access, 'public')
  assert.notEqual(pkg.private, true)
  assert.equal(pkg.meta.title, SKIN.title)
  assert.equal(zh.meta.title, SKIN.title)
  assert.equal(en.meta.title, SKIN.titleEn)

  const rows = Array.isArray(patch) ? patch.flatMap((entry) => entry?.insert ?? []) : []
  const skin = rows.find((row) => row.id === 'capyclaw-skin-clean')
  assert.ok(skin, 'patch 缺少皮肤行')
  assert.equal(skin.name, SKIN.id)
  // 公共行（foundation 的 os 内核）只由 @capyclaw/core 声明
  assert.equal(rows.length, 1, '皮肤 patch 应只声明自己那一行')
  assert.deepEqual(skin.config, DEFAULTS)

  assert.ok(fs.statSync(path.join(SRC, 'icon.svg')).size < 256 * 1024)
})

test('logo 资产：可直接内联的纯图形 SVG，不带底色与 title', () => {
  const logo = fs.readFileSync(path.join(SRC, 'logo.svg'), 'utf8')
  assert.ok(logo.trimStart().startsWith('<svg'), 'logo.svg 必须以 <svg 开头')
  assert.match(logo, /viewBox="/, 'logo.svg 必须有 viewBox')
  assert.ok(/<path[\s>]/.test(logo), 'logo.svg 必须含图形 path')
  assert.ok(!/<rect[\s>]/.test(logo), 'logo.svg 不应带铺底矩形（底板由 CSS 提供）')
  assert.ok(!/<title>/.test(logo), 'logo.svg 不应带 <title>（会被读屏念出来，且白占字节）')
  assert.ok(Buffer.byteLength(logo, 'utf8') < 64 * 1024, 'logo.svg 过大，data URI 会拖慢首屏')
})

test('浏览器半模板：占位符各一次，关键选择器仍在', () => {
  const template = fs.readFileSync(path.join(SRC, 'client.template.js'), 'utf8')
  for (const placeholder of ['__SKIN_DEFAULTS__', '__SKIN_STYLE__', '__SKIN_LOGO__']) {
    assert.equal(template.split(placeholder).length - 1, 1, `${placeholder} 应出现一次`)
  }
  for (const marker of [
    '_brandIdentity',
    '_fishHitbox',
    '_railMark',
    '_previewBadge',
    'document.title',
    'MutationObserver',
    '__DSH_SKIN_CLEAN__',
  ]) {
    assert.ok(template.includes(marker), `模板缺少关键实现：${marker}`)
  }
})

test('成品：占位符已替换、缺省值已注入、清单与目录一致', () => {
  const client = fs.readFileSync(path.join(OFFICIAL, 'client/client.js'), 'utf8')
  assert.ok(!client.includes('__SKIN_'), '成品仍含未替换的占位符')
  assert.ok(client.includes(JSON.stringify(DEFAULTS.brand)), '成品缺少缺省字标')
  assert.ok(client.includes(JSON.stringify(DEFAULTS.headline)), '成品缺少缺省标题')
  assert.ok(client.includes('__DSH_SKIN_CLEAN__'), '成品缺少开机全局读取')
  assert.ok(client.includes('data:image/svg+xml;charset=utf-8,'), '成品缺少内联 logo')

  const pkg = readJson(path.join(OFFICIAL, 'package.json'))
  assert.equal(pkg.name, SKIN.id)
  assert.equal(pkg.exports['./client'], './client/client.js')
  assert.equal(pkg.exports['./logo'], './logo.svg')
  for (const file of ['index.js', 'client/client.js', 'brand.mjs', 'cordis.patch.yml', 'icon.svg', 'logo.svg', 'README.md', 'LICENSE']) {
    assert.ok(fs.existsSync(path.join(OFFICIAL, file)), `成品缺少 ${file}`)
  }
})
