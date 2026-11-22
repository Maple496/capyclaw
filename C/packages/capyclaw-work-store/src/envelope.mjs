/**
 * 产物信封（artifact envelope）—— 套件间数据交流的「引用交接」标准。
 * 规范见 docs/suite-interop-standard.md §B。
 *
 * 两层模型：
 *   raw asset  = 内容寻址字节（ctx.assets，`@asset/<sha256>`），无类型语义；
 *   artifact   = 逻辑产物信封 {artifactId,type,assetRef,producer,lineage,…}，带类型/来源/谱系。
 *
 * 解耦总原则：套件之间只交接 artifactId / assetRef（引用），不传字节；字节只在边缘
 * 物化（生产端 putAsset、消费端 materialize）。本模块是**纯函数、套件无关**，
 * 不 import asset-service / work-store / 任何具体套件——只定义契约形状。
 */
import { randomUUID } from 'node:crypto'

/** 产物类型词表 → 缺省 MIME。新增类型在此登记；编排器只认 type，不认套件。 */
export const ARTIFACT_TYPES = Object.freeze({
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
  html: 'text/html',
  markdown: 'text/markdown',
  text: 'text/plain',
  json: 'application/json',
  csv: 'text/csv',
  image: 'image/png',
  video: 'video/mp4',
  audio: 'audio/mpeg',
  zip: 'application/zip',
})

/** type → 消费端物化时的缺省文件扩展名。 */
export const ARTIFACT_EXT = Object.freeze({
  pptx: '.pptx', docx: '.docx', xlsx: '.xlsx', pdf: '.pdf', html: '.html',
  markdown: '.md', text: '.txt', json: '.json', csv: '.csv', image: '.png',
  video: '.mp4', audio: '.mp3', zip: '.zip',
})

const ASSET_REF = /^@asset\/([a-f0-9]{64})$/i
const MEDIA_REF = /^@media\/([a-f0-9]{8,64})$/i

function parseJson(text, fallback) {
  try { return JSON.parse(text) } catch { return fallback }
}

/** 是否是一个合法的 blob 引用（@asset/<sha256> 或历史别名 @media/<sha>）。 */
export function isAssetRef(text) {
  return typeof text === 'string' && (ASSET_REF.test(text.trim()) || MEDIA_REF.test(text.trim()))
}

/** 规范化引用：接受 @asset 与 @media 别名，统一成 `@asset/<小写 sha>`。非法即抛错。 */
export function normalizeAssetRef(ref) {
  const s = String(ref ?? '').trim()
  let m = ASSET_REF.exec(s)
  if (m) return `@asset/${m[1].toLowerCase()}`
  m = MEDIA_REF.exec(s)
  if (m) return `@asset/${m[1].toLowerCase()}`
  throw new Error(`非法 assetRef（需 @asset/<sha256>）：${ref}`)
}

/** 从引用取出裸 blob id（小写 sha）。 */
export function assetIdOf(ref) {
  return normalizeAssetRef(ref).slice('@asset/'.length)
}

/** 生成一个产物信封 id（art_ 前缀 + 20 位 hex）。 */
export function makeArtifactId() {
  return `art_${randomUUID().replace(/-/g, '').slice(0, 20)}`
}

/** type 的缺省 MIME；未登记类型回退 octet-stream。 */
export function mimeFor(type, fallback = 'application/octet-stream') {
  return ARTIFACT_TYPES[String(type)] || fallback
}

/** 规范化谱系：parent（上一版信封 id）/ root（逻辑产物根 id）/ stepId（编排步骤）/ sources（素材引用）。 */
export function normalizeLineage(lineage) {
  const src = lineage && typeof lineage === 'object' ? lineage : {}
  const sources = Array.isArray(src.sources) ? src.sources.map(normalizeAssetRef) : []
  return {
    parent: src.parent ? String(src.parent) : '',
    root: src.root ? String(src.root) : '',
    stepId: src.stepId ? String(src.stepId) : '',
    sources,
  }
}

/**
 * 校验 + 规范化注册输入，返回落库前的干净形状（id/version/时间戳由存储层补）。
 * 必填 type（须在词表内）与 assetRef；其余可选。未知类型/非法引用直接抛错。
 */
export function normalizeEnvelopeInput(input = {}) {
  const type = String(input.type ?? '').trim()
  if (!ARTIFACT_TYPES[type]) {
    throw new Error(`未知产物类型: ${type || '(空)'}（词表见 ARTIFACT_TYPES：${Object.keys(ARTIFACT_TYPES).join(', ')}）`)
  }
  const assetRef = normalizeAssetRef(input.assetRef)
  return {
    type,
    mime: String(input.mime || mimeFor(type)),
    assetRef,
    title: String(input.title ?? ''),
    producer: String(input.producer ?? ''),
    producerSuite: String(input.producerSuite ?? ''),
    workId: String(input.workId ?? ''),
    sessionId: String(input.sessionId ?? ''),
    lineage: normalizeLineage(input.lineage),
    meta: input.meta && typeof input.meta === 'object' ? input.meta : {},
  }
}

/** 把一行 artifacts 记录整理成对外信封形状（lineage/meta 解析成对象）。 */
export function shapeArtifact(row) {
  if (!row) return null
  return {
    artifactId: row.id,
    type: row.type,
    mime: row.mime,
    assetRef: row.asset_ref,
    title: row.title || '',
    producer: row.producer || '',
    producerSuite: row.producer_suite || '',
    workId: row.work_id || '',
    sessionId: row.session_id || '',
    version: row.version,
    lineage: parseJson(row.lineage, {}),
    meta: parseJson(row.meta, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  }
}
