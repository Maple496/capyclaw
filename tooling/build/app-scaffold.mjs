#!/usr/bin/env node
/**
 * App 脚手架 —— 生成一个符合 `docs/APP-STANDARD.md` 的最小 direct 型 app。
 *
 * 它只做一件事：把「一个 app 必须有的文件」按标准一次写对。
 * 生成完**不**自动登记注册表——在 tooling/build/apps.mjs 的 APPS 里加一行是
 * 一次有意识的产品决定，脚手架不替你做。
 *
 * 用法：
 *   node tooling/build/app-scaffold.mjs --id demo --title "演示套件" --tool-prefix demo_ --skill demo-guide
 *   node tooling/build/app-scaffold.mjs --id demo --out D:/tmp/demo --force
 *
 * 生成结构：
 *   <out>/
 *     dsh-suite.json    base + 一个 runtime（表面）+ 一个 skills 成员
 *     package.json      @capyclaw/<id>-suite（身份唯一来源）
 *     cordis.patch.yml
 *     README.md
 *     workbench/        package.json + plugin.mjs + lib/host.mjs（表面骨架）
 *     skill/<skill>/    package.json + plugin.mjs + cordis.patch.yml + skills/<skill>/SKILL.md
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function parseArgs(argv) {
  const args = { id: '', title: '', toolPrefix: '', skill: '', out: '', force: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) throw new Error(`${arg} 需要一个值`)
      i += 1
      return value
    }
    if (arg === '--id') args.id = next()
    else if (arg === '--title') args.title = next()
    else if (arg === '--tool-prefix') args.toolPrefix = next()
    else if (arg === '--skill') args.skill = next()
    else if (arg === '--out') args.out = next()
    else if (arg === '--force') args.force = true
    else if (arg === '--help' || arg === '-h') args.help = true
    else throw new Error(`未知参数：${arg}`)
  }
  return args
}

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const PREFIX = /^[a-z][a-z0-9]*_$/

function validate(args) {
  const problems = []
  if (!args.id) problems.push('缺 --id（kebab-case，如 demo）')
  else if (!KEBAB.test(args.id)) problems.push(`--id 必须是 kebab-case：${args.id}`)
  if (!args.title) problems.push('缺 --title（套件标题）')
  if (!args.toolPrefix) problems.push('缺 --tool-prefix（如 demo_，必须以单个下划线结尾）')
  else if (!PREFIX.test(args.toolPrefix)) problems.push(`--tool-prefix 形如 demo_：${args.toolPrefix}`)
  if (!args.skill) problems.push('缺 --skill（skill 名，kebab-case，如 demo-guide）')
  else if (!KEBAB.test(args.skill)) problems.push(`--skill 必须是 kebab-case：${args.skill}`)
  if (problems.length) {
    for (const problem of problems) console.error(`✗ ${problem}`)
    console.error('\n用法：node tooling/build/app-scaffold.mjs --id demo --title "演示套件" --tool-prefix demo_ --skill demo-guide')
    process.exit(2)
  }
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function suiteManifest(args) {
  const runtime = `@capyclaw/${args.id}-workbench`
  const skill = `@capyclaw/${args.id}-skill-${args.skill}`
  const mountPath = `/capyclaw/${args.id}`
  const manifest = {
    $schema: '../../../layers/l2-libraries/capyclaw-suite-kit/suite.schema.json',
    title: args.title,
    description: `${args.title}：一个 surface（${args.id}-workbench）+ ${args.skill} skill。公共基建（toolHost / serviceHost）由产品统一提供，需同一 profile 启用。`,
    base: ['@capyclaw/tool-host', '@capyclaw/service-host'],
    packages: {
      [runtime]: {
        role: 'runtime',
        version: '^0.1.0',
        path: './workbench',
        requires: {
          capabilities: {
            'host.http': '^1.0.0',
            'tools.registry': '^1.0.0',
          },
        },
        provides: {
          tools: [`${args.toolPrefix}*`],
          capabilities: {
            [`${args.id}.surface`]: '0.1.0',
          },
        },
        surfaceLifecycle: {
          hooks: ['onVisibility', 'suspendRender', 'resumeRender', 'rehydrate'],
          headlessObservation: true,
        },
      },
      [skill]: {
        role: 'skills',
        version: '^0.1.0',
        path: `./skill/${args.skill}`,
        requires: {
          [runtime]: '^0.1.0',
        },
        provides: {
          skills: [args.skill],
        },
      },
    },
    rows: [
      { id: `${args.id}-workbench`, name: runtime, config: { mountPath } },
      { id: `${args.id}-skill-${args.skill}`, name: skill },
    ],
    checks: [],
  }
  return JSON.stringify(manifest, null, 2) + '\n'
}

function suitePackage(args) {
  const pkg = {
    name: `@capyclaw/${args.id}-suite`,
    version: '0.1.0',
    description: `${args.title}：${args.id}-workbench（表面）+ ${args.skill} skill。`,
    type: 'module',
    engines: { node: '>=20' },
    dsh: {
      bundle: { patch: './cordis.patch.yml' },
      suite: './dsh-suite.json',
      category: 'service',
      platform: 'both',
    },
    meta: { title: args.title, description: `${args.title}（脚手架生成，按需补全）。` },
    scripts: {
      'suite:validate': 'node ../../../layers/l2-libraries/capyclaw-suite-kit/bin/dsh-suite.mjs validate .',
      'suite:compose': 'node ../../../layers/l2-libraries/capyclaw-suite-kit/bin/dsh-suite.mjs compose . --out .',
    },
    files: ['dsh-suite.json', 'cordis.patch.yml', 'README.md'],
    dependencies: {
      [`@capyclaw/${args.id}-workbench`]: '^0.1.0',
      [`@capyclaw/${args.id}-skill-${args.skill}`]: '^0.1.0',
      '@capyclaw/foundation': '^0.1.14',
      '@capyclaw/plugin-kit': '^0.2.12',
      '@capyclaw/service-host': '^0.1.12',
      '@capyclaw/suite-kit': '^0.2.6',
      '@capyclaw/tool-host': '^0.3.7',
    },
    license: 'MIT',
    publishConfig: { access: 'public' },
  }
  return JSON.stringify(pkg, null, 2) + '\n'
}

/* 套件外壳与两个成员的 bundle patch：只有插入行，没有别的动作。 */
function suitePatch(args) {
  return [
    '# 由 @capyclaw/suite-kit 使用；改 dsh-suite.json 后重跑 suite:compose。',
    '- insert:',
    `    - id: ${args.id}-workbench`,
    `      name: "@capyclaw/${args.id}-workbench"`,
    `      config: {"mountPath":"/capyclaw/${args.id}"}`,
    `    - id: ${args.id}-skill-${args.skill}`,
    `      name: "@capyclaw/${args.id}-skill-${args.skill}"`,
    '',
  ].join('\n')
}

