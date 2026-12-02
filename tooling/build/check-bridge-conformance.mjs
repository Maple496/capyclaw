#!/usr/bin/env node
/**
 * 桥标准一致性检查（跨 suite）：
 *
 *   1. 清单声明：workbench 必须在 provides.capabilities 里声明 editor.bridge；
 *      提供文档模型的还必须声明 doc.model。
 *   2. 适配器一致性：声明了 doc.model 的，适配器必须通过 assertAdapterConforms
 *      （必备函数 / 清单非空 / ID 或 path 可定位 / 校验可跑）。
 *   3. 运行时对齐（端口可达时）：healthz.bridgeInfo 必须与清单声明一致，
 *      且 contractVersion 与 healthz 上报一致。
 *
 * 用法：node tooling/build/check-bridge-conformance.mjs [--offline]
 * 退出码 0 = 一致；1 = 有偏差。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { BRIDGES } from './bridges.mjs'
import {
  BRIDGE_CAPABILITY, DOC_MODEL_CAPABILITY,
  BRIDGE_PROTOCOL_VERSION, DOC_MODEL_VERSION,
  assertBridgeRuntime,
} from '../../layers/l0-foundation/capyclaw-foundation/abi/bridge.mjs'
import { assertAdapterConforms } from '../../layers/l2-libraries/capyclaw-document-workbench/src/model/conformance.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const OFFLINE = process.argv.includes('--offline')

/** 已知的文档模型适配器：新增工作台时在这里注册一行。 */
const ADAPTERS = {
  ppt: async () => {
    const mod = await import('../../layers/l3-suites/ppt/src/mcp/tools/model/deck-schema.mjs')
    return { schema: mod.deckSchema, sample: mod.conformanceSample(), requireIds: true }
  },
  canvas: async () => {
    const mod = await import('../../layers/l3-suites/canvas/src/mcp/tools/model/doc-schema.mjs')
    return { schema: mod.docSchema, sample: mod.conformanceSample(), requireIds: false }
  },
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

async function probe(url, timeoutMs = 1200) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

const issues = []
const notes = []

for (const bridge of BRIDGES) {
  const ns = bridge.id
  const suiteDir = path.join(ROOT, 'layers/l3-suites', bridge.dir, 'artifacts', 'plugin', bridge.suite)
  const manifestFile = path.join(suiteDir, 'dsh-suite.json')
  if (!fs.existsSync(manifestFile)) {
    issues.push(`${ns}: 缺少 suite 清单（先跑构建）`)
    continue
  }
  const manifest = readJson(manifestFile)
  const workbenchName = `@capyclaw/${ns}-workbench`
  const entry = manifest.packages?.[workbenchName]
  if (!entry) {
    issues.push(`${ns}: 清单里没有 ${workbenchName} 条目`)
    continue
  }
  const caps = entry.provides?.capabilities || {}
  if (caps[BRIDGE_CAPABILITY] !== BRIDGE_PROTOCOL_VERSION) {
    issues.push(`${ns}: 未声明 ${BRIDGE_CAPABILITY}@${BRIDGE_PROTOCOL_VERSION}（实际 ${caps[BRIDGE_CAPABILITY] || '无'}）`)
  }
  const declaresModel = caps[DOC_MODEL_CAPABILITY] !== undefined
  if (declaresModel && caps[DOC_MODEL_CAPABILITY] !== DOC_MODEL_VERSION) {
    issues.push(`${ns}: ${DOC_MODEL_CAPABILITY} 版本不符（清单 ${caps[DOC_MODEL_CAPABILITY]} / 标准 ${DOC_MODEL_VERSION}）`)
  }

  /* 2. 适配器一致性 */
  if (declaresModel) {
    const loader = ADAPTERS[ns]
    if (!loader) {
      issues.push(`${ns}: 声明了 doc.model 但没有注册适配器（build/check-bridge-conformance.mjs 的 ADAPTERS）`)
    } else {
      const { schema, sample, requireIds } = await loader()
      const result = assertAdapterConforms(schema, sample, { name: ns, requireIds })
      if (!result.ok) issues.push(...result.issues)
      else notes.push(`${ns}: 适配器一致（${result.stats.pages} 页 / ${result.stats.nodes} 节点）`)
    }
  }

  /* 3. 运行时对齐（可选） */
  if (!OFFLINE) {
    const port = (entry.provides?.ports || [])[0] || 0
    if (port) {
      const health = await probe(`http://127.0.0.1:${port}/healthz`)
      if (!health) {
        notes.push(`${ns}: 端口 ${port} 未响应（跳过运行时对齐）`)
      } else {
        const check = assertBridgeRuntime(
          { id: `${ns}-workbench`, protocol: BRIDGE_PROTOCOL_VERSION, model: declaresModel ? DOC_MODEL_VERSION : null },
          health.bridgeInfo,
        )
        if (!check.ok) issues.push(...check.issues.map((issue) => `${ns}: ${issue}`))
        if (health.contractVersion && health.contractVersion !== caps[`${ns}.tools`]) {
          issues.push(`${ns}: healthz contractVersion=${health.contractVersion} 与清单 tools 能力 ${caps[`${ns}.tools`]} 不一致`)
        }
        notes.push(`${ns}: 运行中 pid=${health.pid} contract=${health.contractVersion} bridgeModel=${health.bridgeInfo?.model || '无'}`)
      }
    }
  }
}

for (const note of notes) console.log(`· ${note}`)
if (issues.length) {
  console.error('✗ 桥标准不一致:\n- ' + issues.join('\n- '))
  process.exit(1)
}
console.log('✓ 桥标准一致：声明 / 适配器 / 运行时（可达时）全部对齐')
