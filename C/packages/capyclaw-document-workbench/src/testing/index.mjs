/** 测试工具：内存 backend 与 fake editor adapter，供框架自身和消费者做一致性测试。 */
import { projectCheckpoint } from '../store/projection.mjs'

export function createMemoryBackend({ initialDoc = {}, project = null } = {}) {
  let state = null
  const journal = []
  const checkpoints = new Map()
  return {
    dir: '',
    file: '',
    journalFile: '',
    checkpointDir: '',
    lastStateError: null,
    readState() {
      return state ? structuredClone(state) : null
    },
    writeState(doc) {
      state = structuredClone(doc)
    },
    appendJournal(event) {
      journal.push({ ...structuredClone(event), ts: Date.now() / 1000 })
    },
    journalTail(limit = 8) {
      return journal.slice(-limit).map((event) => structuredClone(event))
    },
    writeCheckpoint(name, payload) {
      checkpoints.set(name, structuredClone(payload))
    },
    listCheckpoints() {
      return [...checkpoints.values()]
        .map((raw) => {
          const payload = raw && typeof raw === 'object' ? raw : {}
          /* 通用信封（V2-5）：业务字段由 project（套件声明）叠加，与 FileStateBackend 同契约。 */
          const base = {
            name: payload.name,
            ts: Date.parse(payload.createdAt) || 0,
            createdAt: payload.createdAt,
            size: Buffer.byteLength(JSON.stringify(raw ?? null), 'utf8'),
            meta: payload.meta && typeof payload.meta === 'object' ? payload.meta : {},
          }
          return projectCheckpoint(payload, base, project)
        })
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    },
    readCheckpoint(name) {
      const payload = checkpoints.get(name)
      if (!payload) throw new Error('checkpoint 不存在: ' + name)
      return structuredClone(payload)
    },
    initialDoc,
  }
}

export function createFakeEditorAdapter({
  document = {},
  applyCommand = (doc) => doc,
  renderScreenshot = async () => 'data:image/png;base64,eA==',
} = {}) {
  let current = structuredClone(document)
  const listeners = new Set()
  return {
    isMounted: () => true,
    load(value) { current = structuredClone(value) },
    dump() { return structuredClone(current) },
    async apply(commands) {
      for (const command of commands || []) current = await applyCommand(current, command)
      return (commands || []).length
    },
    async applyUi(commands) { return (commands || []).length },
    onChange(handler) {
      listeners.add(handler)
      return () => listeners.delete(handler)
    },
    async renderScreenshot(opts) { return renderScreenshot(opts) },
    emitChange() { for (const handler of listeners) handler() },
    get document() { return current },
  }
}
