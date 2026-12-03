/**
 * 进化 harness 的接线测试。
 *
 * 背景：2026-12-03 仓库按层重构后，`evolution/spec.mjs` 与 `battery.mjs` 仍 import
 * 已不存在的 `C/packages/...`，整条搜索链静默失效（只有在真跑 evolve 时才报错）。
 * 这里把「基因组能构建、电池能加载、评估器能导出」钉成一个秒级测试，路径再漂移就红。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { GENES } from '../spec.mjs'
import { runBattery } from '../battery.mjs'
import { evaluateGenome } from '../evaluator.mjs'

test('evolution harness: 基因组与电池模块可加载', () => {
  assert.ok(GENES.length >= 14, `基因组数量异常：${GENES.length}`)
  for (const gene of GENES) {
    assert.ok(gene.key, '基因必须有 key')
    assert.ok(Array.isArray(gene.choices) && gene.choices.length > 0, `${gene.key} 缺少可选值`)
  }
  assert.equal(typeof runBattery, 'function')
  assert.equal(typeof evaluateGenome, 'function')
})
