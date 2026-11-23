/**
 * SqliteStateBackend：实现 @capyclaw/document-workbench 的 FileStateBackend 同接口，
 * 但把状态/journal/checkpoint 落进 work-store（SQLite），而不是文件。
 *
 * DocumentSession 只通过这组方法访问持久化（全可选链），所以换后端上层零改：
 *   readState / writeState / flush / appendJournal / journalTail /
 *   writeCheckpoint / readCheckpoint / listCheckpoints
 * 文件专属旋钮（fsyncEvery / journalMaxBytes / tmp+rename）在这里自然退役——
 * WAL 自带崩溃安全，journal 轮转交给底座。
 *
 * 刻意不 import document-workbench：底座只依赖 plugin-kit/foundation，
 * 接口形状与 FileStateBackend 对齐即可，谁消费谁适配（低耦合）。
 */

const CHECKPOINT_NAME = /^[a-zA-Z0-9._-]{1,64}$/
function checkpointName(name) {
  const safe = String(name || '')
  if (!CHECKPOINT_NAME.test(safe)) throw new Error('checkpoint 名称必须是 1-64 位字母/数字/._-')
  return safe
}

export function createSqliteBackend({ store, workId, initialDoc = {}, transform = null, project = null }) {
  if (!store) throw new Error('createSqliteBackend 需要 store')
  if (!workId) throw new Error('createSqliteBackend 需要 workId')
  const id = String(workId)

  return {
    /* DocumentSession 会读这几个路径做展示；DB 形态没有文件，给空串。 */
    dir: '',
    file: '',
    journalFile: '',
    checkpointDir: '',
    initialDoc,
    lastStateError: null,
    workId: id,

    readState() {
      this.lastStateError = null
      let state
      try {
        state = store.readState(id)
      } catch (error) {
        this.lastStateError = { code: 'STATE_IO', message: error.message }
        return null
      }
      if (state == null) return null
      if (typeof state !== 'object') {
        this.lastStateError = { code: 'STATE_CORRUPT', message: '状态不是对象' }
        return null
      }
      return { ...initialDoc, ...state }
    },

    writeState(doc) {
      /* 可选同步净化钩子：落盘前对 doc 做最后一道处理（如把内联 base64 抽进
       * blob 仓、只留引用）。钩子失败不能丢数据——退回原 doc 照常持久化。 */
      let out = doc
      if (typeof transform === 'function') {
        try { out = transform(doc) || doc } catch { out = doc }
      }
      store.writeState(id, out)
    },

    flush() {
      /* WAL 已提交即持久；这里做一次被动 checkpoint 收 WAL，失败不阻塞。 */
      try { store.flush?.() } catch { /* 忽略 */ }
    },

    appendJournal(event) {
      store.appendJournal(id, event)
    },

    journalTail(limit = 8) {
      return store.journalTail(id, limit)
    },

    writeCheckpoint(name, payload) {
      store.writeCheckpoint(id, checkpointName(name), payload)
    },

    readCheckpoint(name) {
      return store.readCheckpoint(id, checkpointName(name))
    },

    listCheckpoints() {
      /* 套件投影（形状声明）透传给 store：内核默认只回通用信封（V2-5）。 */
      return store.listCheckpoints(id, typeof project === 'function' ? { project } : {})
    },
  }
}
