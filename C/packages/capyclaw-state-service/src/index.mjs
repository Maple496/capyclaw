/**
 * @capyclaw/state-service —— 插件运行状态标准件。
 *
 * 提供：
 *   - FileStateBackend：原子 JSON 状态 + append-only journal（2MB 轮转）+ 命名 checkpoint
 *   - PersistentStore：在任意 backend 上的通用状态门面
 *   - replayPending：崩溃后重放未完成批次
 *
 * 与 workspace-service 的分工：
 *   workspace 管“作品文件”（work manifest / 版本 / 归属）；
 *   state 管“插件运行状态”（doc / journal / checkpoint / recovery）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createServiceApi } from '@capyclaw/plugin-kit/service/api'

import { FileStateBackend, checkpointName } from '@capyclaw/document-workbench/store/file-backend'

export { FileStateBackend, checkpointName }


/** 通用状态门面：业务 store 可以继承它，只写领域方法。 */
export class PersistentStore {
  constructor({ backend, initialDoc = {} }) {
    if (!backend) throw new Error('PersistentStore 需要 backend')
    this.backend = backend
    this.doc = backend.readState() || { ...structuredClone(initialDoc) }
  }

  get() { return this.doc }

  save() {
    this.backend.writeState(this.doc)
    return this.doc
  }

  journal(event) {
    this.backend.appendJournal(event)
  }

  journalTail(limit = 8) {
    return this.backend.journalTail(limit)
  }

  checkpoint(name, payload, meta = {}) {
    const safe = checkpointName(name)
    const body = {
      name: safe,
      ...payload,
      meta: meta && typeof meta === 'object' ? meta : {},
      createdAt: new Date().toISOString(),
    }
    this.backend.writeCheckpoint(safe, body)
    this.journal({ type: 'checkpoint', name: safe })
    return body
  }

  listCheckpoints() {
    return this.backend.listCheckpoints()
  }

  readCheckpoint(name) {
    return this.backend.readCheckpoint(name)
  }
}

/**
 * 崩溃恢复：把未完成批次交给 apply 重放，然后回执。
 * @param {{ store: object, pending: () => any, apply: (cmd:any) => Promise<void>|void }} options
 */
export async function replayPending({ store, pending, apply }) {
  const item = pending()
  if (!item) return { recovered: 0, seq: 0, error: '' }
  let recovered = 0
  let error = ''
  for (const cmd of item.cmds || []) {
    try {
      await apply(cmd)
      recovered++
    } catch (e) {
      error = String((e && e.message) || e)
      break
    }
  }
  store.applyServer(item.seq, recovered, error)
  return { seq: item.seq, recovered, error }
}

export function createFileBackend(file, options = {}) {
  return new FileStateBackend(file, options)
}

export function createStateHost(config = {}) {
  return {
    api: createServiceApi('state', '1.0.0', ['file-backend', 'journal', 'checkpoint', 'recovery']),
    version: '0.1.0',
    FileStateBackend,
    PersistentStore,
    createFileBackend,
    createStore({ backend, initialDoc = config.initialDoc || {} }) {
      return new PersistentStore({ backend, initialDoc })
    },
    replayPending,
  }
}
