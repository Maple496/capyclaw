/**
 * 双启动路径一致性测试。
 *
 * 背景：workbench 包有两个入口，指向同一个 relay：
 *   - plugin.mjs        → foundation ABI（runtimeDriver）→ 生产路径，broker 拉起子进程
 *   - lib/host.mjs      → server/embedded-host.mjs → 兼容路径，同进程内起 relay
 *
 * 两条路径自建起就各自演化，而 e2e 主测只覆盖 broker 路径（l3-services 里
 * 只有一处 import lib/host.mjs）。曾在一条路径修好的行为，会在另一条上悄悄回归，
 * 且不会变红。本文件就是那条缺失的闸。
 *
 * 断言分三层：
 *   1. 形状层：两个入口导出的契约（name / apply / 描述符）符合各自规范；
 *   2. 一致层：端口、健康路径、服务入口文件在两条路径上**必须指向同一个东西**；
 *   3. 语义层：driver 的 env/端口函数与 embedded 的解析逻辑对同一 config 给出同解。
 *
 * 全部为静态+纯函数断言，不起进程（真起进程由 verify:standalone 覆盖）。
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

/** 读产物里的 workbench 配置（端口/home env 的唯一声明处在 build-plugin.mjs）。 */
async function loadBuildConfig(id) {
  /* 产物 package.json 不含端口；端口来自项目构建声明。
   * 这里不改构建文件，改为从已生成的 plugin.mjs / embedded-host.mjs 反推，
   * 保证测的是「产物实际是什么」，而不是「构建配置写了什么」。 */
  const pluginSrc = fs.readFileSync(path.join(workbenchDir(id), 'plugin.mjs'), 'utf8')
  const portMatch = pluginSrc.match(/Number\(config\?\.port\) \|\| (\d+)/)
  const envMatch = pluginSrc.match(/([A-Z_]+): config\?\.hostDir \|\| process\.env\.([A-Z_]+) \|\| ''/)
  const entryMatch = pluginSrc.match(/entry: '\.\/([^']+)'/)
  const healthMatch = pluginSrc.match(/health: \{ path: '([^']+)' \}/)
  return {
    pluginSrc,
    port: portMatch ? Number(portMatch[1]) : null,
    envHome: envMatch ? envMatch[1] : null,
    envHomeUsed: envMatch ? envMatch[2] : null,
    entry: entryMatch ? entryMatch[1] : null,
    healthPath: healthMatch ? healthMatch[1] : null,
  }
}

// ---------------------------------------------------------------------------
// 形状层
// ---------------------------------------------------------------------------

test('每个 bridge 的两个入口都存在，且 lib/host.mjs 只是一层转发（不夹带逻辑）', () => {
  for (const bridge of BRIDGES) {
    const dir = workbenchDir(bridge.id)
    const pluginFile = path.join(dir, 'plugin.mjs')
    const hostFile = path.join(dir, 'lib', 'host.mjs')
    const embeddedFile = path.join(dir, 'server', 'embedded-host.mjs')

    assert.ok(fs.existsSync(pluginFile), `${bridge.id}: plugin.mjs 必须存在`)
    assert.ok(fs.existsSync(hostFile), `${bridge.id}: lib/host.mjs 必须存在`)
    assert.ok(fs.existsSync(embeddedFile), `${bridge.id}: server/embedded-host.mjs 必须存在`)

    const hostSrc = fs.readFileSync(hostFile, 'utf8').trim()
    /* 转发层必须薄：一旦有人往 lib/host.mjs 里写逻辑，两条路径就开始分叉 */
    assert.match(hostSrc, /^export \{ .* \} from '\.\.\/server\/embedded-host\.mjs'$/m,
      `${bridge.id}: lib/host.mjs 必须是纯转发，实际内容:\n${hostSrc}`)
    assert.ok(hostSrc.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//')).length <= 2,
      `${bridge.id}: lib/host.mjs 不应包含逻辑`)
  }
})

