/*
 * @capyclaw/skin-aurora 浏览器半最小回归（node --test，无需浏览器/认证）。
 * 用法：node --test test/
 * vm 沙箱加载 client.js；mock document/theme/locale/slots/React/localStorage。
 * 覆盖：apply 安装（样式表/令牌层/属性/设置行/字典）、开关即时还原与持久化、
 *       强度档位与 clamp、dispose 完全还原、重复挂载任意卸载顺序不互相破坏、
 *       跨刷新读回持久化选择、BOOT 注入缺省值、服务缺席降级不崩。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const LOCAL = path.join(__dirname, '..', 'client.js')
const SRC = fs.existsSync(LOCAL) ? LOCAL : path.join(__dirname, '..', '..', '..', 'official', 'capyclaw-skin-aurora', 'client.js')
const CODE = fs.readFileSync(SRC, 'utf8')
const ATTR = 'data-skin-aurora'
const KEY_ENABLED = 'dsh-skin-aurora:enabled'
const KEY_INTENSITY = 'dsh-skin-aurora:intensity'

function makeEnv(opts) {
  opts = opts || {}
  const lsMap = Object.assign({}, opts.ls)
  const localStorage = {
    getItem: k => (Object.prototype.hasOwnProperty.call(lsMap, k) ? lsMap[k] : null),
    setItem: (k, v) => { lsMap[k] = String(v) },
  }
  const tags = []
  const attrs = {}
  const props = {}
  const document = {
    createElement: () => ({
      dataset: {}, textContent: '', removed: false,
      remove() { this.removed = true; const i = tags.indexOf(this); if (i >= 0) tags.splice(i, 1) },
    }),
    head: { appendChild: t => { tags.push(t); return t } },
    documentElement: {
      setAttribute: (k, v) => { attrs[k] = String(v) },
      removeAttribute: k => { delete attrs[k] },
      getAttribute: k => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
      style: {
        setProperty: (k, v) => { props[k] = String(v) },
        removeProperty: k => { delete props[k] },
      },
    },
  }
  const tokenLayers = []
  const theme = {
    overrideTokens: (key, tokens) => {
      const layer = { key, tokens, disposed: false }
      tokenLayers.push(layer)
      return () => { layer.disposed = true }
    },
  }
  const localeRegs = []
  const locale = {
    register: (ns, id, dict) => {
      const reg = { ns, id, dict, disposed: false }
      localeRegs.push(reg)
      return () => { reg.disposed = true }
    },
  }
  const slotRegs = []
  const slotInjects = []
  const slots = {
    inject: (name, fn) => { const un = fn(); slotInjects.push({ name, un }); return un },
    register: (meta, comp) => {
      const reg = { meta, comp, disposed: false }
      slotRegs.push(reg)
      return () => { reg.disposed = true }
    },
  }
  const errors = []
  const React = {
    createElement: (type, p, ...children) => ({ type, props: p || {}, children }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }
  const sandbox = {
    window: { __ModuleLoader__: { load: d => { sandbox.__loaded = d } }, localStorage },
    document,
    console: { error: (...a) => errors.push(a), warn: () => {}, log: () => {} },
  }
  if (opts.boot) sandbox.__DSH_SKIN_AURORA__ = opts.boot
  vm.createContext(sandbox)
  vm.runInContext(CODE, sandbox, { filename: SRC })
  const api = sandbox.__loaded.factory(name => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  })
  function newCtx() {
    const effects = []
    const ctx = {
      get: name => {
        if (name === 'theme') return opts.noTheme ? undefined : theme
        if (name === 'locale') return locale
        if (name === 'slots') return opts.noSlots ? undefined : slots
        return undefined
      },
      effect: (fn, label) => { effects.push({ label, cleanup: fn() }) },
    }
    return {
      ctx, effects,
      dispose: () => { for (let i = effects.length - 1; i >= 0; i -= 1) effects[i].cleanup() },
    }
  }
  return { api, newCtx, lsMap, tags, attrs, props, tokenLayers, localeRegs, slotRegs, slotInjects, errors }
}

function findAll(node, pred, out) {
  out = out || []
  if (Array.isArray(node)) { node.forEach(n => findAll(n, pred, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (node.props && pred(node.props)) out.push(node)
  ;(node.children || []).forEach(c => findAll(c, pred, out))
  return out
}
function renderRow(env) {
  const reg = env.slotRegs[env.slotRegs.length - 1]
  return reg.comp({ t: k => k })
}
const findSwitch = tree => findAll(tree, p => p.role === 'switch')[0]
const findSeg = (tree, level) => findAll(tree, p => p.className === 'ska-segBtn' && p.key === level)[0]
const activeLayers = env => env.tokenLayers.filter(l => !l.disposed)

test('apply 安装样式表/令牌层/属性/字典/设置行', () => {
  const env = makeEnv()
  assert.strictEqual(env.api.inject.join(','), 'theme,locale,slots')
  const m = env.newCtx()
  env.api.apply(m.ctx)
  assert.strictEqual(env.tags.length, 1)
  assert.strictEqual(env.tags[0].dataset.plugin, '@capyclaw/skin-aurora')
  assert.ok(env.tags[0].textContent.includes(ATTR))
  assert.strictEqual(env.attrs[ATTR], 'on')
  assert.strictEqual(activeLayers(env).length, 1)
  assert.strictEqual(env.props['--ska-a'], '18%')
  assert.strictEqual(env.localeRegs.length, 2)
  assert.strictEqual(env.slotRegs.length, 1)
  assert.strictEqual(env.slotRegs[0].meta.id, 'skin-aurora')
  const sw = findSwitch(renderRow(env))
  assert.ok(sw && sw.props['aria-checked'] === true)
  m.dispose()
})

test('开关关闭立即还原并持久化，再开恢复', () => {
  const env = makeEnv()
  const m = env.newCtx()
  env.api.apply(m.ctx)
  findSwitch(renderRow(env)).props.onClick()
  assert.strictEqual(env.attrs[ATTR], undefined)
  assert.strictEqual(activeLayers(env).length, 0)
  assert.strictEqual(env.lsMap[KEY_ENABLED], '0')
  findSwitch(renderRow(env)).props.onClick()
  assert.strictEqual(env.attrs[ATTR], 'on')
  assert.strictEqual(activeLayers(env).length, 1)
  assert.strictEqual(env.lsMap[KEY_ENABLED], '1')
  m.dispose()
})

test('强度档位写预设；localStorage 越界/非法值 clamp 兜底', () => {
  const env = makeEnv()
  const m = env.newCtx()
  env.api.apply(m.ctx)
  findSeg(renderRow(env), 'rich').props.onClick()
  assert.strictEqual(env.lsMap[KEY_INTENSITY], '1.45')
  assert.strictEqual(env.props['--ska-a'], Math.round(18 * 1.45) + '%')
  m.dispose()

  const hi = makeEnv({ ls: { [KEY_INTENSITY]: '99' } })
  const mh = hi.newCtx()
  hi.api.apply(mh.ctx)
  // clamp 到 1.6 后渲染仍量化到最近预设档 rich=1.45（levelOf 语义）
  assert.strictEqual(hi.props['--ska-a'], Math.round(18 * 1.45) + '%')
  mh.dispose()

  const bad = makeEnv({ ls: { [KEY_INTENSITY]: 'abc' } })
  const mb = bad.newCtx()
  bad.api.apply(mb.ctx)
  assert.strictEqual(bad.props['--ska-a'], '18%')
  mb.dispose()
})

test('dispose 完全还原：样式表/属性/内联变量/令牌层/字典/设置行', () => {
  const env = makeEnv()
  const m = env.newCtx()
  env.api.apply(m.ctx)
  m.dispose()
  assert.strictEqual(env.tags.length, 0)
  assert.strictEqual(env.attrs[ATTR], undefined)
  assert.deepStrictEqual(Object.keys(env.props), [])
  assert.strictEqual(activeLayers(env).length, 0)
  assert.ok(env.localeRegs.every(r => r.disposed))
  env.slotInjects.forEach(s => s.un())
  assert.ok(env.slotRegs.every(r => r.disposed))
})

test('重复挂载：先卸载第一份，第二份皮肤与设置行仍可用', () => {
  const env = makeEnv()
  const a = env.newCtx()
  env.api.apply(a.ctx)
  const b = env.newCtx()
  env.api.apply(b.ctx)
  a.dispose()
  assert.strictEqual(env.attrs[ATTR], 'on', '第一份卸载不得摘掉仍在用的属性')
  assert.ok(env.props['--ska-a'], '内联强度变量仍在')
  assert.strictEqual(activeLayers(env).length, 1, '幸存挂载重断言令牌层')
  findSwitch(renderRow(env)).props.onClick()
  assert.strictEqual(env.attrs[ATTR], undefined, 'setSkin 已交接给幸存挂载（非 noop）')
  assert.strictEqual(env.lsMap[KEY_ENABLED], '0')
  findSwitch(renderRow(env)).props.onClick()
  assert.strictEqual(env.attrs[ATTR], 'on')
  b.dispose()
  assert.strictEqual(env.attrs[ATTR], undefined)
  assert.deepStrictEqual(Object.keys(env.props), [])
  assert.strictEqual(activeLayers(env).length, 0)
  assert.strictEqual(env.tags.length, 0)
})

test('重复挂载：先卸载最后安装的一份，同样不破坏幸存者', () => {
  const env = makeEnv()
  const a = env.newCtx()
  env.api.apply(a.ctx)
  const b = env.newCtx()
  env.api.apply(b.ctx)
  b.dispose()
  assert.strictEqual(env.attrs[ATTR], 'on')
  assert.strictEqual(activeLayers(env).length, 1)
  findSwitch(renderRow(env)).props.onClick()
  assert.strictEqual(env.attrs[ATTR], undefined, 'setSkin 交接给先安装的挂载')
  findSwitch(renderRow(env)).props.onClick()
  a.dispose()
  assert.strictEqual(env.attrs[ATTR], undefined)
  assert.deepStrictEqual(Object.keys(env.props), [])
  assert.strictEqual(activeLayers(env).length, 0)
})

test('跨刷新读回持久化选择（关闭状态不弹皮肤）', () => {
  const env = makeEnv()
  const m = env.newCtx()
  env.api.apply(m.ctx)
  findSwitch(renderRow(env)).props.onClick()
  m.dispose()
  const env2 = makeEnv({ ls: env.lsMap })
  const m2 = env2.newCtx()
  env2.api.apply(m2.ctx)
  assert.strictEqual(env2.attrs[ATTR], undefined)
  assert.strictEqual(activeLayers(env2).length, 0)
  assert.strictEqual(findSwitch(renderRow(env2)).props['aria-checked'], false)
  m2.dispose()
})

test('BOOT 注入缺省值生效', () => {
  const env = makeEnv({ boot: { enabled: false, intensity: 0.65 } })
  const m = env.newCtx()
  env.api.apply(m.ctx)
  assert.strictEqual(env.attrs[ATTR], undefined)
  assert.strictEqual(env.props['--ska-a'], Math.round(18 * 0.65) + '%')
  m.dispose()
})

test('theme/slots 缺席：报错降级，不装任何资源也不抛', () => {
  const env = makeEnv({ noTheme: true })
  const m = env.newCtx()
  assert.doesNotThrow(() => env.api.apply(m.ctx))
  assert.strictEqual(m.effects.length, 0)
  assert.strictEqual(env.tags.length, 0)
  assert.ok(env.errors.length > 0)
})
