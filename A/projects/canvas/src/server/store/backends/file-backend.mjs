/** 文件后端：通用实现来自 @capyclaw/document-workbench/store/file-backend；保留 Canvas 的初始文档。 */
import { FileStateBackend } from '@capyclaw/document-workbench/store/file-backend'
import { getTuning } from '../../tuning.mjs'
import { EMPTY_DOC } from '../doc.mjs'

export class FileBridgeBackend extends FileStateBackend {
  constructor(file) {
    super(file, {
      initialDoc: EMPTY_DOC(),
      journalMaxBytes: getTuning().journalMaxBytes,
    })
  }
}
