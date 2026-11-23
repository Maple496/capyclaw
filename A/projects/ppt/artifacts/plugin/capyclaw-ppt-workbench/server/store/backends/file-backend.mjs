/** 文件后端：通用实现来自 @capyclaw/document-workbench/store/file-backend；保留 PPT 的初始文档。 */
import { FileStateBackend } from '@capyclaw/document-workbench/store/file-backend'
import { getTuning } from '../../tuning.mjs'
import { EMPTY_DOC } from '../doc.mjs'
import { projectPptCheckpoint } from '../shape.mjs'

export class FileBridgeBackend extends FileStateBackend {
  constructor(file) {
    super(file, {
      initialDoc: EMPTY_DOC(),
      journalMaxBytes: getTuning().journalMaxBytes,
      /* PPT 形状投影显式传入：内核默认只回通用信封，slides/title 由适配层声明。 */
      project: projectPptCheckpoint,
    })
  }
}
