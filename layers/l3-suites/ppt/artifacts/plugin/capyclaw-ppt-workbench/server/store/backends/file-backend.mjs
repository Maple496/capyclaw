/** 文件后端：通用实现来自 @capyclaw/document-workbench/store/file-backend；保留 PPT 的初始文档。
 *
 * `transform`：落盘前对整份状态做一次净化（PPT 用它把内联 base64 图片抽进资产仓、
 * 只留 `/assets/<sha>` 引用）。钩子失败按原样落盘，绝不因为净化丢数据。
 * 这也是**唯一**的持久化路径：每会话一个 deck.json，没有第二份拷贝。
 */
import { FileStateBackend } from '@capyclaw/document-workbench/store/file-backend'
import { getTuning } from '../../tuning.mjs'
import { EMPTY_DOC } from '../doc.mjs'
import { projectPptCheckpoint } from '../shape.mjs'

export class FileBridgeBackend extends FileStateBackend {
  constructor(file, { transform = null } = {}) {
    super(file, {
      initialDoc: EMPTY_DOC(),
      journalMaxBytes: getTuning().journalMaxBytes,
      /* PPT 形状投影显式传入：内核默认只回通用信封，slides/title 由适配层声明。 */
      project: projectPptCheckpoint,
    })
    this.transform = typeof transform === 'function' ? transform : null
  }

  writeState(doc) {
    let out = doc
    if (this.transform) {
      try { out = this.transform(doc) || doc } catch { out = doc }
    }
    return super.writeState(out)
  }
}