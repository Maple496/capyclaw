import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { isResearchInputDir } from '../lib/output-locations.mjs'

test('only the repository research input subtree is excluded from distribution scanning', () => {
  const root = path.resolve('fixture-repo')
  assert.equal(isResearchInputDir(path.join(root, 'research'), root), true)
  assert.equal(isResearchInputDir(path.join(root, 'research', 'upstream', 'nested'), root), true)
  assert.equal(isResearchInputDir(path.join(root, 'research-old'), root), false)
  assert.equal(isResearchInputDir(path.join(root, 'tmp', 'research'), root), false)
  assert.equal(isResearchInputDir(path.join(root, 'artifacts'), root), false)
})
