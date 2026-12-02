/**
 * 单一真源守卫：同一个事实只允许有一处手写。
 *
 * 这里覆盖的是「已经统一过、但很容易被人手改回去」的四条：
 *   1. 端口 —— 工作台不选端口：构建配置里不出现端口，构建产物的宿主插件只在
 *      「没有宿主路由」的开发兜底里写 0（OS 分配）。`src/server/constants.mjs` 的
 *      DEFAULT_PORT 只服务 standalone relay 与 bridge-client 的默认地址；
 *      bridge-client 因为要整份拷进 `server/`（不能 import `../server/constants.mjs`），
 *      保留字面量，但必须与常量逐字节一致。
 *   2. 版本 —— workbench 的真源是 `src/mcp/contract.mjs` 的 PACKAGE_VERSION；
 *      项目 `package.json` 的 version 只是 npm 包外壳，必须跟着走（bump 会同步）。
 *   3. 死代码 —— `build/_head.mjs` 曾是 build-plugin.mjs 的手抄副本（已漂成 15/17 个工具），
 *      已删除；`canvas/archive/` 是早期 relay 形态的遗骸。都不许回来。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const PROJECTS = ['ppt', 'canvas', 'browser']

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const exists = (rel) => fs.existsSync(path.join(ROOT, rel))

for (const ns of PROJECTS) {
  test(`${ns}: 端口不进构建配置，业务只消费 relay/宿主给的地址`, async () => {
    const constants = await import(
      pathToFileURL(path.join(ROOT, `layers/l3-suites/${ns}/src/server/constants.mjs`)).href
    )

    /* 工作台挂宿主路由（/capyclaw/<ns>），端口是基建/OS 的决定。构建配置一旦
     * 写端口，包描述、开发兜底、用户文档就又被这个数字绑住了。 */
    const build = read(`layers/l3-suites/${ns}/build/build-plugin.mjs`)
    assert.doesNotMatch(
      build,
      /DEFAULT_PORT/,
      `${ns} 的构建配置不该再引用端口常量（端口归基建）`,
    )
    assert.doesNotMatch(
      build,
      /\bport:\s*(?:\d{4,5}|DEFAULT_PORT)/,
      `${ns} 的构建配置不得声明端口`,
    )
    assert.doesNotMatch(
      build,
      /127\.0\.0\.1:\d{4,5}/,
      `${ns} 的包描述不得写死端口（应写「挂在 dsh 的 /capyclaw/<ns>」）`,
    )

    /* 依赖倒置的核心：业务 relay 里不许出现 port —— 挂宿主路由还是开端口由
     * workbench-framework 决定（有 ctx.webServer 就挂前缀，没有才用开发兜底）。 */
    const relay = read(`layers/l3-suites/${ns}/src/server/relay.mjs`)
    assert.doesNotMatch(
      relay,
      /\bport:\s*(?:DEFAULT_PORT|\d{4,5}|process\.env)/,
      `${ns} 的 relay 不得自己声明端口（这是基建的决定）`,
    )

    /* bridge-client 会整份拷进 server/，跨目录 import 在产物里会断，所以它保留字面量；
     * 但字面量必须与常量一致——漂了就在这里红。没有端口常量的桥（ppt 已删）则要求
     * 它干脆不写死地址，只认环境变量给的 bridge URL。 */
    const bridgeClient = `layers/l3-suites/${ns}/src/mcp/bridge-client.mjs`
    if (exists(bridgeClient) && constants.BASE_PATH) {
      const text = read(bridgeClient)
      if (typeof constants.DEFAULT_PORT === 'number') {
        assert.ok(
          text.includes(`http://127.0.0.1:${constants.DEFAULT_PORT}${constants.BASE_PATH}`),
          `${ns} 的 bridge-client 默认地址必须与常量一致：http://127.0.0.1:${constants.DEFAULT_PORT}${constants.BASE_PATH}`,
        )
      } else {
        assert.doesNotMatch(
          text,
          /127\.0\.0\.1:\d{4,5}/,
          `${ns} 已没有端口常量，bridge-client 不得再写死默认地址`,
        )
      }
    }
  })

  test(`${ns}: package.json 版本跟随 PACKAGE_VERSION`, () => {
    const pkg = JSON.parse(read(`layers/l3-suites/${ns}/package.json`))
    const version = /export const PACKAGE_VERSION = '([^']+)'/.exec(
      read(`layers/l3-suites/${ns}/src/mcp/contract.mjs`),
    )?.[1]
    assert.ok(version, `${ns} 的 contract.mjs 里应有 PACKAGE_VERSION`)
    assert.equal(
      pkg.version,
      version,
      `${ns}/package.json 的 version 过期：跑 node scripts/release/bump.mjs @capyclaw/${ns}-workbench patch --write`,
    )
  })
}

