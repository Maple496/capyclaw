/**
 * 引用交接助手 —— 最小闭环的边缘物化原语（docs/suite-interop-standard.md §B/§E）。
 *
 * 套件之间只传 artifactId / assetRef；字节只在两端物化：
 *   生产端：registerBytesArtifact / registerFileArtifact  （字节 → ctx.assets.put → 信封）
 *   消费端：materializeArtifact                            （信封 → ctx.assets.get → 本机临时文件）
 *
 * 解耦：putAsset / getAsset 以**注入**方式传入（通常接 ctx.assets.put / ctx.assets.get），
 * 本模块不 import asset-service，也不 import 任何具体套件。store 是 ctx.workStore 句柄。
 * 这样 browser 上传边缘只需 materializeArtifact 拿到本机路径，再交给 browser_upload，
 * browser 套件本身完全不知道 work-store / 信封的存在。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { ARTIFACT_EXT, assetIdOf, mimeFor } from './envelope.mjs'

/**
 * 字节 → 产物信封。putAsset(buffer, mime) → { id }（内容寻址 blob 仓）。
 * @param {object} store ctx.workStore
 * @param {(buf: Buffer, mime: string) => Promise<{id: string}>} putAsset
 * @param {Buffer|Uint8Array|string} bytes
 * @param {object} input 信封输入（type 必填；title/producer/workId/sessionId/lineage/meta…）
 */
export async function registerBytesArtifact(store, putAsset, bytes, input = {}) {
  if (!store || typeof store.registerArtifact !== 'function') throw new Error('registerBytesArtifact 需要 ctx.workStore 句柄')
  if (typeof putAsset !== 'function') throw new Error('registerBytesArtifact 需要注入 putAsset（如 ctx.assets.put）')
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const mime = input.mime || mimeFor(input.type)
  const asset = await putAsset(buf, mime)
  const id = String(asset?.id ?? '').toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error(`putAsset 未返回合法 sha256 id：${asset?.id}`)
  return store.registerArtifact({ ...input, assetRef: `@asset/${id}`, mime })
}

/**
 * 本机文件 → 产物信封（ppt_export_pptx 产出 path 后走这里）。
 * 缺省 title 取文件名。读文件字节 → putAsset → registerArtifact。
 */
export async function registerFileArtifact(store, putAsset, filePath, input = {}) {
  const bytes = await fs.promises.readFile(filePath)
  return registerBytesArtifact(store, putAsset, bytes, {
    title: input.title || path.basename(String(filePath)),
    ...input,
  })
}

/**
 * 产物信封 → 本机临时文件（browser 上传边缘走这里）。
 * getAsset(sha) → { data, contentType }（或直接返回 Buffer）。
 * 返回 { path, envelope }；path 是写好的本机文件，可直接交给 browser_upload。
 * options.dir 缺省新建临时目录；options.name/ext 可覆盖文件名。
 */
export async function materializeArtifact(store, getAsset, artifactId, options = {}) {
  if (!store || typeof store.getArtifact !== 'function') throw new Error('materializeArtifact 需要 ctx.workStore 句柄')
  if (typeof getAsset !== 'function') throw new Error('materializeArtifact 需要注入 getAsset（如 ctx.assets.get）')
  const envelope = store.getArtifact(artifactId)
  if (!envelope) throw new Error(`产物不存在: ${artifactId}`)
  const sha = assetIdOf(envelope.assetRef)
  const got = await getAsset(sha)
  const data = got?.data ?? got
  if (!data) throw new Error(`blob 仓缺少字节: ${sha}`)
  const dir = options.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-artifact-'))
  fs.mkdirSync(dir, { recursive: true })
  const ext = options.ext ?? ARTIFACT_EXT[envelope.type] ?? ''
  const name = options.name || `${envelope.artifactId}${ext}`
  const file = path.join(dir, name)
  await fs.promises.writeFile(file, data)
  return { path: file, envelope }
}
