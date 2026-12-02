import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 客户端半边的契约测试：不跑浏览器，用假的 __ModuleLoader__ / React / locale / slots
 * 把 client.js 装一遍，确认它注册的东西和服务端对得上。
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const SOURCE = fs.readFileSync(path.join(HERE, '..', '..', '..', 'official', 'capyclaw-publisher', 'client', 'client.js'), 'utf8')

function makeReact() {
  const createElement = (type, props, ...children) => {
    const flat = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false)
    const resolved = { ...(props || {}) }
    if (flat.length > 0) resolved.children = flat.length === 1 ? flat[0] : flat
    // 函数组件就地展开，这样断言看到的是最终渲染树
    if (typeof type === 'function') return type(resolved)
    return { type, props: resolved, children: flat }
  }
  return {
    createElement,
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: (initial) => ({ current: initial === undefined ? null : initial }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    Fragment: 'Fragment',
  }
}

/** 把 client.js 装进假运行时，返回 { id, module, dictionaries, slots, effects }。 */
function loadClient(language = 'zh') {
  let loaded = null
  const window = {
    __ModuleLoader__: {
      load(definition) {
        loaded = definition
      },
    },
  }
  // client.js 是普通脚本（没有 import/export），可以直接求值。
  const run = new Function('window', SOURCE)
  run(window)

  assert.ok(loaded, 'client.js 没有调用 __ModuleLoader__.load')
  assert.equal(loaded.id, '@capyclaw/publisher')

  const dictionaries = {}
  const slots = []
  const effects = []
  const locale = {
    register(namespace, lang, dict) {
      assert.equal(namespace, 'publisherDrop')
      dictionaries[lang] = dict
      return () => {}
    },
    bind(namespace) {
      return (key) => {
        const active = dictionaries[language] || {}
        return active[key] !== undefined ? active[key] : key
      }
    },
    getSnapshot: () => ({ revision: 1, language }),
    subscribe: () => () => {},
  }
  const ctx = {
    effect(fn) {
      effects.push(fn())
      return () => {}
    },
    locale,
    slots: {
      inject(name, factory) {
        slots.push({ name, factory })
      },
      register(definition, component) {
        return { definition, component }
      },
    },
  }

  const module = loaded.factory((name) => {
    if (name === 'react') return makeReact()
    throw new Error(`unexpected require: ${name}`)
  })
  module.apply(ctx)

  return { id: loaded.id, module, dictionaries, slots, effects, locale, ctx }
}

/** 把渲染树里的纯文本收集出来，方便断言。 */
function textOf(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) textOf(child, out)
    return out
  }
  if (node.children) textOf(node.children, out)
  return out
}

test('client：注册 id、inject 与 plugins.tab 槽位', () => {
  const { id, module, slots } = loadClient()
  assert.equal(id, '@capyclaw/publisher')
  assert.deepEqual(module.inject, ['slots', 'locale'])
  assert.equal(slots.length, 1)
  assert.equal(slots[0].name, 'plugins.tab')

  const rendered = slots[0].factory()
  assert.equal(rendered.definition.name, 'plugins.tab')
  assert.equal(rendered.definition.id, 'publisher-drop')
  assert.equal(rendered.definition.order, 45)
  assert.equal(typeof rendered.definition.label, 'function')
  assert.equal(rendered.definition.label(), '拖拽发布')
})

test('client：中英词典键集完全一致', () => {
  const { dictionaries } = loadClient()
  const en = Object.keys(dictionaries.en).sort()
  const zh = Object.keys(dictionaries.zh).sort()
  assert.deepEqual(zh, en, 'zh 与 en 的键必须一一对应')
  assert.ok(en.length > 50, `词典键数量偏少：${en.length}`)
  for (const key of en) {
    assert.equal(typeof dictionaries.en[key], 'string')
    assert.equal(typeof dictionaries.zh[key], 'string')
    assert.ok(dictionaries.en[key].trim().length > 0, `en.${key} 为空`)
    assert.ok(dictionaries.zh[key].trim().length > 0, `zh.${key} 为空`)
  }
})

test('client：服务端每个 error 码都有对应的本地文案', () => {
  const { dictionaries } = loadClient()
  const block = /const ERROR_KEYS = \{([\s\S]*?)\n {4}\}/.exec(SOURCE)
  assert.ok(block, '找不到 ERROR_KEYS')
  // 键有两种写法：'gate-failed' 与 busy
  const pairs = [...block[1].matchAll(/(?:'([^']+)'|([\w-]+)):\s*'([^']+)'/g)]
    .map((match) => [match[1] || match[2], match[3]])
  assert.ok(pairs.length >= 10, `error 码偏少：${pairs.length}`)

  const serverCodes = ['busy', 'stage-missing', 'gate-failed', 'publish-failed', 'dry-run-failed',
    'unpack-failed', 'empty', 'bad-request', 'internal', 'registry-unreachable', 'publish-corrupted']
  for (const code of serverCodes) {
    const pair = pairs.find(([candidate]) => candidate === code)
    assert.ok(pair, `服务端错误码 ${code} 没有映射`)
    assert.ok(dictionaries.en[pair[1]], `en 缺少 ${pair[1]}`)
    assert.ok(dictionaries.zh[pair[1]], `zh 缺少 ${pair[1]}`)
  }
})

test('client：首屏能渲染出拖拽区，不抛错', () => {
  const { slots } = loadClient()
  const component = slots[0].factory().component
  const tree = component({ install: () => {}, locale: loadClient().locale })

  const texts = textOf(tree).join(' ')
  assert.match(texts, /把插件包拖到这里发布/)
  assert.match(texts, /\.zip/)
  // 首屏是 idle：不该出现发布按钮
  const flat = JSON.stringify(tree)
  assert.equal(flat.includes('发布并更新本机'), false)
  assert.equal(flat.includes('先预演一遍'), false)
})

test('client：隐藏的 file input 存在且接受压缩包', () => {
  const { slots, locale } = loadClient()
  const component = slots[0].factory().component
  const tree = component({ install: () => {}, locale })
  const inputs = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.type === 'input') inputs.push(node)
    if (node.children) walk(node.children)
  }
  walk(tree)
  assert.equal(inputs.length, 1)
  assert.equal(inputs[0].props.type, 'file')
  assert.equal(inputs[0].props.accept, '.zip,.tgz,.tar.gz,.tar,application/zip')
})

test('client：英文界面用英文文案（不混中文）', () => {
  const { slots, locale } = loadClient('en')
  const tree = slots[0].factory().component({ install: () => {}, locale })
  const texts = textOf(tree).join(' ')
  assert.match(texts, /Drop a package to publish/)
  assert.equal(/把插件包/.test(texts), false)
})
