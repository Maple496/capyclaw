/**
 * 基石层「引用 → 本机路径」唯一适配器的测试。
 *
 * 这一层存在的理由就是**不许各套件各写一份**，所以测试盯的也是"契约会不会被绕过"：
 * 缺服务时绝不静默返回原字符串（否则用户以为带上了附件、实际没带）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ASSET_REF_PREFIX,
  FILE_CENTER_MISSING,
  FILE_REF_PREFIX,
  hasFileService,
  isFileRef,
  materializeRef,
  materializeRefs,
  refKind,
} from '../lib/files.mjs'

/** 最小文件中心替身：只实现 materialize，按 ref 生成路径并记账。 */
function fakeFiles({ fail = null, noPath = false } = {}) {
  const calls = []
  return {
    calls,
    materialize(ref, options) {
      calls.push({ ref, options })
      if (fail) throw fail
      return noPath ? {} : { path: `/tmp/${String(ref).replace(/^@(?:file|asset)\//, '')}.bin`, reused: false }
    },
  }
}

test('isFileRef 认两种引用前缀，不认普通路径', () => {
  assert.equal(FILE_REF_PREFIX, '@file/')
  assert.equal(ASSET_REF_PREFIX, '@asset/')
  assert.equal(isFileRef('@file/f_abc'), true)
  assert.equal(isFileRef('@asset/deadbeef'), true)
  assert.equal(isFileRef('/home/user/a.pptx'), false)
  assert.equal(isFileRef('C:\\tmp\\a.pptx'), false)
  assert.equal(isFileRef(''), false)
  assert.equal(isFileRef(null), false)
  assert.equal(isFileRef(42), false)
})

test('refKind 区分具名引用与内容寻址引用', () => {
  assert.equal(refKind('@file/f_abc'), 'file')
  assert.equal(refKind('@asset/deadbeef'), 'asset')
  assert.equal(refKind('/tmp/a'), null)
})

test('hasFileService 只认带 materialize 的对象', () => {
  assert.equal(hasFileService({ materialize() {} }), true)
  assert.equal(hasFileService({ put() {} }), false)
  assert.equal(hasFileService(null), false)
})

test('materializeRef：普通路径原样穿过，不碰文件中心', async () => {
  const files = fakeFiles()
  const out = await materializeRef(files, 'C:\\tmp\\a.pptx')
  assert.equal(out.path, 'C:\\tmp\\a.pptx')
  assert.equal(out.ref, null)
  assert.equal(files.calls.length, 0, '非引用不该调物化')
})

test('materializeRef：引用走物化，并把 dir 透传下去', async () => {
  const files = fakeFiles()
  const out = await materializeRef(files, '@file/f_abc', { dir: 'C:\\deliver' })
  assert.equal(out.path, '/tmp/f_abc.bin')
  assert.equal(out.ref, '@file/f_abc')
  assert.deepEqual(files.calls, [{ ref: '@file/f_abc', options: { dir: 'C:\\deliver' } }])
})

test('materializeRef：file-center 缺席时抛 FILE_CENTER_MISSING，不静默返回原串', async () => {
  await assert.rejects(
    () => materializeRef(null, '@file/f_abc'),
    (error) => {
      assert.equal(error.code, FILE_CENTER_MISSING)
      assert.equal(error.ref, '@file/f_abc')
      assert.match(error.message, /文件中心引用/)
      assert.match(error.hint, /file-center/)
      return true
    },
  )
})

test('materializeRef：物化没给出路径时判失败，不当成成功', async () => {
  await assert.rejects(
    () => materializeRef(fakeFiles({ noPath: true }), '@asset/abc'),
    (error) => error.code === 'FILE_MATERIALIZE_FAILED',
  )
})

test('materializeRef：物化本身抛错时原样上抛（由调用方决定怎么翻译）', async () => {
  const boom = Object.assign(new Error('磁盘满了'), { code: 'ENOSPC' })
  await assert.rejects(() => materializeRef(fakeFiles({ fail: boom }), '@file/f_abc'), /磁盘满了/)
})

test('materializeRefs：保持输入顺序，混合路径与引用', async () => {
  const files = fakeFiles()
  const out = await materializeRefs(files, ['C:\\tmp\\local.pdf', '@file/f_9'])
  assert.deepEqual(out.paths, ['C:\\tmp\\local.pdf', '/tmp/f_9.bin'])
  assert.deepEqual(out.refs, [null, '@file/f_9'])
  assert.equal(out.items.length, 2)
  assert.equal(files.calls.length, 1, '只有引用那条需要物化')
})

test('materializeRefs：一条失败整批失败（缺一个附件比错发一封邮件便宜）', async () => {
  /* 前面的本机路径能穿过，第二条第引用因服务缺席失败——整批不该返回半个结果。 */
  await assert.rejects(
    () => materializeRefs(null, ['C:\\tmp\\ok.pdf', '@file/f_1', '@file/f_2']),
    (error) => error.code === FILE_CENTER_MISSING,
  )
})

test('materializeRefs：非数组输入当空清单处理，不抛错', async () => {
  assert.deepEqual(await materializeRefs(null, undefined), { paths: [], items: [], refs: [] })
})

test('materializeRefs：同步返回的服务也能用（不强制 async）', async () => {
  const sync = { materialize: (ref) => ({ path: `/sync/${ref.slice(6)}` }) }
  const out = await materializeRefs(sync, ['@file/f_x'])
  assert.deepEqual(out.paths, ['/sync/f_x'])
})