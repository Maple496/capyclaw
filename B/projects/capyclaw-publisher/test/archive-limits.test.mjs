/**
 * 解压上限与原子落地的回归（审计修复 1/2）。
 *
 * zip bomb：压缩态很小、解压态巨大——必须在解压这一步就掐断（128MB / 4096 条目），
 * 而不是先吃光内存再报错。materialize：先写 tmp、成功 rename、失败清 tmp，
 * 磁盘上不允许留下半截「看似有效包」的 staging 目录。
 *
 * 大缓冲用例真的会分配 128MB+ 的零字节（Buffer.alloc 惰性分页，代价可控）；
 * 用例串行跑，跑完即释放。staging 沙箱由 fixtures.mjs 统一提供。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { deflateRawSync, gunzipSync, gzipSync } from 'node:zlib'

import { inspectArchive, materialize, storeRoot, unpack } from '../../../official/capyclaw-publisher/server/archive.mjs'
import { makeTarGz } from './fixtures.mjs'

const MAX_UNPACKED_BYTES = 128 * 1024 * 1024
const MAX_ENTRIES = 4096

/** 最小 zip 写入器：支持 stored（method 0）与 deflate（method 8）。解析器不校验 CRC，填 0。 */
function makeZip(files, { method = 0 } = {}) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8')
    const body = Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content), 'utf8')
    const data = method === 8 ? deflateRawSync(body) : body

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(body.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    locals.push(local, nameBuf, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(body.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)

    offset += local.length + nameBuf.length + data.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

test('unzip：stored 条目累计解压字节超过 128MB → 立即拒绝（zip bomb）', () => {
  const big = Buffer.alloc(MAX_UNPACKED_BYTES + 1)
  const half = 64 * 1024 * 1024
  /* 单个条目都不超限，加起来才超——钉死「逐条目累计」而不是「单条目检查」。 */
  const bomb = makeZip([
    { name: 'a.bin', content: big.subarray(0, half) },
    { name: 'b.bin', content: big.subarray(half) },
  ])
  assert.throws(() => unpack(bomb, 'bomb.zip'), /128 MB/)
})

test('unzip：deflate 条目按剩余配额解压，累计超限 → 拒绝（高压缩比炸弹）', () => {
  const chunk = Buffer.alloc(80 * 1024 * 1024)
  const bomb = makeZip([
    { name: 'a.bin', content: chunk },
    { name: 'b.bin', content: chunk },
  ], { method: 8 })
  /* 压缩态只有几十 KB；第一条解出 80MB 后剩余额度 48MB，第二条必须被掐断。 */
  assert.ok(bomb.length < 1024 * 1024, '炸弹的压缩态应该很小')
  assert.throws(() => unpack(bomb, 'bomb.zip'), /128 MB|Cannot create a Buffer/)
})

test('unpack：gzip 解压态超过 128MB → 在 gunzip 这一步就拒绝', () => {
  const bomb = gzipSync(Buffer.alloc(MAX_UNPACKED_BYTES + 1024 * 1024))
  assert.throws(() => unpack(bomb, 'bomb.tgz'), /128 MB|Cannot create a Buffer/)
})

test('unzip：条目数超过 4096 → 立即拒绝', () => {
  const files = Array.from({ length: MAX_ENTRIES + 1 }, (_, index) => ({ name: `f${index}.txt`, content: 'x' }))
  assert.throws(() => unpack(makeZip(files), 'many.zip'), /文件太多/)
})

test('untar：条目数超过 4096 → 立即拒绝', () => {
  const files = Array.from({ length: MAX_ENTRIES + 1 }, (_, index) => ({ name: `f${index}.txt`, content: 'x' }))
  assert.throws(() => unpack(makeTarGz(files), 'many.tgz'), /文件太多/)
})

test('正常 deflate 小包不受配额影响（zip 与裸 tar 往返）', () => {
  const manifest = { name: '@test/zip-ok', version: '2.3.4' }
  const files = [
    { name: 'pkg/package.json', content: JSON.stringify(manifest) },
    { name: 'pkg/index.js', content: 'export const name = "zip-ok"\n' },
  ]
  const zipped = unpack(makeZip(files, { method: 8 }), 'ok.zip')
  assert.equal(zipped.length, 2)
  const fact = inspectArchive(zipped)
  assert.equal(fact.name, '@test/zip-ok')
  assert.equal(fact.version, '2.3.4')
  assert.equal(fact.dir, 'pkg')

  const bareTar = gunzipSync(makeTarGz(files))
  const tarred = unpack(bareTar, 'ok.tar')
  assert.equal(tarred.length, 2)
  assert.equal(inspectArchive(tarred).name, '@test/zip-ok')
})

test('materialize：写失败时清掉 tmp，不留半截目录', async () => {
  /* pkg/a 先是文件，pkg/a/b.txt 又要求它是目录 → 必然写失败。 */
  const entries = [
    { path: 'pkg/a', data: Buffer.from('file') },
    { path: 'pkg/a/b.txt', data: Buffer.from('conflict') },
  ]
  await assert.rejects(materialize(entries, 'pkg'))
  const root = storeRoot()
  const leftovers = fs.existsSync(root) ? fs.readdirSync(root) : []
  assert.deepEqual(leftovers, [], '失败后 staging 根目录必须空空如也（无正式目录、无 .tmp- 残骸）')
})

test('materialize：成功路径只留正式目录，无 .tmp- 残骸', async () => {
  const entries = [
    { path: 'pkg/package.json', data: Buffer.from('{"name":"@test/atomic","version":"0.1.0"}') },
    { path: 'pkg/index.js', data: Buffer.from('export const name = "atomic"\n') },
  ]
  const dir = await materialize(entries, 'pkg')
  assert.ok(fs.existsSync(path.join(dir, 'package.json')))
  assert.ok(fs.existsSync(path.join(dir, 'index.js')))

  const names = fs.readdirSync(storeRoot())
  assert.equal(names.length, 1)
  assert.ok(!names[0].includes('.tmp-'), '正式目录名不应带 tmp 标记')
  assert.equal(path.join(storeRoot(), names[0], 'pkg'), dir)
  await fs.promises.rm(path.dirname(dir), { recursive: true, force: true })
})