/* 顶栏标签唯一真源（tab-store）单测：规则一/规则二/规则三的落点。
 * 规则一：集合只有一份，只有宿主能写（这里就是那一份）。
 * 规则二：只有 admit/close/move 能改，admit 来源白名单四选一
 *（前三客户端可用；running 宿主内部专用，HTTP 端点拒客户端提交——见 host.test）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTabStore, TAB_SOURCES } from '../lib/tab-store.mjs'

function memStore(initial) {
  const map = new Map()
  if (initial) map.set('session-tabs:v1', initial)
  return {
    map,
    getMeta: (k, d) => (map.has(k) ? map.get(k) : d),
    setMeta: (k, v) => { map.set(k, v) },
  }
}

test('白名单恰好四个来源（用户规则，不得增删；running 宿主-only）', () => {
  assert.deepEqual(TAB_SOURCES, ['user-open', 'user-create', 'agent', 'running'])
})

test('admit：四来源均可纳入（store 层），非法/缺失来源一律拒绝', () => {
  const s = createTabStore()
  assert.equal(s.admit('a', 'user-open').ok, true)
  assert.equal(s.admit('b', 'user-create').ok, true)
  assert.equal(s.admit('c', 'agent').ok, true)
  assert.equal(s.admit('d', 'running').ok, true, '规则三：宿主 reconciler 以 running 纳入')
  assert.deepEqual(s.list().ids, ['a', 'b', 'c', 'd'])
  for (const bad of ['host', 'auto', 'mainView', '', undefined, null]) {
    const r = s.admit('bad', bad)
    assert.equal(r.ok, false, `来源 ${String(bad)} 必须被拒`)
  }
  assert.deepEqual(s.list().ids, ['a', 'b', 'c', 'd'], '拒绝的来源不入集合')
  assert.equal(s.admit('', 'agent').ok, false, '空 id 拒绝')
})

test('admit 幂等：已在集合内不改序、不重复', () => {
  const s = createTabStore()
  s.admit('a', 'agent'); s.admit('b', 'agent')
  const r = s.admit('a', 'user-open')
  assert.equal(r.changed, false)
  assert.deepEqual(s.list().ids, ['a', 'b'])
})

test('close：唯一移除路径；未知 id 无副作用', () => {
  const s = createTabStore()
  s.admit('a', 'agent'); s.admit('b', 'agent'); s.admit('c', 'agent')
  assert.equal(s.close('b').changed, true)
  assert.deepEqual(s.list().ids, ['a', 'c'])
  assert.equal(s.close('nope').changed, false)
  assert.deepEqual(s.list().ids, ['a', 'c'])
})

test('move：重排 + 越界钳制 + 未知 id 拒绝', () => {
  const s = createTabStore()
  ;['a', 'b', 'c'].forEach(id => s.admit(id, 'agent'))
  assert.deepEqual(s.move('a', 2).ids, ['b', 'c', 'a'])
  assert.deepEqual(s.move('a', 99).ids, ['b', 'c', 'a'], '越界钳到末尾')
  assert.deepEqual(s.move('a', -5).ids, ['a', 'b', 'c'], '负数钳到首位')
  assert.equal(s.move('zzz', 0).ok, false)
})

test('持久化：有 work-store ⇒ 落 work_meta，新实例还原（重启不丢标签）', () => {
  const store = memStore()
  const s1 = createTabStore(store)
  s1.admit('keep1', 'user-open'); s1.admit('keep2', 'agent')
  s1.move('keep2', 0)
  const s2 = createTabStore(store)
  assert.deepEqual(s2.list().ids, ['keep2', 'keep1'], '重启后序与内容都还原')
  assert.deepEqual(store.map.get('session-tabs:v1').ids, ['keep2', 'keep1'])
})

test('持久化读取去重 + 坏数据降级为空', () => {
  const dup = createTabStore(memStore({ v: 1, ids: ['x', 'x', 'y'] }))
  assert.deepEqual(dup.list().ids, ['x', 'y'])
  const bad = createTabStore(memStore({ v: 1, ids: 'not-an-array' }))
  assert.deepEqual(bad.list().ids, [])
})

test('无 work-store：进程内内存仍是唯一真源（不崩、不丢本次会话内的操作）', () => {
  const s = createTabStore()
  s.admit('m', 'user-create')
  assert.deepEqual(s.list().ids, ['m'])
  s.close('m')
  assert.deepEqual(s.list().ids, [])
})

test('上限 500：防无界增长，保留最近', () => {
  const s = createTabStore()
  for (let i = 0; i < 505; i += 1) s.admit('s-' + i, 'agent')
  const { ids } = s.list()
  assert.equal(ids.length, 500)
  assert.equal(ids[0], 's-5')
  assert.equal(ids[ids.length - 1], 's-504')
})

test('对外只有 list/admit/close/move（无第二写入口）', () => {
  const s = createTabStore()
  assert.deepEqual(Object.keys(s).sort(), ['admit', 'close', 'list', 'move'])
})