test('死代码不许回来：build/_head.mjs 与 canvas/archive', () => {
  for (const ns of PROJECTS) {
    assert.equal(exists(`layers/l3-suites/${ns}/build/_head.mjs`), false, `${ns} 不该再有 _head.mjs`)
  }
  assert.equal(exists('layers/l3-suites/canvas/archive'), false, 'canvas/archive 应已删除')
})

test('canvas 只保留 relay 一条 MCP 通道', () => {
  /* standalone/ 自带一份 stdio/HTTP JSON-RPC 与 11KB 工具实现，是 relay /mcp 的第二份实现。
   * 已删除：调试请用 npm run start:workbench（或套件托管的 relay）。 */
  assert.equal(exists('layers/l3-suites/canvas/standalone'), false, 'canvas/standalone 应已删除')
  assert.equal(exists('layers/l3-suites/canvas/lib/canvas-model.mjs'), false, 'standalone 兼容 shim 应已删除')
  const pkg = JSON.parse(read('layers/l3-suites/canvas/package.json'))
  assert.equal(pkg.scripts['start:standalone'], undefined, 'start:standalone 指向已删除的入口')
})

test('运行时调优参数只有 src/server/tuning.mjs 一处', () => {
  /* canvas 曾经把手写源放在 src/mcp/tuning.mjs（构建期复制到 server/），
   * 而 src/server/relay.mjs 又 import './tuning.mjs' —— 源码态直接解析失败。
   * 现在与 ppt 一致：只在 src/server 放一份，src/mcp 通过 ../server/tuning.mjs 取。 */
  for (const ns of PROJECTS) {
    assert.equal(exists(`layers/l3-suites/${ns}/src/mcp/tuning.mjs`), false, `${ns}/src/mcp/tuning.mjs 不该存在`)
  }
  for (const ns of ['ppt', 'canvas']) {
    const client = `layers/l3-suites/${ns}/src/mcp/bridge-client.mjs`
    assert.equal(exists(client), true, `${client} 应存在`)
    assert.match(read(client), /from '\.\.\/server\/tuning\.mjs'/, `${ns} 的 bridge-client 应从 ../server/tuning.mjs 取调优参数`)
  }
  for (const ns of ['ppt', 'canvas']) {
    assert.equal(exists(`layers/l3-suites/${ns}/src/server/tuning.mjs`), true, `${ns}/src/server/tuning.mjs 应是唯一手写位置`)
  }
})

test('ppt 只保留 relay 一条 MCP 通道', () => {
  /* src/mcp/index.mjs 是自带 stdio JSON-RPC 的桌面遗留入口（与 canvas standalone 同类），
   * 工具实现在 relay 里已经有一份；删掉后 MCP 只有 relay /mcp 一条路。 */
  assert.equal(exists('layers/l3-suites/ppt/src/mcp/index.mjs'), false, 'ppt/src/mcp/index.mjs 应已删除')
  const pkg = JSON.parse(read('layers/l3-suites/ppt/package.json'))
  assert.equal(pkg.scripts['start:standalone'], undefined, 'start:standalone 指向已删除的入口')
  const readme = read('layers/l3-suites/ppt/README.md')
  assert.equal(readme.includes('start:standalone'), false, 'README 不该再宣传已删除的标准输入输出入口')
})

test('三个工作台的 /mcp 路由实现保持一致（只差注释）', () => {
  /* 20 行的路由外壳三个项目里各有一份。抽成 kit 文件要同时动 supply.manifest、
   * 三份 required 白名单和 shared 同步，收益不值；于是改成「机械保证不漂」：
   * 去掉注释与空行后逐字节比较，谁改了一处忘了另两处，这里就红。 */
  const strip = (ns) =>
    read(`layers/l3-suites/${ns}/src/server/routes/mcp.mjs`)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('/*') && !line.startsWith('*') && !line.startsWith('*/'))
      .join('\n')
  const [pptBody, canvasBody, browserBody] = PROJECTS.map(strip)
  assert.equal(canvasBody, pptBody, 'canvas 的 /mcp 路由与 ppt 实现不一致')
  assert.equal(browserBody, pptBody, 'browser 的 /mcp 路由与 ppt 实现不一致')
})

