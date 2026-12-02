/**
 * 工具输出形态单测：截图回图、等待回快照、导航超时软失败（全部离线，用假引擎）。
 * 这些形态直接决定模型要跑几轮往返，回归会立刻反映成"操控变慢"。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { TOOL_IMPL } = await import('../src/mcp/tools.mjs')
const { okBlocks } = await import('../src/mcp/tools/kernel/output.mjs')
const { setEngine, setServerUrl } = await import('../src/mcp/tools/kernel/ports.mjs')

const SNAPSHOT_TEXT = '- link "登录" [ref=e1]\n- textbox "搜索" [ref=e2]'

/** 工具面通过内核端口拿引擎：绑一个假引擎，跑完解绑。 */
async function withEngine(engine, fn) {
  setEngine(engine)
  setServerUrl('http://127.0.0.1:39315/')
  try {
    return await fn()
  } finally {
    setEngine(null)
  }
}

test('okBlocks: 原样透传内容块且 isError=false', () => {
  const blocks = [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'text', text: 'hi' }]
  const out = okBlocks(blocks)
  assert.equal(out.isError, false)
  assert.deepEqual(out.content, blocks)
})

test('browser_screenshot: 有图像数据时直接回 image 块 + 路径文本', async () => {
  const out = await withEngine({
    screenshot: async () => ({ path: 'C:/tmp/shot.png', bytes: 1234, mimeType: 'image/png', data: 'iVBORw0KGgo=', tab: 'T1' }),
  }, () => TOOL_IMPL.browser_screenshot({}))
  assert.equal(out.isError, false)
  assert.equal(out.content[0].type, 'image')
  assert.equal(out.content[0].mimeType, 'image/png')
  assert.equal(out.content[0].data, 'iVBORw0KGgo=')
  assert.equal(out.content[1].type, 'text')
  assert.match(out.content[1].text, /C:\/tmp\/shot\.png/)
  assert.match(out.content[1].text, /read_image/, '要明确告诉模型不用再 read_image')
})

test('browser_screenshot: 无图像数据时降级为纯路径文本', async () => {
  const out = await withEngine({
    screenshot: async () => ({ path: 'C:/tmp/shot.png', bytes: 10, tab: 'T1' }),
  }, () => TOOL_IMPL.browser_screenshot({}))
  assert.equal(out.isError, false)
  assert.equal(out.content.length, 1)
  assert.equal(out.content[0].type, 'text')
  assert.match(out.content[0].text, /read_image/)
})

test('browser_screenshot: 引擎报错走 fail（带 code/hint）', async () => {
  const out = await withEngine({
    screenshot: async () => { throw Object.assign(new Error('页面已关闭'), { code: 'TAB_UNKNOWN', hint: '重新开标签页' }) },
  }, () => TOOL_IMPL.browser_screenshot({}))
  assert.equal(out.isError, true)
  assert.match(out.content[0].text, /TAB_UNKNOWN/)
})

test('browser_wait: 等待后直接回快照，不用再 snapshot', async () => {
  const out = await withEngine({
    wait: async () => ({ waited: true, tab: 'T1', snapshot: { text: SNAPSHOT_TEXT } }),
  }, () => TOOL_IMPL.browser_wait({ selector: '.result' }))
  assert.equal(out.isError, false)
  assert.match(out.content[0].text, /\.result/)
  assert.match(out.content[0].text, /ref=e1/, '快照内容要在结果里')
})

test('browser_navigate: 超时软失败带 [NAV_TIMEOUT] 且仍给快照', async () => {
  const out = await withEngine({
    navigate: async () => ({ tab: 'T1', url: 'https://example.com/', title: 'Example', timedOut: true, timeoutMs: 30000, snapshot: { text: SNAPSHOT_TEXT } }),
  }, () => TOOL_IMPL.browser_navigate({ url: 'https://example.com/' }))
  assert.equal(out.isError, false, '超时不是错误结果')
  assert.match(out.content[0].text, /\[NAV_TIMEOUT\]/)
  assert.match(out.content[0].text, /30000ms/)
  assert.match(out.content[0].text, /ref=e1/)
})

test('browser_act: 多步连做只回一份快照（一条消息干完）', async () => {
  const seen = []
  const out = await withEngine({
    act: async ({ steps }) => {
      seen.push(steps.length)
      return {
        tab: 'T1',
        results: steps.map((s, i) => ({ index: i, op: s.op, ok: true })),
        failed: -1,
        snapshot: { text: SNAPSHOT_TEXT },
      }
    },
  }, () => TOOL_IMPL.browser_act({ steps: [{ op: 'fill', ref: 'e2', text: 'u' }, { op: 'click', ref: 'e7' }] }))
  assert.deepEqual(seen, [2])
  assert.equal(out.isError, false)
  assert.match(out.content[0].text, /已连做 2 步/)
  assert.match(out.content[0].text, /1\. fill ✓/)
  assert.match(out.content[0].text, /ref=e1/, '只回最终快照')
})

test('browser_act: 中途失败停在该步、给出原因，仍带快照', async () => {
  const out = await withEngine({
    act: async ({ steps }) => ({
      tab: 'T1',
      results: [
        { index: 0, op: 'fill', ok: true },
        { index: 1, op: 'click', ok: false, error: '[STALE_SNAPSHOT] ref=e9 不在当前快照里' },
      ],
      failed: 1,
      snapshot: { text: SNAPSHOT_TEXT },
    }),
  }, () => TOOL_IMPL.browser_act({ steps: [{ op: 'fill', ref: 'e2', text: 'u' }, { op: 'click', ref: 'e9' }] }))
  assert.equal(out.isError, false)
  assert.match(out.content[0].text, /第 2 步失败/)
  assert.match(out.content[0].text, /STALE_SNAPSHOT/)
  assert.match(out.content[0].text, /ref=e1/)
})

test('browser_click: 支持 text / selector 兜底（快照里没有的元素）', async () => {
  let got = null
  const out = await withEngine({
    click: async (args) => {
      got = args
      return { clicked: 'text "下一步"', tab: 'T1', snapshot: { text: SNAPSHOT_TEXT } }
    },
  }, () => TOOL_IMPL.browser_click({ text: '下一步' }))
  assert.equal(got.text, '下一步')
  assert.equal(got.ref, undefined)
  assert.match(out.content[0].text, /已点击/)
})

test('browser_drag: 回显位移并带快照', async () => {
  const out = await withEngine({
    drag: async () => ({ tab: 'T1', moved: { from: '滑块', to: '820,430', distance: 260 }, snapshot: { text: SNAPSHOT_TEXT } }),
  }, () => TOOL_IMPL.browser_drag({ ref: 'e3', dx: 260 }))
  assert.equal(out.isError, false)
  assert.match(out.content[0].text, /已拖拽/)
  assert.match(out.content[0].text, /260px/)
  assert.match(out.content[0].text, /ref=e1/)
})

test('browser_navigate: 正常导航不带 NAV_TIMEOUT', async () => {
  const out = await withEngine({
    navigate: async () => ({ tab: 'T1', url: 'https://example.com/', title: 'Example', timedOut: false, timeoutMs: 30000, snapshot: { text: SNAPSHOT_TEXT } }),
  }, () => TOOL_IMPL.browser_navigate({ url: 'https://example.com/' }))
  assert.doesNotMatch(out.content[0].text, /NAV_TIMEOUT/)
  assert.match(out.content[0].text, /已打开/)
})