function workbenchPackage(args) {
  const pkg = {
    name: `@capyclaw/${args.id}-workbench`,
    version: '0.1.0',
    description: `${args.title}：表面（HTTP 挂载 + ${args.toolPrefix}* 工具）。`,
    type: 'module',
    main: 'plugin.mjs',
    exports: { '.': './plugin.mjs', './package.json': './package.json' },
    engines: { node: '>=20' },
    dsh: {
      member: true,
      category: 'service',
      platform: 'both',
      requires: {
        capabilities: { 'host.http': '^1.0.0', 'tools.registry': '^1.0.0' },
      },
    },
    meta: { title: args.title, description: `${args.title}的表面骨架。` },
    files: ['plugin.mjs', 'lib/'],
    dependencies: {
      '@capyclaw/foundation': '^0.1.14',
      '@capyclaw/plugin-kit': '^0.2.12',
    },
    license: 'MIT',
    private: true,
  }
  return JSON.stringify(pkg, null, 2) + '\n'
}

function workbenchPlugin(args) {
  return `/**
 * @capyclaw/${args.id}-workbench：表面成员（脚手架骨架）。
 *
 * TODO 在这里实现表面：注册 ${args.toolPrefix}* 工具、挂载 /capyclaw/${args.id} 页面。
 * 现在它只做一件事——把成员真实地挂进内核，方便先跑通清单与拼装。
 */
import { createPlugin, rawPlugin } from '@capyclaw/foundation/abi'
import { name as hostName, apply as applyHost } from './lib/host.mjs'

export const { name, inject, apply } = createPlugin({
  name: hostName,
  inject: ['webServer'],
  implements: [rawPlugin(({ ctx, config }) => applyHost(ctx, config))],
}, import.meta.url)
`
}