test('每个 JSON 的相对 $schema 都能解析到真实文件', () => {
  /* 曾经 11 份 dsh-suite.json 指向 `../@capyclaw/suite-kit/suite.schema.json`
   * —— 作者以为包名就是目录名，实际目录是 `capyclaw-suite-kit`，链接全是断的；
   * 另外两个 host-shell 模板指向已退役的 product-packager。编辑器因此永远在报红。
   * 这条守卫只做一件事：手写源里声明了的 schema 必须真的存在（远程 URL 跳过）。
   * `layers/l4-shell` 与 `mirror/official` 是生成镜像（整目录拷自 archive/legacy-projects/<ns>/src 与 layers），
   * 其中的相对路径只在源位置成立，所以不参与这项检查。 */
  const SKIP = new Set(['node_modules', '.git', 'dist', 'artifacts', '.proto', '.analysis', 'official'])
  const broken = []
  const walk = (dir) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        /* .tmp* 是临时/备份目录（如 .tmp-tool-host-0.1.3.bak），不是手写源，不参与校验。 */
        if (!SKIP.has(entry.name) && !entry.name.startsWith('.tmp')) walk(full)
        continue
      }
      if (!entry.name.endsWith('.json')) continue
      let json
      try { json = JSON.parse(fs.readFileSync(full, 'utf8')) } catch { continue }
      const declared = json && json['$schema']
      if (typeof declared !== 'string' || /^https?:/.test(declared)) continue
      if (!fs.existsSync(path.resolve(path.dirname(full), declared))) {
        broken.push(`${path.relative(ROOT, full)} → ${declared}`)
      }
    }
  }
  walk(ROOT)
  assert.deepEqual(broken, [], `$schema 断链：\n${broken.join('\n')}`)
})

test('编辑器地址跟着基建前缀走，不从 origin 猜', async () => {
  /* embedded 形态下桥基址是 `http://127.0.0.1:<dsh 端口>/capyclaw/<ns>/api/...`。
   * 一度用 `new URL(baseUrl()).origin + '/'` 算编辑器地址，挂载前缀被丢掉 ——
   * skill 让用户打开的其实是 dsh 根（401）。这里真跑 bridge-client：
   * 编辑器地址必须 = 桥基址去掉 BASE_PATH，前缀由基建决定、业务反推。 */
  const cases = [
    ['ppt', 'PPT_BRIDGE_URL', '/api/desktop/works/ppt-bridge'],
    ['canvas', 'CANVAS_BRIDGE_URL', '/api/desktop/works/canvas-bridge'],
  ]
  for (const [ns, envName, basePath] of cases) {
    const origin = `http://127.0.0.1:${4000 + ns.length}`
    process.env[envName] = `${origin}/capyclaw/${ns}${basePath}`
    try {
      const mod = await import(pathToFileURL(path.join(ROOT, `layers/l3-suites/${ns}/src/mcp/bridge-client.mjs`)).href)
      assert.equal(mod.editorUrl(), `${origin}/capyclaw/${ns}/`, `${ns} 的编辑器地址丢了挂载前缀`)
    } finally {
      delete process.env[envName]
    }
  }
})

test('capabilities 用内核端口给的地址，不自己拼 origin', () => {
  /* 同上一条的来源：能力模块只允许通过内核端口拿 I/O 事实。 */
  for (const ns of ['ppt', 'canvas']) {
    const source = read(`layers/l3-suites/${ns}/src/mcp/tools/capabilities/contract.mjs`)
    assert.match(source, /ctx\.status\.editorUrl/, `${ns} 的 capabilities 没走内核端口取编辑器地址`)
    assert.equal(/new URL\(.*\)\.origin/.test(source), false, `${ns} 的 capabilities 仍在用 origin 拼地址`)
  }
})

test('bridge-client 的路径是单斜杠（baseUrl 已去尾斜杠）', () => {
  /* `baseUrl()` 末尾的斜杠被剥掉了；再拼 `'//deck'` 会得到
   * `.../ppt-bridge//deck`，而桥的路由表是 `${basePath}/deck` → 一律 404。
   * 症状很隐蔽：工具照常返回，但读不到 deck、状态全走默认值。 */
  for (const ns of ['ppt', 'canvas']) {
    const source = read(`layers/l3-suites/${ns}/src/mcp/bridge-client.mjs`)
    const offenders = [...source.matchAll(/baseUrl\(\)\s*\+\s*'(\/\/[^']*)'/g)].map((hit) => hit[1])
    assert.deepEqual(offenders, [], `${ns} 的 bridge-client 用双斜杠拼路径: ${offenders.join(', ')}`)
    /* 反证：确实有走 baseUrl()+ path 的调用点，守卫不会因为「一处都没有」而空过。 */
    assert.match(source, /baseUrl\(\)\s*\+\s*'\/[a-z]/i, `${ns} 的 bridge-client 没有单斜杠路径，守卫是空的`)
  }
})
