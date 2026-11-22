import test from 'node:test'
import assert from 'node:assert/strict'
import { inspectSource, scan, rules, allowedEntries } from '../checks/check-no-port-address.mjs'

test('全仓面向模型的说明文件里，地址不带端口', () => {
  const result = scan()
  const detail = result.errors
    .map((item) => `${item.file}: ${item.hits.map((hit) => `:${hit.line} ${hit.sample}`).join(', ')}`)
    .join('\n')
  assert.equal(result.errors.length, 0, detail)
  assert.ok(result.files > 0, '一个说明文件都没扫到，说明扫描根写错了')
})

test('认得出回环地址里的端口', () => {
  const hits = inspectSource('- 打开 http://127.0.0.1:39315/ 就能用\n- 也可以 localhost:8080')
  assert.equal(hits.filter((hit) => hit.rule === 'loopback-url').length, 2)
})

test('认得出端口占位符与「端口 xxxxx」的说法', () => {
  const hits = inspectSource('地址是 `http://127.0.0.1:<dsh 端口>/capyclaw/ppt/`\n端口 10170 就是宿主')
  assert.ok(hits.some((hit) => hit.rule === 'port-placeholder'))
  assert.ok(hits.some((hit) => hit.rule === 'port-sentence'))
})

test('同源相对路径不算违规', () => {
  const text = '- 作品地址 `/s/<会话id>/f/report.html`\n- 工作台 `/capyclaw/ppt/`（宿主自动补全 origin）\n- 编辑器地址由 `ppt_capabilities` 的 `editorPath` 给'
  assert.deepEqual(inspectSource(text), [])
})

test('规则与豁免都带说明', () => {
  for (const rule of rules()) {
    assert.ok(rule.id && rule.what && rule.hint, `规则 ${rule.id} 缺说明`)
  }
  for (const entry of allowedEntries()) {
    assert.ok(entry.file && entry.reason, `豁免 ${entry.file} 缺理由`)
  }
})
