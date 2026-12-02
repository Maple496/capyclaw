/**
 * Canvas 桥存储 facade：通用版本化会话来自 @capyclaw/document-workbench，
 * 本文件只保留 doc 的初始文档与摘要投影。
 */
import { DocumentSession, OWNER_TTL } from '@capyclaw/document-workbench/session'
import { FileBridgeBackend } from './backends/file-backend.mjs'
import { EMPTY_DOC } from './doc.mjs'
import { wordCountOf, elementStats } from '../../core/doc.js'
import { CANVAS_SHAPE } from './shape.mjs'

export * from './sanitize.mjs'
export { OWNER_TTL, FileBridgeBackend }
export { CANVAS_SHAPE, projectCanvasCheckpoint } from './shape.mjs'

export class BridgeStore extends DocumentSession {
  constructor(fileOrOptions) {
    let backend
    if (typeof fileOrOptions === 'string') backend = new FileBridgeBackend(fileOrOptions)
    else if (fileOrOptions && fileOrOptions.backend) backend = fileOrOptions.backend
    else throw new Error('BridgeStore 需要 file 路径或 backend')

    super({
      backend,
      initialDoc: EMPTY_DOC(),
      documentKey: 'doc',
      stateCompact: true,
      /* 形状标签随 checkpoint 写入；列表业务字段由 backend 的 project 声明叠加。 */
      shape: CANVAS_SHAPE,
      summary: (doc) => {
        const stats = elementStats(doc.doc)
        return {
          words: wordCountOf(doc.doc),
          elements: stats.text + stats.table + stats.image + stats.other,
        }
      },
      checkpointDocument: () => ({ header: [], main: [], footer: [] }),
    })
  }
}
