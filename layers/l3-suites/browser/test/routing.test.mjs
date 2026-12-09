/**
 * 能力路由卡契约（docs/能力路由规范.md）+ 2026-11-27 事故回归。
 *
 * 事故：session-633bdda9 用户说「帮我打开我的 bilibili」，模型把「打开」判成桌面
 * GUI 动作，加载 remote-screen → rsp_status → rsp_screen 去抓屏，用户手动中断。
 * 根因之一：browser 套件是**手写** embedded-host，没走 toolHost.registerWithDsh
 * 的自动声明路径，所以只 declareTools 没有 declareRouting —— 未锁定会话的
 * 「能力路由表」里整行 browser 消失，模型只能靠工具描述猜领域。
 *
 * 本测试钉死三件事：
 *   1. 卡本身内容完整，且明写「网站」类说法 + 把桌面 GUI 动作指给 rsp；
 *   2. embedded-host 把工具面交给内核端口 ctx.os.workbench，并且 domain 绑定 'browser'；
 *   3. 该装配器（唯一实现：foundation/lib/workbench/faces.mjs）两条路径都保证
 *      declareRouting（规范路径交给 registerWithDsh 自动声明，老宿主降级路径显式声明）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
/* layers/l3-suites/browser → 仓库根 */
const REPO = path.resolve(ROOT, '..', '..', '..')
const FACES = path.join(REPO, 'layers', 'l0-foundation', 'capyclaw-foundation', 'lib', 'workbench', 'faces.mjs')

test('browser 路由卡内容完整，且明确覆盖「打开网站」、把桌面 GUI 指给 rsp', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'src', 'mcp', 'tools', 'index.mjs')).href)
  const { ROUTING, registry } = mod
  assert.ok(ROUTING, '必须导出 ROUTING 路由卡')
  assert.ok(String(ROUTING.whenToUse || '').trim(), 'whenToUse 必填（空卡会被 modeGate 丢弃）')
  assert.ok(Array.isArray(ROUTING.entryTools) && ROUTING.entryTools.length > 0, 'entryTools 不能为空')
  assert.equal(typeof ROUTING.order, 'number', 'order 必须是数字（排序用）')

  const triggers = (ROUTING.triggers || []).join(' ')
  const text = `${ROUTING.whenToUse} ${triggers}`
  assert.match(text, /网站/, '卡里必须出现「网站」：用户说的就是「打开我的 bilibili」')
  assert.match(ROUTING.whenToUse, /互联网/, 'whenToUse 要写清这是互联网上的动作')

  const notFor = (ROUTING.notFor || []).join(' ')
  assert.match(notFor, /rsp/, 'notFor 必须点名「本机桌面 GUI 动作归 rsp」，否则两卡互相吞活')

  /* relay 从 registry.ROUTING 取卡再交给 tool-host；卡没挂在 registry 上等于没声明。 */
  assert.equal(registry.ROUTING, ROUTING, 'relay.mjs 读的是 registry.ROUTING，卡必须挂在 registry 上')
})

test('入口以 workbench@1 标准插件声明工作台，domain=browser（路由卡必被声明）', () => {
  /* 宿主自 2026-12-08 起由 build-plugin.mjs 的 host 配置经模板生成（tooling/build/bridge-build.mjs，
   * service 形态），所以读产物而不是 src；断言不变。 */
  const src = fs.readFileSync(path.join(ROOT, 'artifacts', 'plugin', 'capyclaw-browser-workbench', 'server', 'embedded-host.mjs'), 'utf8')
  const entry = fs.readFileSync(path.join(ROOT, 'artifacts', 'plugin', 'capyclaw-browser-workbench', 'plugin.mjs'), 'utf8')
  /* 标准接口：入口声明插件（ABI 校验点），宿主只提供身份数据 + setup。 */
  assert.match(entry, /from '@capyclaw\/foundation\/abi'/, '入口必须走 foundation ABI（标准插件，不是手写装配）')
  assert.match(entry, /createPlugin\(\{/, '入口必须用 createPlugin 产出标准插件定义')
  assert.match(entry, /implements:\s*\[\s*workbench\(\{[\s\S]*?domain:\s*'browser'/, "入口必须声明 workbench({ domain: 'browser' })，领域归属只此一处")
  assert.match(entry, /requires:\s*\[\s*'os\.workbench@\^1'\s*\]/, '必须声明 os.workbench 能力依赖（依赖倒置：端口由内核提供）')
  assert.doesNotMatch(entry, /rawPlugin\(/, '工作台不得再走 raw@1 逃生舱')
  /* 生成的 service 宿主必须把 relay 的注册表（卡挂在它上面）原样交回内核，domain 绑定 browser。 */
  assert.match(src, /registry: relay\.tools,/, '宿主必须交回 relay.tools（registry.ROUTING 在它上面），卡才能随注册表进路由表')
  assert.match(src, /domain: 'browser'/, '宿主句柄的 domain 必须是 browser')
  assert.doesNotMatch(src, /tools\.register\(/, '装配细节属于内核适配器：宿主内不得再手写 tools.register')
  assert.doesNotMatch(src, /@capyclaw\/suite-kit/, '应用层不得依赖装配库：面装配唯一实现在 foundation/lib/workbench/faces.mjs')
  assert.doesNotMatch(src, /createPlugin\(/, '插件声明在入口，宿主不做 ABI 声明')
})

test('装配器两条路径都声明路由卡：规范路径交 registerWithDsh 自动声明，老宿主显式 declareRouting', () => {
  const faces = fs.readFileSync(FACES, 'utf8')
  /* 规范路径：卡随 registry 一起交给 registerWithDsh（它在内部 declareRouting(domain, registry.ROUTING)）。 */
  assert.match(faces, /registerWithDsh\(\s*\{ tools, systemPrompt \},\s*registry,\s*\{ domain \}/,
    '规范路径必须把 registry 交给 registerWithDsh（含 registry.ROUTING），由它自动声明路由卡')
  /* 降级路径：老宿主没 registerWithDsh，必须自己把卡挂到同一个 modeGate 上。 */
  assert.match(faces, /declareRouting\(domain, registry\.ROUTING\)/,
    '老宿主降级路径必须显式 declareRouting(domain, registry.ROUTING)，否则该领域从路由表整行消失')
})