function workbenchHost(args) {
  return `/**
 * ${args.title} 的宿主半（脚手架骨架）。
 *
 * 约定（见 docs/APP-STANDARD.md）：
 * - 私有实现住 app 目录内，不 import 别的 app 的文件；
 * - 工具经 @capyclaw/tool-host 注册（tools.registry 能力由底座提供）；
 * - 页面挂到 config.mountPath（默认 /capyclaw/${args.id}），路由与端口由基建决定。
 */
export const name = '@capyclaw/${args.id}-workbench'

export function apply(ctx, config = {}) {
  const mountPath = config.mountPath || '/capyclaw/${args.id}'
  ctx.logger?.info?.('[${args.id}] 表面已挂载：' + mountPath)
  // TODO 1：注册工具（${args.toolPrefix}*）
  // TODO 2：挂载页面（ctx.webServer / host.http）
  return () => {
    ctx.logger?.info?.('[${args.id}] 表面已卸载')
  }
}
`
}

function skillPackage(args) {
  const pkg = {
    name: `@capyclaw/${args.id}-skill-${args.skill}`,
    version: '0.1.0',
    description: `${args.title}：${args.skill} skill（教 AI 用 ${args.toolPrefix}* 工具）。`,
    type: 'module',
    main: 'plugin.mjs',
    exports: { '.': './plugin.mjs', './package.json': './package.json' },
    engines: { node: '>=20' },
    dsh: {
      bundle: { patch: './cordis.patch.yml' },
      category: 'skills',
      platform: 'both',
    },
    meta: { title: `${args.title} skill`, description: `${args.skill} skill 骨架。` },
    files: ['plugin.mjs', 'skills/', 'cordis.patch.yml', 'README.md'],
    dependencies: { '@capyclaw/foundation': '^0.1.14' },
    license: 'MIT',
    private: true,
  }
  return JSON.stringify(pkg, null, 2) + '\n'
}

function skillPlugin(args) {
  return `/**
 * @capyclaw/${args.id}-skill-${args.skill}：单 skill provider（foundation ABI）。
 */
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: '${args.id}-skill-${args.skill}',
  requires: ['os.skills@^1'],
  implements: [skillProvider({
    name: 'dsh-${args.id}-${args.skill}',
    skill: './skills/${args.skill}',
  })],
}, import.meta.url)
`
}

function skillPatch(args) {
  return [
    `# @capyclaw/${args.id}-skill-${args.skill} bundle patch：只注册一个 skill provider。`,
    '- insert:',
    `    - id: ${args.id}-skill-${args.skill}`,
    `      name: "@capyclaw/${args.id}-skill-${args.skill}"`,
    '',
  ].join('\n')
}

