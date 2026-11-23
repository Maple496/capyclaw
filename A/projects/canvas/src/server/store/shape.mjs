/**
 * Canvas 存储适配层的形状声明（M5 / checkpoint 投影通用化）。
 *
 * 内核（document-workbench / work-store）默认只回通用信封 {name,ts,createdAt,size,meta}；
 * Canvas 的会话协议字段与业务摘要（words/elements）在这里显式声明，再传给内核。
 * CANVAS_SHAPE 随 checkpoint 写入作形状标签；旧 payload 无标签时按字段存在性兼容读取。
 */
import { sessionCheckpointFields } from '@capyclaw/document-workbench/store/projection'

export const CANVAS_SHAPE = 'canvas.doc'

/** checkpoint 列表投影：传给 backendFor / FileStateBackend 的 project（形状声明）。 */
export function projectCanvasCheckpoint(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const out = sessionCheckpointFields(p)
  /* 业务摘要：payload 里实际存在才附带（summary 写入），不造零值。 */
  if ('words' in p) out.words = p.words | 0
  if ('elements' in p) out.elements = p.elements | 0
  return out
}