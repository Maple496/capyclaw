/**
 * 工作台一致性测试：APPS 里每个有 workbench 表面的 app，把**真实插件入口**经 foundation 内核挂进
 * 测试内核，按接入标准逐面自检——routes / native / routing / http / mcp / descriptors / release。
 *
 * 与 scripts/test/app-scaffold.test.mjs 的分工：那边断言的是**脚手架产物**的四面（新 app 落地时的
 * 形状），这边断言的是**仓内每一个真实 app**；两者共用同一个探针（tooling/build/lib/workbench-probe.mjs：
 * createFakeDsh / startDispatch / applyThroughKernel / pollUntil / probeWorkbench）。闸形态是
 * `npm run check:conformance`（tooling/build/check-workbench-conformance.mjs），同一探针、同一期望。
 *
 * 新 app 接入零改动：有 workbench 表面就会在 APPS 里，自动多一个用例。
 * 逐 app 的差异只能是 APP_EXPECT 里的**显式声明**（services / tools / mcp / skipReason），
 * 不许在断言里写特判，也不许因为「暂时红了」而 skip。
 *
 * 跑法：node --test --test-isolation=none scripts/test/workbench-conformance.test.mjs（已接进 npm run test:build）
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { APPS } from '../../tooling/build/apps.mjs'
import { FACE_NAMES, locateWorkbenchEntry, probeWorkbench } from '../../tooling/build/lib/workbench-probe.mjs'
import { EXPECT_KEYS, WORKBENCH_EXPECTATIONS } from '../../tooling/build/lib/workbench-expectations.mjs'

/**
 * 逐 app 的显式期望。真源是 tooling/build/lib/workbench-expectations.mjs（闸与测试必须对
 * 「哪个 app 该有几面」有同一种说法，所以表只有一份；放在这里会让 check:conformance 与本测试各说各话）。
 * 允许的键：services / tools / mcp / skipReason，每个取值的出处见该文件注释。
 */
const APP_EXPECT = WORKBENCH_EXPECTATIONS

const FACE_LABELS = {
  routes: '路由',
  native: '原生工具',
  routing: '路由卡',
  http: 'HTTP',
  mcp: 'MCP',
  descriptors: '描述符',
  release: '释放',
}
const FACE_HINTS = {
  routes: '前缀路由 + __host__ / embed.js / visibility.js / api/surface 四条 exact 路由由 workbench@1 适配器统一装配（docs/APP-STANDARD.md §2、docs/spec/plugin-abi.md §4.11）',
  native: '原生工具数必须与声明一致：不暴露工具面就在 capyclaw.app.json 写 hasTools:false（docs/APP-STANDARD.md §2）',
  routing: '走 tool-host 领域的工具面必须声明路由卡，领域要能被模式锁识别（docs/reference/capability-routing.md、docs/APP-STANDARD.md §5）',
  http: 'HTTP 面：__host__ 自检、api/surface 握手、内核那份 embed.js / visibility.js、首页（docs/APP-STANDARD.md §5）',
  mcp: 'MCP 面：POST <mount>/mcp 完成 initialize → tools/list → tools/call（经 suite-kit attachMcpRoute 挂载）',
  descriptors: '工具与能力描述符必须被注册表全部接受（__host__.tools.errors / descriptors.errors 为空）',
  release: '卸载后不留路由、不留原生工具：所有副作用经 ctx.effect 登记 disposers（docs/spec/plugin-abi.md §五）',
}

test('期望表：只允许 services / tools / mcp / skipReason 四类键，skip 必须写明物理原因', () => {
  for (const [id, entry] of Object.entries(APP_EXPECT)) {
    const unknown = Object.keys(entry).filter((key) => !EXPECT_KEYS.includes(key))
    assert.deepEqual(unknown, [], `${id} 的期望里有不被允许的键 ${unknown.join(', ')}：逐 app 差异只能是 services / tools / mcp / skipReason`)
    assert.ok(APPS.some((app) => app.id === id), `期望表里的 ${id} 不是注册表里的 app（已改名或删除？同步删掉这一行）`)
    if (entry.skipReason) {
      assert.match(entry.skipReason, /缺/, `${id} 的 skipReason 必须写明缺哪个真实宿主能力，不能只是「暂时红了」`)
    }
    if (entry.tools !== undefined) {
      assert.ok(entry.tools === 'none' || entry.tools === 'any' || (Number.isInteger(entry.tools) && entry.tools > 0), `${id} 的 tools 只能是 'none' | 正整数 | 'any'`)
    }
  }
})

const WORKBENCH_APPS = APPS.filter((app) => {
  const located = locateWorkbenchEntry(app)
  return !located.skip
})

test('注册表里被本测试覆盖的工作台清单', () => {
  assert.ok(WORKBENCH_APPS.length >= 1, 'APPS 里没有任何有 workbench 表面的 app')
})

for (const app of WORKBENCH_APPS) {
  const expected = APP_EXPECT[app.id] || {}
  test(`${app.id}：真实入口经内核挂载后七面达标（路由 / 原生工具 / 路由卡 / HTTP / MCP / 描述符 / 释放）`, { skip: expected.skipReason || false, timeout: 120_000 }, async () => {
    const located = locateWorkbenchEntry(app)
    assert.ok(!located.issue, `${app.id} 入口定位失败：${located.issue}`)
    const probe = await probeWorkbench(app, {
      entryUrl: located.entryUrl,
      mountPath: located.mountPath,
      domain: located.domain,
      suite: located.suite,
      services: expected.services || {},
    })
    /* 挂载本身就没成功：faces 全是「未执行」，把内核给的失败原因与插件自己的日志原样端出来。 */
    if (probe.faces.routes.ran !== true) {
      assert.fail(`${app.id} 没有挂载成功（${located.entryFile}）：${probe.error || probe.status}\n${probe.logs.slice(-8).join('\n')}`)
    }
    for (const name of FACE_NAMES) {
      const face = probe.faces[name]
      if (!face.applicable) continue
      assert.equal(face.problems.length, 0,
        `${app.id} 的「${FACE_LABELS[name]}」面不达标（${located.entryFile}）：\n  - ${face.problems.join('\n  - ')}\n标准：${FACE_HINTS[name]}`)
    }
    assert.equal(probe.conformant, true, `${app.id} 未达标的面：${FACE_NAMES.filter((name) => !probe.faces[name].ok).join(', ')}`)
  })
}
