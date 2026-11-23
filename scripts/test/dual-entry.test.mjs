/**
 * 承载形态一致性测试（原「双启动路径」测试的新形态）。
 *
 * 背景：workbench 曾经有两个入口、两套启动路径——
 *   - plugin.mjs        → foundation ABI（runtimeDriver）→ **独立端口**子进程；
 *   - lib/host.mjs      → server/embedded-host.mjs → 宿主内嵌。
 * 两条路径各自演化，端口、home 目录、健康路径都要「两边一致」，本文件就是那条闸。
 *
 * 现在只剩一种形态：插件在宿主进程内，编辑器挂 `ctx.webServer` 的前缀、工具走
 * `ctx.tools.register`。端口从「业务声明」变成「基建决定」，于是这里断言的东西
 * 也跟着换：入口必须是薄转发、插件必须等宿主路由、开发兜底写 0（交给 OS 分配），
 * 不得另写死端口。
 *
 * 全部为静态断言，不起进程（真起进程由 `.proto/embedded-smoke.mjs` 与 l3 e2e 覆盖）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { BRIDGES } from '../../A/build/bridges.mjs'
import { REPO_ROOT } from '../../A/build/bridge-build.mjs'

const ARTIFACTS = (id) => path.join(REPO_ROOT, bridgeDir(id), 'artifacts', 'plugin')

/** 相对仓库根的项目目录（与 bridges.mjs 的布局约定一致）。 */
function bridgeDir(id) {
  const bridge = BRIDGES.find((item) => item.id === id)
  if (!bridge) throw new Error(`未知 bridge: ${id}`)
  return `A/projects/${bridge.dir}`
}

/** 每个 bridge 的 workbench 包目录（产物，B 段生成）。 */
function workbenchDir(id) {
  return path.join(ARTIFACTS(id), `capyclaw-${id}-workbench`)
}

const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8')

// ---------------------------------------------------------------------------
// 形状层：入口只是转发，承载方式不写在业务入口里
// ---------------------------------------------------------------------------