function skillDoc(args) {
  return [
    '---',
    `name: ${args.skill}`,
    `description: ${args.title} 的操作说明：什么时候用、先做什么、${args.toolPrefix}* 工具怎么用、失败怎么办。AI 在处理「${args.title}」相关任务时加载它。`,
    `whenToUse: 用户要求使用${args.title}相关能力、或调用 ${args.toolPrefix}* 工具时。`,
    '---',
    '',
    `# ${args.title}`,
    '',
    `> 脚手架骨架：把「怎么判断该用、第一步做什么、失败怎么说」写清楚，AI 才不会乱试。`,
    '',
    '## 启动（每次任务先做）',
    '',
    `1. 先调用 \`${args.toolPrefix}status\`（如已有）确认能力面就绪；缺失时按提示让用户安装/启用本套件，不要猜。`,
    '',
    '## 工具',
    '',
    `- \`${args.toolPrefix}*\`：待实现（在 workbench/lib/host.mjs 里注册）。`,
    '',
    '## 失败处理',
    '',
    '- 工具返回错误码时，先读错误文本里给的处理建议，不要重复同样的调用。',
    '',
  ].join('\n')
}

function readme(args) {
  return [
    `# ${args.title}（@capyclaw/${args.id}-suite）`,
    '',
    '由 `node tooling/build/app-scaffold.mjs` 生成，符合 [docs/APP-STANDARD.md](../../../docs/APP-STANDARD.md)。',
    '',
    '## 结构',
    '',
    '- `workbench/` —— 表面：工具 + 页面（唯一 runtime 成员，`rows[0]`）',
    `- \`skill/${args.skill}/\` —— skill：教 AI 怎么用这套能力`,
    `- \`dsh-suite.json\` —— 清单：底座只写名字，身份从 package.json 继承`,
    '',
    '## 下一步',
    '',
    '1. 实现 `workbench/lib/host.mjs` 里的 TODO（注册工具、挂页面）',
    `2. 补全 \`skill/${args.skill}/skills/${args.skill}/SKILL.md\``,
    '3. 在 `tooling/build/apps.mjs` 的 `APPS` 里登记（`{ id, kind: \'direct\' }`）',
    '4. `npm run check:apps` → `npm run assemble:' + args.id + '` → `npm run check`',
    '',
  ].join('\n')
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('node tooling/build/app-scaffold.mjs --id demo --title "演示套件" --tool-prefix demo_ --skill demo-guide [--out DIR] [--force]')
    return
  }
  validate(args)
  const outDir = path.resolve(args.out || path.join(REPO_ROOT, 'layers/l3-suites', args.id))
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length && !args.force) {
    console.error(`✗ 目标目录已存在且非空：${outDir}\n  确认要覆盖时加 --force`)
    process.exit(2)
  }

  write(path.join(outDir, 'dsh-suite.json'), suiteManifest(args))
  write(path.join(outDir, 'package.json'), suitePackage(args))
  write(path.join(outDir, 'cordis.patch.yml'), suitePatch(args))
  write(path.join(outDir, 'README.md'), readme(args))

  write(path.join(outDir, 'workbench/package.json'), workbenchPackage(args))
  write(path.join(outDir, 'workbench/plugin.mjs'), workbenchPlugin(args))
  write(path.join(outDir, 'workbench/lib/host.mjs'), workbenchHost(args))

  const skillDir = path.join(outDir, 'skill', args.skill)
  write(path.join(skillDir, 'package.json'), skillPackage(args))
  write(path.join(skillDir, 'plugin.mjs'), skillPlugin(args))
  write(path.join(skillDir, 'cordis.patch.yml'), skillPatch(args))
  write(path.join(skillDir, `skills/${args.skill}/SKILL.md`), skillDoc(args))

  console.log(`✓ 已生成 app：${path.relative(REPO_ROOT, outDir).replace(/\\/g, '/')}`)
  console.log('')
  console.log('  下一步：')
  console.log('  1. 实现 workbench/lib/host.mjs 的 TODO')
  console.log('  2. 在 tooling/build/apps.mjs 的 APPS 里登记一行（脚手架不自动写注册表）')
  console.log(`  3. npm run check:apps && npm run assemble:${args.id}`)
}

main()