test('driver 入口插件名与 describe 的 id 一致，且声明 os.proc 能力', () => {
  for (const bridge of BRIDGES) {
    const cfg = loadBuildConfigSync(bridge.id)
    assert.match(cfg.pluginSrc, new RegExp(`name: '${bridge.id}-workbench'`), `${bridge.id}: 插件名`)
    assert.match(cfg.pluginSrc, /requires: \['os\.proc@\^1'\]/, `${bridge.id}: driver 必须声明 os.proc（它要拉子进程）`)
    assert.match(cfg.pluginSrc, /runtimeDriver\(/, `${bridge.id}: 必须走 runtimeDriver 接口`)
  }
})

// ---------------------------------------------------------------------------
// 一致层：两条路径必须指向同一个服务
// ---------------------------------------------------------------------------

test('两个入口指向同一个 relay 入口文件，且该文件真实存在', () => {
  for (const bridge of BRIDGES) {
    const cfg = loadBuildConfigSync(bridge.id)
    assert.ok(cfg.entry, `${bridge.id}: plugin.mjs 必须声明 entry`)
    const abs = path.join(workbenchDir(bridge.id), cfg.entry)
    assert.ok(fs.existsSync(abs), `${bridge.id}: driver 的 entry 必须存在: ${abs}`)

    /* embedded 路径走 startRelay（从 relay.mjs 导入），不能指向别处 */
    const embeddedSrc = fs.readFileSync(path.join(workbenchDir(bridge.id), 'server', 'embedded-host.mjs'), 'utf8')
    assert.match(embeddedSrc, /await import\('\.\/relay\.mjs'\)/,
      `${bridge.id}: embedded-host 必须从 ./relay.mjs 取 startRelay（与 driver 同源）`)
  }
})

test('端口与健康路径在两条路径上一致（端口不得双写不一致）', () => {
  for (const bridge of BRIDGES) {
    const cfg = loadBuildConfigSync(bridge.id)
    assert.ok(Number.isInteger(cfg.port) && cfg.port > 0, `${bridge.id}: 端口必须可解析，实际 ${cfg.port}`)
    assert.equal(cfg.healthPath, '/healthz', `${bridge.id}: driver 的健康路径应为 /healthz`)

    const embeddedSrc = fs.readFileSync(path.join(workbenchDir(bridge.id), 'server', 'embedded-host.mjs'), 'utf8')
    /* embedded 侧的端口解析必须是 config.port → runtime → DEFAULT_PORT 同序 */
    assert.match(embeddedSrc, /const port = \(config && Number\(config\.port\)\)[^]*DEFAULT_PORT/,
      `${bridge.id}: embedded 的端口解析顺序必须与 driver 同源`)
    /* 兜底端口必须取自 relay 的 DEFAULT_PORT，不得另写字面量（否则两处会漂移） */
    assert.match(embeddedSrc, /const \{ startRelay, DEFAULT_PORT \} = await import\('\.\/relay\.mjs'\)/,
      `${bridge.id}: embedded 的兜底端口必须取自 relay 的 DEFAULT_PORT`)
    /* 健康路由由共享 service-host 统一挂载（workbench-framework 只把 spec.health
     * 的**返回值**合进 body，不写死路径字符串），所以权威来源是 service-host。 */
    const serviceHostShim = fs.readFileSync(path.join(workbenchDir(bridge.id), 'server', 'shared', 'service-host.mjs'), 'utf8')
    assert.match(serviceHostShim, /export \* from '@capyclaw\/service-host/,
      `${bridge.id}: server/shared/service-host.mjs 应是指向公共包的 re-export shim`)
    const serviceHostSrc = fs.readFileSync(path.join(REPO_ROOT, 'C/packages', 'capyclaw-service-host', 'src', 'index.mjs'), 'utf8')
    assert.ok(serviceHostSrc.includes(cfg.healthPath),
      `${bridge.id}: 公共 service-host 必须挂载与 driver 相同的健康路径 ${cfg.healthPath}`)
    /* relay 侧只负责提供健康**内容**，不得另立路径 */
    const relaySrc2 = fs.readFileSync(path.join(workbenchDir(bridge.id), 'server', 'relay.mjs'), 'utf8')
    assert.ok(relaySrc2.includes('health:'),
      `${bridge.id}: relay 必须提供 health() 内容（路径由 service-host 统一挂载）`)
  }
})

test('home 环境变量在两条路径上是同一个名字（不得一个 PPT_ 一个 BRIDGE_）', () => {
  for (const bridge of BRIDGES) {
    const cfg = loadBuildConfigSync(bridge.id)
    assert.ok(cfg.envHome, `${bridge.id}: plugin.mjs 必须声明 home 环境变量`)
    assert.equal(cfg.envHome, cfg.envHomeUsed, `${bridge.id}: env 键与读取的 process.env 必须是同一个`)
    assert.equal(cfg.envHome, `${bridge.id.toUpperCase()}_BRIDGE_HOME`,
      `${bridge.id}: home env 命名应为 <BRIDGE>_BRIDGE_HOME`)

    const embeddedSrc = fs.readFileSync(path.join(workbenchDir(bridge.id), 'server', 'embedded-host.mjs'), 'utf8')
    assert.ok(embeddedSrc.includes(cfg.envHome),
      `${bridge.id}: embedded 路径必须读取同一个 home env（${cfg.envHome}）`)
  }
})

// ---------------------------------------------------------------------------
// 语义层：对同一 config 给出同解
// ---------------------------------------------------------------------------

test('driver 的 port 解析函数与 embedded 的等价逻辑对同一 config 给出同解', () => {
  for (const bridge of BRIDGES) {
    const cfg = loadBuildConfigSync(bridge.id)
    /* 产物里的写法是： port: ({ config }) => Number(config?.port) || <port>
     * 注意 ({ config }) 是字面括号，不是捕获组；只有表达式是真捕获组。 */
    const exprMatch = cfg.pluginSrc.match(/port: \(\{ config \}\) => (Number\(config\?\.port\) \|\| \d+)/)
    assert.ok(exprMatch, `${bridge.id}: plugin.mjs 的 port 解析形状变了，需同步本测试`)

    const driverPort = new Function('config', 'return ' + exprMatch[1])
    assert.equal(driverPort({ port: 41001 }), 41001, `${bridge.id}: config.port 应优先`)
    assert.equal(driverPort({}), cfg.port, `${bridge.id}: 无 config 时应回落默认端口`)
    assert.equal(driverPort(null), cfg.port, `${bridge.id}: null config 也不得抛错`)

    /* DEFAULT_PORT 定义在 constants.mjs（relay 只 re-export），必须是同一来源 */
    const constantsSrc = fs.readFileSync(path.join(workbenchDir(bridge.id), 'server', 'constants.mjs'), 'utf8')
    const defaultMatch = constantsSrc.match(/DEFAULT_PORT = (\d+)/)
    assert.ok(defaultMatch, `${bridge.id}: constants.mjs 必须定义 DEFAULT_PORT 字面量`)
    assert.equal(Number(defaultMatch[1]), cfg.port,
      `${bridge.id}: DEFAULT_PORT(${defaultMatch?.[1]}) 必须与 driver 兜底端口(${cfg.port}) 一致`)

    /* embedded 侧等价逻辑：config.port → 默认 */
    const embeddedPort = (config) => (config && Number(config.port)) || cfg.port
    for (const sample of [{ port: 41001 }, {}, null, { port: 0 }]) {
      assert.equal(embeddedPort(sample), driverPort(sample),
        `${bridge.id}: 两条路径对 ${JSON.stringify(sample)} 的端口解析不一致`)
    }
  }
})

test('启动日志真的会插值 URL（单引号里写 ${} 是字面量，曾真出过这个 bug）', () => {
  for (const bridge of BRIDGES) {
    const src = fs.readFileSync(path.join(workbenchDir(bridge.id), 'server', 'embedded-host.mjs'), 'utf8')
    const lineAssign = src.match(/const line = relay\.reused[\s\S]*?console\.log\(line\)/)
    assert.ok(lineAssign, `${bridge.id}: 找不到启动日志段落，需同步本测试`)
    const snippet = lineAssign[0]

    /* 硬约束：不得把 ${} 写进单引号字面量（那样原样打印，曾真出过）。
     * 允许两种正确写法：模板字符串插值，或显式 + 拼接。 */
    const literalLines = snippet.split('\n').filter((l) => /'[^']*\$\{/.test(l))
    assert.deepEqual(literalLines, [],
      `${bridge.id}: 单引号字符串里的 \${} 不会插值:\n${literalLines.join('\n')}`)

    const interpolates = /`[^`]*\$\{relay\.url\}`/.test(snippet) || /['"]\s*\+\s*relay\.url/.test(snippet)
    assert.ok(interpolates, `${bridge.id}: 启动日志必须真的输出 relay.url，实际:\n${snippet}`)
  }
})

// ---------------------------------------------------------------------------
// helpers（放在最后，避免干扰上面的可读性）
// ---------------------------------------------------------------------------

function loadBuildConfigSync(id) {
  const dir = workbenchDir(id)
  const pluginSrc = fs.readFileSync(path.join(dir, 'plugin.mjs'), 'utf8')
  const portMatch = pluginSrc.match(/Number\(config\?\.port\) \|\| (\d+)/)
  const envMatch = pluginSrc.match(/([A-Z_]+): config\?\.hostDir \|\| process\.env\.([A-Z_]+) \|\| ''/)
  const entryMatch = pluginSrc.match(/entry: '\.\/([^']+)'/)
  const healthMatch = pluginSrc.match(/health: \{ path: '([^']+)' \}/)
  return {
    pluginSrc,
    port: portMatch ? Number(portMatch[1]) : null,
    envHome: envMatch ? envMatch[1] : null,
    envHomeUsed: envMatch ? envMatch[2] : null,
    entry: entryMatch ? entryMatch[1] : null,
    healthPath: healthMatch ? healthMatch[1] : null,
  }
}