test('每个 bridge 的入口：plugin.mjs 是 ABI wrapper，lib/host.mjs 仍薄转发 embedded-host', () => {
  for (const bridge of BRIDGES) {
    const dir = workbenchDir(bridge.id)
    const pluginFile = path.join(dir, 'plugin.mjs')
    const hostFile = path.join(dir, 'lib', 'host.mjs')
    const embeddedFile = path.join(dir, 'server', 'embedded-host.mjs')

    assert.ok(fs.existsSync(pluginFile), `${bridge.id}: plugin.mjs 必须存在`)
    assert.ok(fs.existsSync(hostFile), `${bridge.id}: lib/host.mjs 必须存在（旧引用仍有）`)
    assert.ok(fs.existsSync(embeddedFile), `${bridge.id}: server/embedded-host.mjs 必须存在`)

    /* 准入闸扩面后 plugin.mjs 必须走 foundation ABI（raw@1 wrapper）；入口一旦带上
     * 端口、home 目录或 runtimeDriver，就是把装配知识又写回了业务包。 */
    const pluginSrc = read(pluginFile)
    assert.match(pluginSrc, /import \{ createPlugin, rawPlugin \} from '@capyclaw\/foundation\/abi'/,
      `${bridge.id}: plugin.mjs 必须走 foundation ABI`)
    assert.match(pluginSrc, /from '\.\/server\/embedded-host\.mjs'/,
      `${bridge.id}: plugin.mjs 仍转出 embedded-host`)
    assert.match(pluginSrc, /rawPlugin\(/, `${bridge.id}: plugin.mjs 必须是 raw@1 wrapper`)
    assert.doesNotMatch(pluginSrc, /runtimeDriver|os\.proc|port:|envHome/,
      `${bridge.id}: plugin.mjs 不得带装配知识`)
    const hostSrc = read(hostFile).trim()
    assert.match(hostSrc, /^export \{ .* \} from '\.\.\/server\/embedded-host\.mjs'$/m,
      `${bridge.id}: lib/host.mjs 必须是纯转发，实际内容:\n${hostSrc}`)
    assert.ok(hostSrc.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//')).length <= 2,
      `${bridge.id}: lib/host.mjs 不应包含逻辑`)
  }
})

test('宿主插件契约：声明 name / inject webServer，不再走 runtimeDriver 子进程', () => {
  for (const bridge of BRIDGES) {
    const src = read(workbenchDir(bridge.id), 'server', 'embedded-host.mjs')
    assert.match(src, new RegExp(`export const name = '${bridge.id}-workbench-host'`), `${bridge.id}: 插件名`)
    assert.match(src, /export const inject = \['webServer'\]/, `${bridge.id}: 依赖倒置——等宿主的路由，不等端口`)
    assert.doesNotMatch(src, /runtimeDriver|os\.proc|child_process/, `${bridge.id}: 不得再起子进程（这就是端口问题的来源）`)
    /* 零工具宿主（如 wall 展示墙，bridges.mjs hasTools=false）没有工具面可注册。
     * 工具面经 tool-host registerWithDsh（ppt/canvas 模板）或直接 tools.register
     * （browser/wall 手写宿主）注册，两者都算「在宿主里注册」。 */
    if (bridge.hasTools !== false) {
      assert.match(src, /registerWithDsh\(|tools\.register\(/, `${bridge.id}: 工具面必须在宿主里注册`)
    }
  }
})

// ---------------------------------------------------------------------------
// 承载层：默认挂宿主前缀，端口只是开发兜底且与 relay 同源
// ---------------------------------------------------------------------------

test('挂载：有 webServer 时挂前缀，没有才退回 OS 分配的 loopback 端口', () => {
  for (const bridge of BRIDGES) {
    const src = read(workbenchDir(bridge.id), 'server', 'embedded-host.mjs')
    const mount = `/capyclaw/${bridge.id}`

    assert.ok(src.includes("safeGet(ctx, 'webServer')"), `${bridge.id}: 必须从宿主取 webServer`)
    assert.ok(src.includes('relayOptions.webServer = webServer'), `${bridge.id}: 必须把 webServer 交给 relay`)
    assert.ok(src.includes('relayOptions.mountPrefix = mountPath'), `${bridge.id}: 必须显式传挂载前缀`)
    assert.ok(src.includes(mount), `${bridge.id}: 默认挂载前缀应为 ${mount}`)
    assert.match(src, /await import\('\.\/relay\.mjs'\)/, `${bridge.id}: relay 必须同源导入`)
    /* 开发兜底不能写死端口：写 0 让操作系统分配，真实地址以 relay listen 结果为准。 */
    assert.match(
      src,
      /relayOptions\.port = \(config && Number\(config\.port\)\) \|\| (?:runtime\?\.ports\?\.content \|\| )?0/,
      `${bridge.id}: 开发兜底端口必须写 0（OS 分配），不得写死`,
    )
    assert.doesNotMatch(
      src,
      /relayOptions\.port = .*DEFAULT_PORT/,
      `${bridge.id}: 不得再从 relay 取固定兜底端口`,
    )
  }
})

test('业务 relay 不再声明端口，健康内容仍由 relay 提供（路径由 service-host 统一挂载）', () => {
  for (const bridge of BRIDGES) {
    const relaySrc = read(workbenchDir(bridge.id), 'server', 'relay.mjs')
    assert.doesNotMatch(relaySrc, /\bport:\s*(?:DEFAULT_PORT|\d{4,5})/,
      `${bridge.id}: relay 不得自己声明端口（这是基建的决定）`)
    assert.ok(relaySrc.includes('health:'), `${bridge.id}: relay 必须提供 health() 内容`)

    /* 健康路由的权威来源是公共 service-host：工作台侧只应是指向它的 re-export。 */
    const serviceHostShim = read(workbenchDir(bridge.id), 'server', 'shared', 'service-host.mjs')
    assert.match(serviceHostShim, /export \* from '@capyclaw\/service-host/,
      `${bridge.id}: server/shared/service-host.mjs 应是指向公共包的 re-export shim`)
    const serviceHostSrc = read(REPO_ROOT, 'C/packages', 'capyclaw-service-host', 'src', 'index.mjs')
    assert.ok(serviceHostSrc.includes('/healthz'), `${bridge.id}: 公共 service-host 必须挂载 /healthz`)
  }
})

// ---------------------------------------------------------------------------
// 语义层：日志真的会插值 URL（曾真出过「单引号里写 ${}」的 bug）
// ---------------------------------------------------------------------------

test('启动日志真的会插值 URL（单引号里写 ${} 是字面量）', () => {
  for (const bridge of BRIDGES) {
    const src = read(workbenchDir(bridge.id), 'server', 'embedded-host.mjs')
    const lines = src.split('\n')
    const startIndex = lines.findIndex((line) => /relay\.reused|桥已就绪|工作台:/.test(line))
    assert.ok(startIndex >= 0, `${bridge.id}: 找不到启动日志段落，需同步本测试`)
    const snippet = lines.slice(startIndex, startIndex + 6).join('\n')

    /* 硬约束：不得把 ${} 写进单引号字面量（那样原样打印）。
     * 先把模板字符串整段抹掉，剩下的 ${ 只可能出现在普通引号里。 */
    const withoutTemplates = snippet.replace(/`[^`]*`/g, '``')
    const literalLines = withoutTemplates.split('\n').filter((line) => line.includes("'") && line.includes('${'))
    assert.deepEqual(literalLines, [], `${bridge.id}: 单引号字符串里的 \${} 不会插值:\n${literalLines.join('\n')}`)

    const interpolates = /`[^`]*\$\{relay\.(?:url|editorUrl|reused)/.test(snippet)
      || /['"]\s*\+\s*relay\.(?:url|editorUrl)/.test(snippet)
    assert.ok(interpolates, `${bridge.id}: 启动日志必须真的输出地址，实际:\n${snippet}`)
  }
})
