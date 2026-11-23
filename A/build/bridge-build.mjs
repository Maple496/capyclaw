/**
 * 项目构建公共库：三个项目（ppt / canvas / browser）的 build/build-plugin.mjs
 * 共用的构建驱动（runBridgeBuild）、受检写文件原语、基建供应表（INFRA_KIT_FILES）、
 * skill 包生成、工具契约 markdown、组合锁、suite patch 生成与 workbench host 模板。
 *
 * 分工：本库是唯一的流水线实现；各项目的 projects/<id>/build/build-plugin.mjs
 * 只保留差异声明（SKILL_PACKAGES 表、COPIES 表、拼接哪些基建文件、sanity 清单）。
 *
 * 仓库根从本文件位置反推，不依赖项目目录层级——项目可以整体移动而不影响构建。
 *
 * 等价性约束：除 host.mjs（历史上有政策/注释漂移，模板统一口径）外，本库生成的
 * 文件内容必须与历史产物字节级一致—— `build-plugin.mjs --check` 的漂移检查
 * 通过即为等价性证明。
 */
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { loadSuiteManifest } from '@capyclaw/suite-kit'
import { satisfies } from '../../C/packages/capyclaw-foundation/abi/version.mjs'
import {
  bridgeCapabilities, declareBridge, DOC_MODEL_VERSION,
} from '../../C/packages/capyclaw-foundation/abi/bridge.mjs'
import {
  surfaceLifecycleCapability, assertSurfaceLifecycle,
} from '../../C/packages/capyclaw-foundation/abi/visibility.mjs'
import { checkSuiteDrift } from './check-suite-drift.mjs'
import { syncSharedDir, shimText } from './sync-shared.mjs'
import { assertContains, assertFields, assertRendered } from './lib/assert-build.mjs'

/** 仓库根（build/ 的上一级）。 */
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * 公共基建行 id：由 `@capyclaw/core` 这一个 bundle 唯一声明。
 *
 * 为什么功能包一律不能再写这些行：dsh 的卸载守卫按「该 bundle 声明过的行是否仍以
 * 活动 fiber 挂着」判定，多个 bundle 共用同一行 → 卸任何一个都报
 * "其他配置仍在使用这个组合包的组件"。同时 dsh 的 loader 用 tree.store[id] 折叠
 * 同 id 的 insert，重复声明不会多起实例，只会把卸载路径焊死。
 */
export const INFRA_ROW_IDS = new Set([
  'capyclaw-foundation',
  'tool-host',
  'service-host',
  'asset-service',
  'service-broker',
  'editor-host',
])

// ---------------------------------------------------------------------------
// 受检文件原语（写前比对；--check 模式只报漂移不落盘）
// ---------------------------------------------------------------------------

/** 创建一组绑定 checkOnly 模式的文件原语。 */
export function createCheckedFs(checkOnly) {
  /* 本次构建真正产出的绝对路径集合——产物白名单闸（assertNoStrayFiles）据此判定
   * 「产物目录里出现了构建不产出、也没有登记来源的文件」。 */
  const produced = new Set()
  const markProduced = (file) => produced.add(join(file).split('\\').join('/'))

  function fail(msg) {
    if (checkOnly) throw new Error('[check] ' + msg)
    throw new Error(msg)
  }

  function writeChecked(file, content, label) {
    markProduced(file)
    const prev = existsSync(file) ? readFileSync(file, 'utf8') : null
    if (prev === content) {
      console.log(`· ${label} 已是最新`)
      return
    }
    if (checkOnly) throw new Error(`[check] ${label} 不是最新，请运行 npm run build`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    console.log(`✓ ${label}`)
  }

  function copyChecked(src, dst, label) {
    if (!existsSync(src)) fail('缺少 kit 源文件: ' + src)
    writeChecked(dst, readFileSync(src, 'utf8'), label)
  }

  /** 拍平到 infra 根的 kit 文件：'../tuning.mjs' 需改写为 './tuning.mjs'，
   * 否则会解析到 server/tuning.mjs（relay 调优，键不同）造成静默错配。 */
  function copyFlattened(src, dst, label) {
    if (!existsSync(src)) fail('缺少 kit 源文件: ' + src)
    const content = readFileSync(src, 'utf8').replaceAll("'../tuning.mjs'", "'./tuning.mjs'")
    writeChecked(dst, content, label)
  }

  function listFiles(dir, base = dir) {
    const out = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...listFiles(full, base))
      else out.push(relative(base, full).split('\\').join('/'))
    }
    return out.sort()
  }

  function syncDir(src, dst, label, ignore = []) {
    if (!existsSync(src)) fail('缺少目录: ' + src)
    const filtered = (files) => files.filter((file) => !ignore.includes(file))
    const want = filtered(listFiles(src))
    for (const rel of want) markProduced(join(dst, rel))
    const have = existsSync(dst) ? filtered(listFiles(dst)) : null
    const identical = have !== null
      && want.join('\n') === have.join('\n')
      && want.every((rel) => readFileSync(join(src, rel), 'utf8') === readFileSync(join(dst, rel), 'utf8'))
    if (checkOnly) {
      if (have === null || want.join('\n') !== have.join('\n')) {
        throw new Error(`[check] ${label}/ 文件集不是最新，请运行 npm run build`)
      }
      for (const rel of want) {
        if (readFileSync(join(src, rel), 'utf8') !== readFileSync(join(dst, rel), 'utf8')) {
          throw new Error(`[check] ${label}/${rel} 不是最新，请运行 npm run build`)
        }
      }
      console.log(`· ${label}/ 已是最新`)
      return
    }
    if (identical) {
      console.log(`· ${label}/ 已是最新`)
      return
    }
    rmSync(dst, { recursive: true, force: true })
    mkdirSync(dst, { recursive: true })
    cpSync(src, dst, { recursive: true })
    console.log(`✓ 拷贝 ${label}/（${want.length} 个文件）`)
  }

  /** 把手写源码树逐文件拷进产物（不删除目标里的生成文件）。
   *  手写服务端代码住在 projects/<id>/src/server/，产物目录只保留生成物；
   *  check 模式只比对源文件，产物里多出的文件不在此处判断（由各包 sanity 清单覆盖）。 */
  function copyTree(src, dst, label) {
    if (!existsSync(src)) fail('缺少源码目录: ' + src)
    for (const rel of listFiles(src)) {
      writeChecked(join(dst, rel), readFileSync(join(src, rel), 'utf8'), `${label}/${rel}`)
    }
  }

  return { fail, writeChecked, copyChecked, copyFlattened, copyTree, listFiles, syncDir, checkOnly, produced, markProduced }
}

/** 递归列出目录下的相对路径（posix 分隔）。 */
export function walkFiles(dir, base = dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, base))
    else out.push(relative(base, full).split('\\').join('/'))
  }
  return out.sort()
}

/**
 * 产物白名单闸：产物目录里只允许出现「构建产出的文件」。
 *
 * 这是 B/C 段「不得有手写代码」的机械保证——任何人往 artifacts/ 里塞一个文件，
 * 下一次 build 就会失败并点名该文件，而不是让它悄悄流进 zip。
 *
 * ignore：运行时状态目录（relay 的 hostDir、锁文件等），按产物内相对路径匹配。
 */
export function findStrayFiles({ pluginRoot, produced, ignore = [] }) {
  const stray = []
  if (!existsSync(pluginRoot)) return stray
  for (const rel of walkFiles(pluginRoot)) {
    const abs = join(pluginRoot, rel).split('\\').join('/')
    if (produced.has(abs)) continue
    if (ignore.some((pattern) => pattern.test(rel))) continue
    stray.push(rel)
  }
  return stray.sort()
}

// ---------------------------------------------------------------------------
// skill 单包生成（两 bridge 的 SKILL_PACKAGES 条目同构）
// ---------------------------------------------------------------------------

export const skillPkgDir = (pluginRoot, entry) => join(pluginRoot, entry.dir)

/**
 * 单 skill 插件的 plugin.mjs（foundation ABI）。
 *
 * 这是迁移后的唯一手写面：描述符 + 三个导出，装配由 foundation 内核完成。
 * 旧的 lib/index.mjs + lib/provider.mjs 在同一个构建里删除，不再保留双路径。
 */
export function renderSkillPlugin(entry, cfg) {
  return [
    `/** ${entry.name}（目录 ${entry.dir}）：单 skill provider（foundation ABI）。 */`,
    `import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'`,
    '',
    'export const { name, inject, apply } = createPlugin({',
    `  name: '${cfg.ns}-skill-${entry.slug}',`,
    "  requires: ['os.skills@^1'],",
    '  implements: [skillProvider({',
    `    name: ${JSON.stringify(cfg.providerPrefix + '-' + entry.slug)},`,
    `    skill: './skills/${entry.skill}',`,
    `    contract: './contract/${cfg.contractFile}',`,
    `    note: (version, skillName) => (${cfg.noteSkipExpr}`,
    "      ? ''",
    `      : ${cfg.noteExpr}),`,
    '  })],',
    '}, import.meta.url)',
    '',
  ].join('\n')
}

/** 仓库元数据（生成的 skill 包 package.json 尾部的 repository/bugs/homepage）。 */
const REPO_META = {
  git: 'git+https://github.com/Maple496/capyclaw.git',
  bugs: 'https://github.com/Maple496/capyclaw/issues',
  tree: 'https://github.com/Maple496/capyclaw/tree/main',
}

/**
 * 组装一个单 skill provider 包（package.json / cordis.patch.yml / lib / skills / README）。
 *
 * cfg:
 *   nsLabel        'PPT' | 'Canvas'（description/meta 前缀）
 *   ns             'ppt' | 'canvas'（cordis insert id 前缀）
 *   contractFile   'ppt-contract.json' | 'canvas-contract.json'
 *   providerPrefix 'dsh-ppt' | 'dsh-canvas'
 *   noteSkipExpr   contractNote 的豁免表达式（JS 源码串，入参 skillName）
 *   noteExpr       contractNote 文案表达式（JS 源码串，如 '契约：… ' + version + '。…'）
 */
export function syncSkillPackage(entry, { ctx, pluginRoot, kitRoot, root, cfg }) {
  const pkgDir = skillPkgDir(pluginRoot, entry)
  /* 包目录的仓内相对路径（repository.directory / homepage 用） */
  const pkgDirRel = relative(REPO_ROOT, pkgDir).split('\\').join('/')
  const pkgJson = JSON.stringify({
    name: entry.name,
    version: entry.version,
    description: `${cfg.nsLabel} skill：${entry.description}`,
    type: 'module',
    main: './plugin.mjs',
    exports: { '.': './plugin.mjs', './package.json': './package.json' },
    engines: { node: '>=18', dsh: '^0.2.0-rc.2' },
    publishConfig: { access: 'public' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, category: 'skills', platform: 'both' },
    meta: { title: `${cfg.nsLabel} Skill · ${entry.title}`, description: entry.description },
    files: ['plugin.mjs', 'skills/', 'contract/', 'cordis.patch.yml', 'README.md'],
    license: 'MIT',
    dependencies: { '@capyclaw/foundation': '^0.1.1' },
    repository: { type: 'git', url: REPO_META.git, directory: pkgDirRel },
    bugs: { url: REPO_META.bugs },
    homepage: `${REPO_META.tree}/${pkgDirRel}#readme`,
  }, null, 2) + '\n'
  ctx.writeChecked(join(pkgDir, 'package.json'), pkgJson, `${entry.dir}/package.json`)
  ctx.writeChecked(join(pkgDir, 'cordis.patch.yml'), [
    `# ${entry.name}（目录 ${entry.dir}） bundle patch：只注册 ${entry.skill} 一个 skill provider。`,
    '- insert:',
    `    - id: ${cfg.ns}-skill-${entry.slug}`,
    `      name: "${entry.name}"`,
    '',
  ].join('\n'), `${entry.dir}/cordis.patch.yml`)
  ctx.writeChecked(join(pkgDir, 'plugin.mjs'), renderSkillPlugin(entry, cfg), `${entry.dir}/plugin.mjs`)
  /* 迁移到 foundation ABI 后，旧的装配文件必须消失——不允许双路径并存。 */
  for (const stale of [join(pkgDir, 'lib', 'index.mjs'), join(pkgDir, 'lib', 'provider.mjs')]) {
    if (!existsSync(stale)) continue
    const label = relative(pkgDir, stale).split('\\').join('/')
    if (ctx.checkOnly) throw new Error(`[check] ${entry.dir}/${label} 应删除（已迁移到 foundation ABI）`)
    rmSync(stale, { force: true })
    console.log(`✓ 删除 ${entry.dir}/${label}`)
  }
  const libDir = join(pkgDir, 'lib')
  if (existsSync(libDir) && readdirSync(libDir).length === 0) rmSync(libDir, { recursive: true, force: true })
  ctx.syncDir(join(root, 'src', 'skills', entry.skill), join(pkgDir, 'skills', entry.skill), `${entry.dir}/skills/${entry.skill}`, ['references/tool-contract.md'])
  ctx.writeChecked(join(pkgDir, 'README.md'), `# ${entry.name}\n\n${cfg.nsLabel} skill 单包：\`${entry.skill}\`。只注册一个 skill provider，不启动服务。\n`, `${entry.dir}/README.md`)
}

// ---------------------------------------------------------------------------
// 工具契约 markdown / MCP 拷贝 / 编辑器打包 / 资产
// ---------------------------------------------------------------------------

/** 工具契约参考 markdown（写入 skill 包 references/tool-contract.md）。 */
export function renderToolContractMarkdown(contract, title) {
  const lines = [
    `# ${title} 工具契约`,
    '',
    `- contractVersion: \`${contract.contractVersion}\``,
    `- packageVersion: \`${contract.packageVersion}\``,
    `- toolCount: ${contract.toolCount}`,
    `- features: ${contract.features.map((f) => `\`${f}\``).join(', ')}`,
    '',
    '## 能力',
    '',
    ...contract.capabilities.map((cap) => `- \`${cap.id}\`（${cap.title}）：${cap.tools.map((name) => `\`${name}\``).join(', ')}`),
    '',
    '> 本文件由 npm run build 生成，禁止手改。',
    '',
  ]
  for (const tool of contract.tools) {
    lines.push(`## \`${tool.name}\``, '', `- kind: \`${tool.kind}\``, `- since: \`${tool.since}\``, `- capability: \`${tool.capability || '-'}\``, '', tool.description || '', '')
    if (tool.inputSchema) {
      lines.push('```json', JSON.stringify(tool.inputSchema, null, 2), '```', '')
    }
  }
  return lines.join('\n')
}

/** MCP 源文件逐条拷贝进 workbench（内容一致跳过，漂移即报）。 */
export function copyMcpEntries(copies, { root, workbench, ctx }) {
  for (const [src, dst] of copies) {
    const from = join(root, src), to = join(workbench, dst)
    if (!existsSync(from)) ctx.fail('缺少源: ' + from)
    ctx.writeChecked(to, readFileSync(from, 'utf8'), dst)
  }
}

/** esbuild 打包编辑器（bundle IIFE）→ editor/app.js。
 *
 * 缺省落 workbench/editor/；声明了 editorPackage 的 bridge 传 destDir，把 app.js
 * 落进独立的编辑器成员包（资产在包根）。源码入口不变（src/editor/main.js）。
 *
 * absWorkingDir 固定为仓库根：esbuild 会把模块注释里的路径按 absWorkingDir 相对化，
 * 不固定就会「从哪个目录跑构建，产物就不同」——直接跑项目构建与根 build-all 并行
 * 会产出两份内容不同、大小相同的 app.js，--check 表现为假漂移。
 */
export async function buildEditorApp({ root, workbench, ctx, esbuild, destDir = null, label = null }) {
  const out = await esbuild.build({
    absWorkingDir: REPO_ROOT,
    entryPoints: [join(root, 'src', 'editor', 'main.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    write: false,
    legalComments: 'none',
    charset: 'utf8',
  })
  const js = out.outputFiles[0].text
  ctx.writeChecked(join(destDir || join(workbench, 'editor'), 'app.js'), js,
    (label || 'editor/app.js') + '（' + Math.round(js.length / 1024) + 'KB）')
}

/** 纯运行时内核资产整体写入 workbench。
 *  requiredMarkers：资产必须包含的 API 符号（防止选错/过期内核被静默打进产物——
 *  2026-11-07 就出现过「drop 里的内核资产不匹配」的问题）。 */
export function writeRuntimeAsset({ asset, dest, ctx, missingLabel, writeLabel, requiredMarkers }) {
  if (!existsSync(asset)) ctx.fail(missingLabel + ': ' + asset)
  const src = readFileSync(asset, 'utf8')
  try {
    assertContains(src, requiredMarkers || [], '内核资产')
  } catch (error) {
    ctx.fail(`${error.message}（资产可能选错或过期）—— ${asset}`)
  }
  ctx.writeChecked(dest, src, writeLabel + '（' + Math.round(src.length / 1024) + 'KB）')
}

// ---------------------------------------------------------------------------
// 组合锁与 suite patch
// ---------------------------------------------------------------------------

/** CRLF/LF 归一：lock 哈希必须与 worktree 行尾状态无关（Windows autocrlf 检出、
 *  编辑器改行尾都不应制造假漂移），否则同一内容跨机器会算出不同 sha256。 */
const eolNormalized = (text) => text.replaceAll('\r\n', '\n')

/** 组合锁：记录 suite 实际解析到的包版本与关键 manifest hash。 */
export function writeCompositionLock({ suitePkg, ctx }) {
  const suiteManifest = loadSuiteManifest(suitePkg).manifest
  const packages = {}
  for (const [name, entry] of Object.entries(suiteManifest.packages || {})) {
    if (!entry.path) continue
    const dir = join(suitePkg, entry.path)
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    const suiteFile = join(dir, 'dsh-suite.json')
    const extra = existsSync(suiteFile) ? readFileSync(suiteFile, 'utf8') : ''
    packages[name] = {
      version: pkg.version,
      apiVersion: pkg.dsh?.apiVersion || null,
      path: entry.path,
      sha256: createHash('sha256').update(
        eolNormalized(readFileSync(join(dir, 'package.json'), 'utf8')) + eolNormalized(extra),
      ).digest('hex'),
    }
  }
  const lock = {
    suite: suiteManifest.name,
    suiteVersion: suiteManifest.version,
    packages: Object.fromEntries(Object.entries(packages).sort(([a], [b]) => a.localeCompare(b))),
  }
  ctx.writeChecked(join(suitePkg, 'composition.lock.json'), JSON.stringify(lock, null, 2) + '\n', `${suiteManifest.name}/composition.lock.json`)
}

/** 校验 dsh-suite.json 并生成 cordis.patch.yml（须先于 sanity：首跑时 patch 由这里产出）。 */
export async function generateSuitePatch({ suitePkg, ctx, suiteKit }) {
  const kit = suiteKit || await import('@capyclaw/suite-kit')
  const loadedSuite = kit.loadSuiteManifest(suitePkg)
  const suiteValidation = kit.validateSuiteManifest(loadedSuite.manifest)
  if (!suiteValidation.ok) ctx.fail('dsh-suite.json 校验失败:\n' + suiteValidation.errors.join('\n'))
  const composedSuite = kit.composeSuites([loadedSuite])
  if (!composedSuite.ok) ctx.fail('dsh-suite.json 组合失败:\n' + composedSuite.errors.join('\n'))
  /* 组合期必须带着 components 走（能力图要靠它们校验），但渲染进 patch 时剥掉
   * 公共基建行——那些行由 @capyclaw/core 唯一声明。详见 INFRA_ROW_IDS。 */
  const rows = composedSuite.rows.filter((row) => !INFRA_ROW_IDS.has(row.id))
  const expectedSuitePatch = kit.renderCordisPatch(rows)
  const suiteName = loadedSuite.manifest.name
  ctx.writeChecked(join(suitePkg, 'cordis.patch.yml'), expectedSuitePatch, `${suiteName}/cordis.patch.yml（由 manifest 生成）`)
  return loadedSuite.manifest
}

// ---------------------------------------------------------------------------
// 包完整性 sanity
// ---------------------------------------------------------------------------

/** required: [[dir, [files...]], ...]；逐包检查文件存在 + 补丁归属 + main 可达。
 *
 * 成员包（dsh.member: true，如 workbench）**必须没有** dsh.bundle.patch：它只随套件
 * 分发，声明的 MCP 行归套件，重复声明会让卸载守卫判定 bundle-in-use。 */
export function verifyRequiredFiles(required, { pluginRoot, ctx }) {
  for (const [dir, files] of required) {
    for (const file of files) {
      if (!existsSync(join(dir, file))) ctx.fail(`${relative(pluginRoot, dir)} 缺少文件: ${file}`)
    }
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (manifest.dsh?.member === true) {
      if (manifest.dsh?.bundle?.patch) ctx.fail(`${relative(pluginRoot, dir)} 是成员包，不应声明 dsh.bundle.patch`)
    } else if (!manifest.dsh?.bundle?.patch) {
      ctx.fail(`${relative(pluginRoot, dir)} 缺 dsh.bundle.patch`)
    }
    if (!existsSync(join(dir, manifest.main))) ctx.fail(`${relative(pluginRoot, dir)} 的 main 不存在: ${manifest.main}`)
  }
}

/** 逐 skill 包核对：必需文件、name/version 与 SKILL_PACKAGES 表一致、patch 与 main 可达。 */
export function verifySkillPackages(skillPackages, { pluginRoot, ctx, contractFile }) {
  for (const entry of skillPackages) {
    const dir = skillPkgDir(pluginRoot, entry)
    for (const file of ['package.json', 'cordis.patch.yml', 'plugin.mjs', `skills/${entry.skill}/SKILL.md`, `contract/${contractFile}`]) {
      if (!existsSync(join(dir, file))) ctx.fail(`${entry.dir} 缺少文件: ${file}`)
    }
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (manifest.name !== entry.name) ctx.fail(`${entry.dir} 的 package.json name=${manifest.name} 与预期 ${entry.name} 不一致`)
    if (manifest.version !== entry.version) ctx.fail(`${entry.dir} 的 package.json version=${manifest.version} 与预期 ${entry.version} 不一致`)
    if (!manifest.dsh?.bundle?.patch) ctx.fail(`${entry.dir} 缺 dsh.bundle.patch`)
    if (!existsSync(join(dir, manifest.main))) ctx.fail(`${entry.dir} 的 main 不存在: ${manifest.main}`)
  }
}

// ---------------------------------------------------------------------------
// workbench host.mjs 模板（两 bridge 唯一真源；政策口径统一）
// ---------------------------------------------------------------------------

/**
 * 生成 workbench 的 server/embedded-host.mjs（宿主插件入口）。
 *
 * 政策口径：承载形态由**宿主**决定 —— 有 ctx.webServer 就把编辑器/桥/健康挂到
 * 宿主路由前缀（`/capyclaw/<ns>`，无端口、无子进程）；没有宿主路由时（开发/测试）
 * 才退回落环端口，且端口写 0 交给操作系统分配。业务包不声明端口，也不拉 relay
 * 子进程（server/relay.mjs 仍是 standalone 调试入口，由脚本直接调用）。
 *
 * cfg:
 *   pkgName    '@capyclaw/ppt-workbench' | '@capyclaw/canvas-workbench'
 *   ns         'ppt' | 'canvas'（服务名/日志前缀 <ns>-workbench）
 *   journalFile 'ppt-journal.jsonl' | 'canvas-journal.jsonl'
 *   envHome     'PPT_BRIDGE_HOME' | 'CANVAS_BRIDGE_HOME'
 *   homeDefault '.dsh-ppt-bridge' | '.dsh-canvas-bridge'
 */
export function renderWorkbenchHost(cfg) {
  /* 配置缺字段会让模板插出 undefined-* 的非法代码，构建期先拦。 */
  assertFields(cfg, ['pkgName', 'ns', 'journalFile', 'envHome', 'homeDefault'], 'workbench host 配置')
  const tag = `[${cfg.ns}-workbench]`
  const mountDefault = `/capyclaw/${cfg.ns}`
  /* 拆包工作台的 headless 分支（editor 在可选成员包里）只在 cfg.editorPackage
   * 声明时织入模板；canvas/browser 不声明 → 生成的宿主与拆包前逐字节一致。 */
  const headless = !!cfg.editorPackage
  const hostEditorUrl = headless ? "relay.editorAvailable === false ? '' : relay.editorUrl" : 'relay.editorUrl'
  const hostEditorAvailableLine = headless ? '\n          editorAvailable: relay.editorAvailable !== false,' : ''
  const portalExpr = headless ? 'relay.editorAvailable === false ? null : await loadPortal()' : 'await loadPortal()'
  const portalCommentExtra = headless
    ? '\n   * editorAvailable === false 是拆包工作台的 headless 形态（编辑器在可选成员包里，\n   * 没装）：没有可开的界面，不记账。'
    : ''
  const editorLogExpr = headless
    ? "relay.editorAvailable === false ? '未安装编辑器成员包（headless）' : relay.editorUrl + '（' + (relay.mode === 'embedded' ? '挂在宿主路由，无端口' : '独立端口') + '）'"
    : "relay.editorUrl}（${relay.mode === 'embedded' ? '挂在宿主路由，无端口' : '独立端口'"
  /* 非 headless 形态保留原模板的插值结构：${url}（${mode}）——右括号在插值外。 */
  const editorLogSuffix = headless ? '' : '）'
  return `/**
 * ${cfg.pkgName} 宿主插件（cordis 入口，loader 经包名加载本模块）。
 *
 * 承载形态由**基建**决定，业务插件不选端口：
 *   - 有 ctx.webServer（生产）：应用挂到宿主 HTTP 路由前缀下，不监听任何端口，
 *     生命周期随 DSH 启停；前缀由基建给（默认 ${mountDefault}）。
 *   - 没有 webServer（开发/测试）：才退回独立 loopback 端口。
 * 工具面也在这里注册：relay 的工具注册表直接进 ctx.tools，不再经过 MCP 桥。
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runtimeContextFromConfig, createRuntimeStoreClient } from './infra/runtime/context.mjs'
import { WorkspaceBackend } from './infra/workspace/manager.mjs'
import { createWorkspaceAssetStore } from './shared/asset-service.mjs'
import { assertServiceApi } from './shared/kit/service/api.mjs'

export const name = '${cfg.ns}-workbench-host'
/* 依赖倒置：业务等的是「宿主给的 HTTP 路由」，不是端口。宿主没有 webServer
 * 时不加载本插件（standalone 只在脚本里直接调 relay，不经过 cordis）。 */
export const inject = ['webServer']

/* P1-8 描述符语义（互联标准 §B.6 词表，校验器 @capyclaw/suite-kit/capability）：
 * 每个工具的真实 produces/consumes。未列出的工具用领域默认（操作本套件作品、返回
 * 状态回执）。envelope 标记导出/截图类工具，P1-6 宿主边界据此把产物登记进信封。
 * 只用词表合法类型（artifact:file/*、artifact:image/*、artifact:deck/canvas、
 * result:status/url、meta:capabilities 等），通配仅结尾 /*。 */
const DOMAIN_ARTIFACT = '${cfg.ns === 'ppt' ? 'artifact:deck' : 'artifact:canvas'}'
const TOOL_SEMANTICS = {
  /* 产物导出 / 截图（带信封标记） */
  ppt_export_pptx: { produces: ['artifact:file/pptx'], consumes: ['artifact:deck'], envelope: 'pptx-path' },
  canvas_export: { produces: ['artifact:file/html'], consumes: ['artifact:canvas'], envelope: 'html-path' },
  ppt_screenshot: { produces: ['artifact:image/png', 'artifact:image/jpeg'], consumes: ['artifact:deck'], envelope: 'image' },
  canvas_screenshot: { produces: ['artifact:image/png'], consumes: ['artifact:canvas'], envelope: 'image' },
  /* 素材输入 / 文件导入 / 素材搜索 */
  ppt_image: { produces: ['result:status'], consumes: ['artifact:image/*'] },
  canvas_insert_image: { produces: ['result:status'], consumes: ['artifact:image/*'] },
  ppt_import_pptx: { produces: ['artifact:deck'], consumes: ['artifact:file/pptx'] },
  ppt_images: { produces: ['result:url'], consumes: [] },
  /* 读取 / 检查 / 元信息 */
  ppt_capabilities: { produces: ['meta:capabilities'], consumes: [] },
  canvas_capabilities: { produces: ['meta:capabilities'], consumes: [] },
  ppt_get_deck: { produces: ['artifact:deck'], consumes: ['artifact:deck'] },
  ppt_outline: { produces: ['artifact:deck'], consumes: ['artifact:deck'] },
  canvas_read: { produces: ['artifact:canvas'], consumes: ['artifact:canvas'] },
  ppt_check: { produces: ['result:status'], consumes: ['artifact:deck'] },
  ppt_audit: { produces: ['result:status'], consumes: ['artifact:deck'] },
  ppt_inspect: { produces: ['result:status'], consumes: ['artifact:deck'] },
  canvas_audit: { produces: ['result:status'], consumes: ['artifact:canvas'] },
  canvas_search: { produces: ['result:status'], consumes: ['artifact:canvas'] },
  /* 成稿 / 写入（从文本源生成作品） */
  ppt_write: { produces: ['artifact:deck'], consumes: ['artifact:text/markdown'] },
  ppt_deck: { produces: ['artifact:deck'], consumes: ['artifact:text/markdown'] },
  canvas_write_document: { produces: ['artifact:canvas'], consumes: ['artifact:text/markdown'] },
  canvas_append_blocks: { produces: ['artifact:canvas'], consumes: ['artifact:canvas'] },
  /* 会话级工具（不消费作品） */
  ppt_task: { produces: ['result:status'], consumes: [] },
  canvas_task: { produces: ['result:status'], consumes: [] },
  canvas_checkpoint: { produces: ['result:status'], consumes: [] },
  canvas_commands: { produces: ['meta:capabilities'], consumes: [] },
  ppt_history: { produces: ['result:status'], consumes: ['artifact:deck'] },
  canvas_history: { produces: ['result:status'], consumes: ['artifact:canvas'] },
}
const DEFAULT_SEMANTICS = { produces: ['result:status'], consumes: [DOMAIN_ARTIFACT] }
function semanticsFor(name) { return TOOL_SEMANTICS[name] || DEFAULT_SEMANTICS }

/* P1-6 产物提取器：从工具原始返回里取出可登记进信封的产物（文件路径 / 图像字节）。
 * 只读结果、不改返回；登记失败不影响工具本身。type 用信封短词表（pptx/html/image）。 */
const ENVELOPE_EXTRACTORS = {
  'pptx-path': (result) => {
    try {
      const parsed = JSON.parse(result && typeof result.text === 'string' ? result.text : '')
      if (parsed && parsed.ok && parsed.path) return [{ filePath: parsed.path, type: 'pptx', title: parsed.title }]
    } catch { /* 非 JSON 返回不登记 */ }
    return []
  },
  'html-path': (result) => {
    const text = result && typeof result.text === 'string' ? result.text : ''
    const match = text.match(/已导出 HTML：(.+)/)
    return match && match[1] ? [{ filePath: match[1].trim(), type: 'html' }] : []
  },
  'image': (result) => {
    const items = []
    const content = result && Array.isArray(result.content) ? result.content : []
    for (const part of content) {
      if (part && part.type === 'image' && typeof part.data === 'string') {
        items.push({ bytes: Buffer.from(part.data, 'base64'), mime: part.mimeType || 'image/png', type: 'image' })
      }
    }
    return items
  },
}

function safeGet(ctx, serviceName) {
  // 原生插件里 ctx.get(name) 只对已 inject 的服务放行；可选依赖用 reflect.get
  // 才不会因为「没在 inject 列表里」被拒绝（core 也是这么取依赖的）。
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') return ctx.reflect.get(serviceName)
    return ctx?.get ? ctx.get(serviceName) : null
  } catch { return null }
}

function requireApi(service, name) {
  if (service) assertServiceApi(service, { name, major: 1 })
  return service
}

/** 基建依赖（@capyclaw/portal）不保证在工作台包的依赖树里，按约定位置兜底解析。 */
async function loadPortal() {
  try {
    return await import('@capyclaw/portal')
  } catch { /* 落到 profile 扫描 */ }
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const roots = []
  try {
    for (const name of fs.readdirSync(path.join(home, 'profiles'))) roots.push(path.join(home, 'profiles', name, 'node_modules'))
  } catch { /* 没有 profiles 目录 */ }
  for (const root of roots) {
    for (const scope of ['core', 'ppt-suite', 'canvas-suite', 'browser-suite']) {
      const file = path.join(root, '@capyclaw', scope, 'node_modules', '@capyclaw', 'portal', 'lib', 'index.mjs')
      if (!fs.existsSync(file)) continue
      try {
        return await import(pathToFileURL(file).href)
      } catch { /* 试下一个 */ }
    }
  }
  return null
}

export async function apply(ctx, config) {
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { startRelay } = await import('./relay.mjs')
  const runtime = runtimeContextFromConfig(config || {})
  const workId = (config && config.workId) || runtime?.workId || 'main'
  /* 进程内若提供 workspace 服务，优先使用它的 scoped client；
   * 没有时保留 runtime context fallback，保证独立运行。 */
  const workspaceService = safeGet(ctx, 'workspace')
  const storeClient = workspaceService?.getWork
    ? workspaceService.getWork(workId)
    : (runtime ? createRuntimeStoreClient(runtime, { workId }) : null)
  const journalPath = runtime ? path.join(runtime.paths.logs, '${cfg.journalFile}') : null
  /* M5 checkpoint 列表投影（形状声明）：内核 WorkspaceBackend 只产出通用信封
   * （name/seq/appliedSeq/pending/title/createdAt/meta），业务字段（PPT 的 slides、
   * canvas 的页数）由套件适配层的 project(payload, base) 叠加。形状模块在 server/store/
   * （src/server/store/ 逐字拷入），命名导出经 cfg.checkpointProject 注入；dw session
   * 无参调 backend.listCheckpoints()，投影必须来自构造期 project。通用桥（browser/wall）
   * 不声明 → project=null 纯信封，不含任何业务名词。 */
  const checkpointProject = ${cfg.checkpointProject ? `(await import('${cfg.checkpointProject.from}')).${cfg.checkpointProject.name}` : 'null'}
  /* 投影适配（宿主边界）：套件 projector（store/shape.mjs）按 document-workbench
   * projectCheckpoint 约定只返回「扩展字段」（sessionCheckpointFields + 业务字段 slides），
   * 不含 name/createdAt/meta；而 plugin-kit WorkspaceBackend.listCheckpoints 直接采用
   * project(payload, base) 的返回值（不像 FileStateBackend 那样 {...base, ...extra} 合并）。
   * 这里把通用信封 base 与扩展字段合并后再交给 backend，保证 name/createdAt/meta 不丢、
   * 业务字段叠加；若内核日后改为合并语义，此适配幂等兼容。通用桥无 projector → null 纯信封。 */
  const backend = storeClient ? new WorkspaceBackend({
    client: storeClient, workId, journalPath,
    project: checkpointProject ? (payload, base) => ({ ...base, ...checkpointProject(payload, base) }) : null,
  }) : null
  const hostDir = (config && config.hostDir)
    || runtime?.paths?.contentState
    || process.env.${cfg.envHome}
    || path.join(os.homedir(), '${cfg.homeDefault}')
  /* 公共插件 API 契约：存在则校验 major，避免静默不兼容。 */
  const serviceHost = requireApi(safeGet(ctx, 'serviceHost'), 'serviceHost')
  const toolHost = requireApi(safeGet(ctx, 'toolHost'), 'toolHost')
  const editorHost = requireApi(safeGet(ctx, 'editorHost'), 'editorHost')
  /* 图片等二进制资源只进对象仓库；文档里只保存 /assets/<sha256> 引用。 */
  const assetService = requireApi(safeGet(ctx, 'assets'), 'assets')
  const assetStore = storeClient
    ? (assetService?.createStore
        ? assetService.createStore({ storeClient, workId })
        : createWorkspaceAssetStore({ storeClient, workId }))
    : (assetService?.createFileStore
        ? assetService.createFileStore({ dir: path.join(hostDir, 'assets') })
        : null)

  /* 承载形态：宿主给路由就挂路由（无端口），否则才退回独立端口。 */
  const webServer = safeGet(ctx, 'webServer')
  const mountPath = (config && config.mountPath) || '${mountDefault}'
  const relayOptions = {
    packageDir,
    hostDir,
    backend,
    assetStore,
    assetService,
    workId,
    capabilities: (config && config.capabilities) || null,
    serviceHost,
    toolHost,
    editorHost,
    /* 通用作品底座懒解析器：宿主 provide 了 ctx.workStore 时，业务侧（如 PPT 的
     * SessionStores）据此把文档落 SQLite 作品库；未提供则返回 null，业务降级文件后端。
     * 懒解析（而非 apply 期 eagerly 取）避开插件装载顺序问题——首个请求时底座必已就绪。 */
    getWorkStore: () => safeGet(ctx, 'workStore'),
    strictPort: config?.strictPort != null ? !!config.strictPort : !!runtime,
    allowReuse: config?.allowReuse != null ? !!config.allowReuse : !runtime,
    lockFile: (config && config.lockFile) || path.join(hostDir, '.relay-instance.lock'),
  }
  if (webServer) {
    relayOptions.webServer = webServer
    relayOptions.mountPrefix = mountPath
  } else {
    /* 仅开发/测试：没有宿主路由时才自己听一个 loopback 端口。
       端口写 0 = 交给操作系统分配；真实地址由 relay listen 之后给出。 */
    relayOptions.port = (config && Number(config.port)) || runtime?.ports?.content || 0
  }
  const relay = await startRelay(relayOptions)

  /* 工具面：注册进宿主原生工具注册表，名字保持 ${cfg.ns}_*（不再有 mcp__${cfg.ns}__ 前缀）。
     DSH 的 ToolDefinition 是 name / description / parameters(JSON Schema) /
     output { schema, render } / execute；缺 output 时 register 直接抛 TypeError
     （2026-11-09 实测：27 个工具全部没出现，就是这里抛的）。逐个 try 保证一个工具
     的 schema 不被支持时，其余工具照常注册。 */
  const disposers = []
  const registry = relay.tools
  const tools = safeGet(ctx, 'tools')
  const toolState = { registered: [], errors: [], hasTools: !!(tools && typeof tools.register === 'function') }
  /* P1-6 产物信封接入（互联标准 §B.4）：导出/截图类工具的产物在宿主边界登记进
   * work-store artifacts 信封（producer 记能力名）。ctx.workStore 可用且有 putAsset 时
   * 走 registerFileArtifact/registerBytesArtifact；缺席时优雅回落（工具原样返回、不登记）。
   * src 引擎/store 不改，只在宿主边界 wrap 工具实现——native 与 MCP 两面共享同一 TOOL_IMPL，
   * 故两条调用路径都会登记。登记失败只警告，绝不影响工具结果。 */
  const workStore = safeGet(ctx, 'workStore')
  const putAsset = (assetStore && typeof assetStore.put === 'function')
    ? (bytes, mime) => assetStore.put(bytes, mime)
    : (assetService && typeof assetService.put === 'function')
      ? (bytes, mime) => assetService.put(bytes, mime)
      : null
  if (registry && Array.isArray(registry.TOOLS) && registry.TOOL_IMPL && workStore && typeof workStore.registerArtifact === 'function' && putAsset) {
    const { registerFileArtifact, registerBytesArtifact } = await import('@capyclaw/work-store/interop')
    for (const tool of registry.TOOLS) {
      const sem = semanticsFor(tool.name)
      const extractor = sem.envelope ? ENVELOPE_EXTRACTORS[sem.envelope] : null
      const impl = registry.TOOL_IMPL[tool.name]
      if (!extractor || typeof impl !== 'function') continue
      registry.TOOL_IMPL[tool.name] = async (args, exec) => {
        const result = await impl(args, exec)
        try {
          const sessionId = exec && exec.agent && exec.agent.session ? exec.agent.session.id : null
          for (const item of extractor(result)) {
            const input = { type: item.type, producer: tool.name, producerSuite: '${cfg.ns}', workId }
            if (item.title) input.title = item.title
            if (sessionId) input.sessionId = sessionId
            if (item.filePath) await registerFileArtifact(workStore, putAsset, item.filePath, input)
            else if (item.bytes) await registerBytesArtifact(workStore, putAsset, item.bytes, { ...input, mime: item.mime })
          }
        } catch (error) {
          console.warn('${tag} 产物信封登记失败 ' + tool.name + ': ' + (error && error.message ? error.message : String(error)))
        }
        return result
      }
    }
  }
  const OUTPUT_SCHEMA = { type: 'object', additionalProperties: true }

  function toolText(value) {
    if (value == null) return 'ok'
    if (typeof value === 'string') return value
    if (Array.isArray(value && value.content)) {
      const parts = value.content
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
      if (parts.length) return parts.join('\\n')
    }
    if (value && typeof value.text === 'string') return value.text
    try { return JSON.stringify(value, null, 2) } catch { return String(value) }
  }

  if (registry && Array.isArray(registry.TOOLS) && toolState.hasTools) {
    if (toolHost && typeof toolHost.registerWithDsh === 'function') {
      /* P1-7 规范路径：经 tool-host 的 registerWithDsh 注册（服务级自动注入 modeGate，
       * 套件零接线）。它统一接线 caller-session ALS、图像准入（裸 base64 先持久化成
       * attachment ref）、isError 归一（失败 throw）、会话模式锁 when 可见性 + guard 硬拒
       * 与感知闸，并保留 execute(args,exec)/output{schema,render} 语义；全有或全无，
       * 任一工具失败逆序释放。传平对象 { tools, systemPrompt } 避免 cordis 未 inject
       * 禁访问 ctx.tools/systemPrompt。domain=cfg.ns 一处覆盖所有 bridge 套件。 */
      try {
        const systemPrompt = safeGet(ctx, 'systemPrompt')
        const dispose = toolHost.registerWithDsh({ tools, systemPrompt }, registry, { domain: '${cfg.ns}' })
        if (typeof dispose === 'function') disposers.push(dispose)
        toolState.registered = registry.TOOLS.map((t) => t.name)
      } catch (error) {
        toolState.errors.push(error && error.message ? error.message : String(error))
        console.warn('${tag} 工具注册失败（registerWithDsh 全有或全无）: ' + toolState.errors.join(' | '))
      }
    } else {
      /* 降级路径（老宿主无 registerWithDsh）：会话模式锁 + 逐个 tools.register。
       * DSH 的 ToolDefinition 是 name/description/parameters(JSON Schema)/output{schema,render}/
       * execute；缺 output 时 register 直接抛 TypeError。逐个 try 保证一个工具的 schema
       * 不被支持时，其余工具照常注册。modeGate 缺席（老宿主）时优雅降级为不屏蔽。 */
      const modeGate = toolHost && toolHost.modeGate
      if (modeGate) {
        modeGate.declareTools('${cfg.ns}', registry.TOOLS.map((t) => t.name), '${cfg.ns}')
        modeGate.install(tools)
        if (typeof modeGate.installPrompt === 'function') {
          const systemPrompt = safeGet(ctx, 'systemPrompt')
          if (systemPrompt && typeof systemPrompt.section === 'function') {
            const promptDispose = modeGate.installPrompt(systemPrompt)
            if (typeof promptDispose === 'function') disposers.push(promptDispose)
          }
        }
      }
      for (const tool of registry.TOOLS) {
        try {
          const when = modeGate && modeGate.whenFor(tool.name)
          const dispose = tools.register({
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
            output: {
              schema: OUTPUT_SCHEMA,
              render: (_args, value) => [{ type: 'text', text: toolText(value) }],
            },
            /* 第二个参数是 DSH 的 exec（含 exec.agent.session.id）。工具实现靠它知道
             * 「是哪个会话在调用」，多会话工作台才能把读写落到调用者自己那份文档上。 */
            execute: async (args, exec) => registry.TOOL_IMPL[tool.name](args || {}, exec),
          }, when ? { when } : {})
          if (typeof dispose === 'function') disposers.push(dispose)
          toolState.registered.push(tool.name)
        } catch (error) {
          toolState.errors.push(tool.name + ': ' + (error && error.message ? error.message : String(error)))
        }
      }
      if (toolState.errors.length) console.warn('${tag} 工具注册失败 ' + toolState.errors.length + ' 个: ' + toolState.errors.join(' | '))
    }
  } else if (registry) {
    console.log('${tag} 提示：宿主没有 tools 服务，工具面未注册（只提供编辑器页面）')
  }

  /* 能力描述符注册（互联标准 v0.3 单一真源）：把工具面带 surface 注册进 tool-host
   * 描述符注册表——展示墙 / 编排器 / AI 读的是同一个注册表，注册了带 surface 的能力
   * 必然自动上墙，卸载即下墙。老宿主没有描述符面（registerCapabilityDescriptor 缺席）
   * 时优雅降级，不影响工具面与页面。 */
  const descriptorState = { registered: 0, available: !!(toolHost && typeof toolHost.registerCapabilityDescriptor === 'function') }
  if (registry && Array.isArray(registry.TOOLS) && descriptorState.available) {
    const surface = { standalone: true, embeddable: true, embedPath: mountPath, title: (config && config.title) || '${cfg.nsLabel || cfg.ns} 工作台' }
    for (const tool of registry.TOOLS) {
      try {
        toolHost.registerCapabilityDescriptor({
          name: tool.name,
          suite: '${cfg.ns}',
          capability: tool.name,
          tool: tool.name,
          controlMode: 'interface',
          kind: tool.kind || 'write',
          /* P1-8 描述符语义（互联标准 §B.6 词表）：按工具名取真实 produces/consumes
           * （TOOL_SEMANTICS，capability.mjs 校验合法），不再留空数组。 */
          produces: semanticsFor(tool.name).produces,
          consumes: semanticsFor(tool.name).consumes,
          surface,
        }, { baseUrl: relay.url })
        descriptorState.registered += 1
        disposers.push(() => { try { toolHost.unregisterCapabilityDescriptor(tool.name) } catch { /* 忽略 */ } })
      } catch (error) {
        console.warn('${tag} 描述符注册失败 ' + tool.name + ': ' + (error && error.message ? error.message : String(error)))
      }
    }
  }

  /* 自检端点：GET <前缀>/__host__ 直接看工具注册结果，不用翻宿主日志。 */
  if (webServer && typeof webServer.register === 'function') {
    const dispose = webServer.register({
      kind: 'exact',
      path: mountPath + '/__host__',
      handler: (req, res) => {
        const body = JSON.stringify({
          workbench: '${cfg.ns}',
          mode: relay.mode,
          url: relay.url,
          editorUrl: ${hostEditorUrl},${hostEditorAvailableLine}
          mountPath,
          tools: toolState,
          descriptors: descriptorState,
        }, null, 2)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(body)
      },
    })
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  /* P1-5 表面握手落地：描述符声明了 embeddable:true + embedPath，宿主就必须真实
   * 提供 GET <前缀>/embed.js（嵌入握手客户端）与 GET <前缀>/api/surface（呈现面自描述，
   * EMBED_PROTOCOL_VERSION=1）。复用 suite-kit attachSurface 单一真源，不复制握手代码。
   * 桥宿主不持有 relay 内部 app，用 webServer.register 造 .get shim 交给它——handler
   * 同为 (req,res) 直写响应，完全兼容；embed.js 客户端读 suite-kit 包内真源。
   * 仅 embedded 形态（有 webServer）可挂；standalone 的 app 由框架内部持有未暴露，
   * 宿主边界接不到（剩余项，见交付说明）。exact 子路径与 relay prefix 共存。 */
  if (webServer && typeof webServer.register === 'function') {
    try {
      const { attachSurface } = await import('@capyclaw/suite-kit/surface')
      const surfaceApp = {
        get: (routePath, handler) => {
          const dispose = webServer.register({ kind: 'exact', path: mountPath + routePath, handler })
          if (typeof dispose === 'function') disposers.push(dispose)
        },
      }
      attachSurface(surfaceApp, { suite: '${cfg.ns}', embedPath: mountPath })
    } catch (error) {
      console.warn('${tag} 表面握手挂载失败: ' + (error && error.message ? error.message : String(error)))
    }
  }

  /* 活动台账：embedded 形态没有端口，记 url 即可。台账只供主区舞台
   * （@capyclaw/portal-hud）补标题/最近使用时间，开不开窗由舞台的内容闸决定。${portalCommentExtra} */
  try {
    const portal = ${portalExpr}
    if (portal && typeof portal.recordActivity === 'function') {
      portal.recordActivity({
        id: '${cfg.ns}-workbench',
        url: relay.editorUrl,
        title: (config && config.title) || '${cfg.nsLabel || cfg.ns} 工作台',
        kind: 'service',
      })
    }
  } catch { /* 台账失败不影响服务 */ }

  console.log(\`${tag} \${relay.reused ? '复用已运行的桥' : '桥已就绪'}: \${relay.url}\`)
  console.log(\`${tag} 编辑器: \${${editorLogExpr}}${editorLogSuffix}\`)
  if (runtime) console.log(\`${tag} runtime=\${runtime.runtimeId} work=\${workId}\`)

  return async () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* 忽略 */ }
    }
    await relay.stop()
    console.log('${tag} 桥已停止')
  }
}
`
}

// ---------------------------------------------------------------------------
// 包外壳生成（B / C 段的一切由这里产出，项目侧只保留声明）
// ---------------------------------------------------------------------------

/** 工作区包目录：@capyclaw/x → packages/capyclaw-x；找不到时退到 extensions / node_modules。 */
export function workspacePackageDir(name) {
  const base = name.startsWith('@capyclaw/') ? 'capyclaw-' + name.slice('@capyclaw/'.length) : name
  const candidates = [
    join(REPO_ROOT, 'C/packages', base),
    join(REPO_ROOT, 'B', 'official', base),
    join(REPO_ROOT, 'node_modules', name),
  ]
  return candidates.find((dir) => existsSync(join(dir, 'package.json'))) || null
}

/** 工作区包当前版本（发布件引用一律 ^<本地版本>，避免手写 range 与实际产物脱钩）。 */
export function workspaceVersion(name) {
  const dir = workspacePackageDir(name)
  if (!dir) throw new Error(`找不到依赖包: ${name}`)
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version
}

/** 包自己的 dsh-suite.json 自条目（公共插件用它声明 role/provides，供 suite 派生）。 */
export function ownSuiteEntry(name) {
  const dir = workspacePackageDir(name)
  if (!dir) return null
  const file = join(dir, 'dsh-suite.json')
  if (!existsSync(file)) return null
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  return manifest.packages?.[name] || Object.values(manifest.packages || {})[0] || null
}

const jsonText = (value) => JSON.stringify(value, null, 2) + '\n'
const posix = (value) => value.split('\\').join('/')
const repoRelative = (abs) => posix(relative(REPO_ROOT, abs))
const sortedObject = (object) => Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)))

/** 仓库元数据（生成包的 repository/bugs/homepage 一律由此派生，杜绝目录/仓库地址腐烂）。 */
export const REPO_AUTHOR = { name: 'CapyClaw', url: 'https://github.com/capyclaw', email: 'support@capyclaw.dev' }

/**
 * workbench 包的 package.json（唯一实现；三 bridge 只提供差异声明）。
 *
 * cfg（config.workbench）：
 *   description / license / meta / files / category / platform
 *   dependencies       外部依赖（pptxgenjs、playwright…）；@capyclaw 的走 workspaceDeps
 *   workspaceDeps      要按本地版本自动写成 ^x.y.z 的工作区依赖
 *   requires           写入 dsh.requires（能力契约）
 *   enginesDsh         dsh 引擎范围，默认 ^0.2.0-rc.2
 */
export function renderWorkbenchPackage({ cfg, pkgDir, version }) {
  const dependencies = { ...(cfg.dependencies || {}) }
  for (const name of cfg.workspaceDeps || []) dependencies[name] = '^' + workspaceVersion(name)
  /* 入口 ABI wrapper 硬依赖 foundation（createPlugin/rawPlugin）：无论 cfg 是否声明，
   * 这里兜底确保它在 dependencies 里（workspaceVersion '^x.y.z' 风格，与其余 deps 一致）。 */
  if (!dependencies['@capyclaw/foundation']) dependencies['@capyclaw/foundation'] = '^' + workspaceVersion('@capyclaw/foundation')
  const dir = repoRelative(pkgDir)
  return jsonText({
    name: cfg.pkgName,
    version,
    description: cfg.description,
    type: 'module',
    main: './plugin.mjs',
    exports: { '.': './plugin.mjs', './package.json': './package.json' },
    engines: { node: '>=18', dsh: cfg.enginesDsh || '^0.2.0-rc.2' },
    publishConfig: { access: 'public' },
    dsh: {
      /* 只作为套件成员分发，不向 profile 插入任何行（见下方「workbench 不再生成
       * cordis.patch.yml」的说明）。member: true 让发布闸放行没有 bundle.patch 的成员包。 */
      member: true,
      category: cfg.category || 'service',
      platform: cfg.platform || 'both',
      capabilities: { source: 'server/tools/capabilities', manifest: 'capabilities.json' },
      ...(cfg.requires ? { requires: cfg.requires } : {}),
    },
    meta: cfg.meta,
    files: cfg.files,
    license: cfg.license,
    scripts: {},
    dependencies: sortedObject(dependencies),
    author: REPO_AUTHOR,
    repository: { type: 'git', url: REPO_META.git, directory: dir },
    bugs: { url: REPO_META.bugs },
    homepage: `${REPO_META.tree}/${dir}#readme`,
  })
}

/**
 * workbench 的 cordis 入口（package.json 的 main）——foundation ABI raw@1 wrapper。
 *
 * 准入闸扩面后宿主插件必须走 foundation ABI（@capyclaw/foundation/abi），不能再裸
 * 转出 embedded-host。raw@1 是 POLICY 认可的逃生舱（meta/foundation.allowlist.json
 * raw 段已登记本包）：单个 apply 同时装配 webServer 路由面 + toolHost 工具面 + 描述符/
 * 表面/portal，共享 workId/relay 状态——own-server/http-router 的单 mount 表达不了这种
 * 多面共生命周期。skill 包已硬依赖 os.skills，core 本就是套件运行时前提，故额外的
 * webServer inject 由 raw@1 承载（只有 raw@1 允许声明额外 inject）。
 *
 * 承载形态（挂宿主路由还是开独立端口）仍由**基建模板** renderWorkbenchHost 决定，
 * 本入口只做 ABI 包装，不碰端口/装配知识。embedded-host 的 name/inject/apply 导出
 * 保持不变（lib/host.mjs 的薄转发也照旧）。
 */
export function renderWorkbenchEntry() {
  return `/**
 * foundation ABI raw@1 wrapper：准入闸扩面后宿主必须走 ABI（见 bridge-build 注释）。
 * raw@1 逃生舱承载多面共生命周期（webServer 路由 + toolHost 工具 + 描述符/表面/portal，
 * 共享 workId/relay）；额外 inject 仅 raw@1 可声明。core/os.skills 是套件运行时前提。
 */
import { createPlugin, rawPlugin } from '@capyclaw/foundation/abi'
import { name as hostName, apply as applyHost } from './server/embedded-host.mjs'

export const { name, inject, apply } = createPlugin({
  name: hostName,
  inject: ['webServer'],
  implements: [rawPlugin(({ ctx, config }) => applyHost(ctx, config))],
}, import.meta.url)
`
}

/**
 * editor 成员包外壳（可选的浏览器界面包；声明 config.editorPackage 时生成）。
 *
 * 与 workbench 的分工：workbench 是 headless 运行时（relay + MCP 工具 + core），
 * editor 包只装静态资产（index.html / app.js / 内核 / heartbeat-worker）与一个
 * 定位模块。不占 cordis 行——server 侧解析到它就挂编辑器路由，解析不到就
 * headless（桥声明 editor:'optional'）。定位模块零 import；唯一依赖 plugin-kit
 * 是 heartbeat-worker 资产的真源（也是发布闸 PLUGIN_KIT_REQUIRED 的要求）。
 * UI 线独立 semver（config.editorPackage.version 是唯一版本源）：与 workbench
 * 的兼容判定只认契约 major，不认包版本相等——界面改版不拖着运行时发版。
 */
export function renderEditorPackage({ cfg, pkgDir, version }) {
  const dependencies = { ...(cfg.dependencies || {}) }
  for (const name of cfg.workspaceDeps || []) dependencies[name] = '^' + workspaceVersion(name)
  const dir = repoRelative(pkgDir)
  return jsonText({
    name: cfg.pkgName,
    version,
    description: cfg.description,
    type: 'module',
    main: './lib/index.mjs',
    exports: { '.': './lib/index.mjs', './package.json': './package.json' },
    engines: { node: '>=18', dsh: cfg.enginesDsh || '^0.2.0-rc.2' },
    publishConfig: { access: 'public' },
    dsh: { member: true, category: 'ui', platform: 'both' },
    meta: cfg.meta,
    files: cfg.files,
    license: cfg.license,
    scripts: {},
    dependencies: sortedObject(dependencies),
    author: REPO_AUTHOR,
    repository: { type: 'git', url: REPO_META.git, directory: dir },
    bugs: { url: REPO_META.bugs },
    homepage: `${REPO_META.tree}/${dir}#readme`,
  })
}

/** editor 包的定位模块（package.json 的 main）：资产在包根，server 按 editorDir 挂载。
 *  apply 是空操作：本包不占 cordis 行（无 bundle.patch），但发布闸 verify-standalone
 *  要求每个非 suite 包的 main 导出 name/apply——空 apply 满足插件形状且零副作用。 */
export function renderEditorEntry({ ns }) {
  return `/** ${ns} 编辑器静态资产包的定位模块（无 cordis 行；server 侧按 editorDir 挂载）。 */
import { fileURLToPath } from 'node:url'

export const name = '${ns}-editor'
export const editorDir = fileURLToPath(new URL('../', import.meta.url))

/** 空操作：仅为满足插件形状闸（name/apply），本包不占 cordis 行、无运行时逻辑。 */
export function apply() {}
`
}

/**
 * MCP 客户端的重连预算（套件级统一）。
 *
 * relay 由 broker **异步**拉起，客户端首连失败后按指数退避重试，默认策略是
 * 500ms 起、上限 30s、最多 10 次 —— 累计只有约 2.5 分钟（约 151 秒）。
 *
 * 2026-11-08 实测事故：本地 relay 在客户端放弃后 19 秒才就绪，工具就此永久消失，
 * 直到重启 Host。安装/升级/首次冷启动的窗口远大于 2.5 分钟，所以这里把预算
 * 拉到约 10 分钟：0.5/1/2/4s + 5s × 116 ≈ 587 秒。
 *
 * 预算耗尽后客户端会卸载工具并停止重连（DSH 的行为），因此这个数字必须
 * 覆盖"安装后 relay 首次就绪"的最坏时间，而不是理想时间。
 */
export const MCP_RECONNECT_POLICY = Object.freeze({
  initialDelayMs: 500,
  maxDelayMs: 5000,
  maxAttempts: 120,
})

/** 重连预算的最坏覆盖时长（毫秒），用于断言与文档。 */
export function mcpReconnectCoverageMs(policy = MCP_RECONNECT_POLICY) {
  let total = 0
  let delay = policy.initialDelayMs
  for (let i = 1; i <= policy.maxAttempts; i++) {
    total += Math.min(policy.maxDelayMs, delay)
    delay *= 2
  }
  return total
}

/* MCP stdio 代理已退场（2026-11-09）。
 *
 * 工作台现在是宿主进程内的插件：编辑器路由挂 `ctx.webServer` 的前缀，工具直接
 * `ctx.tools.register`。没有 sidecar 进程，就没有「端口被别人占用 / 重启换端口 /
 * 客户端还指着旧端口」这一整个问题域，也就不需要代理、引导和套件包里的 bridge/ 载荷。
 */

/* workbench 不再生成 cordis.patch.yml（2026-11-08）。
 *
 * 历史上 workbench 自己也声明了一条 `mcp-<ns>` 行，而套件同样声明了它。两行
 * id+name 相同，dsh 的卸载守卫（plugin-manager removeBundle → bundle-in-use）
 * 会认为"还有别的组合包在用这个组件"，于是套件与 workbench **谁也没法卸载**
 * ——这正是用户反复遇到的「卸载失败：其他配置仍在使用这个组合包的组件」。
 *
 * 归属只能有一个。套件的 zip 里本来就把 workbench 作为成员打进去，services.json
 * 也由套件声明 `${ns}-workbench` 服务，所以 MCP 接入行归**套件**；workbench 退回
 * 纯成员包（dsh.member: true），既不出补丁也不占行。
 */

/**
 * suite 的 dsh-suite.json。
 *
 * 全部字段派生自：项目声明（suite/workbench/skillPackages）+ 各成员包自己的 package.json
 * 与 dsh-suite.json 自条目 + 契约版本（CONTRACT_VERSION / PACKAGE_VERSION）。
 * 手写清单一旦存在就必然腐烂（ppt 的 ppt.runtime 停在 2.3.0 就是例子）。
 */
export function renderSuiteManifest({
  cfg, manifest, packageVersion, contractVersion, skillPackages, suitePkgDir,
}) {
  const ns = cfg.ns
  /* 表面可见性生命周期声明（标准 §6，阶段3）：cfg.surfaceLifecycle 驱动注册
   * <ns>.surfaceLifecycle 能力 + 清单 surfaceLifecycle 声明块。声明必须反映事实
   * （四个渲染面钩子 + 无头观察兜底），构建期即用 abi 校验，不齐直接抛。 */
  if (cfg.surfaceLifecycle) {
    const lifecycle = assertSurfaceLifecycle(cfg.surfaceLifecycle)
    if (!lifecycle.ok) {
      throw new Error(`${ns}: surfaceLifecycle 声明不合标准:\n- ${lifecycle.issues.join('\n- ')}`)
    }
  }
  const components = manifest.components.map((name) => posix(relative(suitePkgDir, workspacePackageDir(name))))

  const packages = {}
  for (const item of manifest.support) {
    const own = ownSuiteEntry(item.name)
    const dir = workspacePackageDir(item.name)
    if (!dir) throw new Error(`suite 引用的包不存在: ${item.name}`)
    packages[item.name] = {
      role: item.role || own?.role || 'support',
      version: '^' + workspaceVersion(item.name),
      path: posix(relative(suitePkgDir, dir)),
      ...(item.provides || own?.provides ? { provides: item.provides || own.provides } : {}),
    }
  }

  packages[manifest.workbench.pkgName] = {
    role: 'runtime',
    version: '^' + packageVersion,
    path: posix(relative(suitePkgDir, join(suitePkgDir, '..', cfg.workbenchDir))),
    requires: {
      capabilities: {
        'host.http': '^1.0.0',
        'tools.registry': '^1.0.0',
        'assets.store': '^1.0.0',
        ...(manifest.workbench.editorHost ? { 'editor.host': '^1.0.0' } : {}),
      },
    },
    provides: {
      tools: [`${ns}_*`],
      /* 没有 services / ports：工作台不再以独立端口进程存在，路由由宿主给。
       * 套件 rows 里它的那一行就是承载它的 cordis 行。 */
      capabilities: {
        /* 标准声明：桥协议 + 文档模型（来自 foundation/abi/bridge.mjs）。 */
        ...bridgeCapabilities(declareBridge({
          id: `${ns}-workbench`,
          protocol: cfg.bridge?.protocol,
          model: cfg.bridge?.model === undefined ? DOC_MODEL_VERSION : cfg.bridge.model,
          editor: cfg.bridge?.editor,
        })),
        [`${ns}.runtime`]: contractVersion,
        [`${ns}.tools`]: contractVersion,
        /* 表面可见性生命周期能力（真源 foundation/abi/visibility.mjs）：声明了
         * cfg.surfaceLifecycle 的工作台统一注册 <ns>.surfaceLifecycle。 */
        ...(cfg.surfaceLifecycle ? surfaceLifecycleCapability(ns) : {}),
      },
    },
    /* surfaceLifecycle 声明块（供 check:visibility 闸读）：hooks + headlessObservation，
     * 与上面的能力声明同源；仅在 cfg.surfaceLifecycle 存在时写入。 */
    ...(cfg.surfaceLifecycle ? {
      surfaceLifecycle: {
        hooks: [...cfg.surfaceLifecycle.hooks],
        headlessObservation: cfg.surfaceLifecycle.headlessObservation,
      },
    } : {}),
  }

  /* editor 成员包（可选界面）：role ui、不占 cordis 行——它只是静态资产，
   * 由 workbench 在运行时解析并挂到同一前缀。UI 线独立 semver：兼容判定只认
   * capability 区间（${ns}.runtime 契约），不认包版本相等——改界面不用拖着
   * 运行时发版。未安装时 workbench 照常 headless 运行（桥声明 editor:'optional'）。 */
  if (cfg.editorPackage) {
    packages[cfg.editorPackage.pkgName] = {
      role: 'ui',
      version: '^' + cfg.editorPackage.version,
      path: posix(relative(suitePkgDir, join(suitePkgDir, '..', cfg.editorPackage.dir))),
      requires: { capabilities: { [`${ns}.runtime`]: '^' + contractVersion } },
      provides: { capabilities: { [`${ns}.editor`]: contractVersion } },
    }
  }

  for (const entry of skillPackages) {
    packages[entry.name] = {
      role: 'skills',
      version: '^' + entry.version,
      path: posix(relative(suitePkgDir, join(suitePkgDir, '..', entry.dir))),
      requires: {
        [manifest.workbench.pkgName]: '^' + packageVersion,
        capabilities: { [`${ns}.runtime`]: '^' + contractVersion },
      },
      provides: {
        skills: [entry.skill],
        capabilities: { [`${ns}.workflows`]: contractVersion },
      },
    }
  }

  /* 行 = 工作台宿主插件 + 各 skill 包。
   *
   * 工作台那一行不再挂在 @deepseek-ai/dsh-mcp-client 上：工具由宿主插件在进程内
   * `ctx.tools.register` 注册，编辑器挂 `ctx.webServer` 前缀，两边都不需要端口，
   * 也就不需要 stdio 桥把「独立端口进程」接回来了。挂载前缀是基建的决定
   * （config.mountPath 可覆盖），业务包含零行相关代码。 */
  const rows = [
    {
      id: `${ns}-workbench`,
      name: manifest.workbench.pkgName,
      /* idleDefault：空态兜底标记（展示墙）。会话没绑定模式时主区舞台摆这扇选择器，
       * 真实模式一旦认领就让位。类型无关，只认标记；普通工作台不带（缺省 false）。 */
      config: { mountPath: cfg.mountPath || `/capyclaw/${ns}`, ...(cfg.idleDefault ? { idleDefault: true } : {}) },
    },
    ...skillPackages.map((entry) => ({ id: entry.dir.replace(/^capyclaw-/, ''), name: entry.name })),
  ]

  return {
    $schema: posix(relative(suitePkgDir, join(REPO_ROOT, 'C/packages', 'capyclaw-suite-kit', 'suite.schema.json'))),
    name: manifest.name,
    version: manifest.version,
    title: manifest.title,
    description: manifest.description,
    components,
    packages: sortedObject(packages),
    rows,
    /* checks 只留不需要端口的：工作台是宿主进程内的路由，健康与契约由
     * `npm run test:all` / l3 e2e 覆盖；套件检查表里写死端口就等于把
     * 「基建给的端点」又抄了一份，正是要消掉的那种重复。 */
    checks: [],
  }
}

/** suite 的 package.json：依赖与版本从实际成员派生，不再手抄 range。 */
export function renderSuitePackage({ manifest, cfg, suitePkgDir, dependencies }) {
  const dir = repoRelative(suitePkgDir)
  return jsonText({
    name: manifest.pkgName,
    version: manifest.version,
    description: manifest.description,
    type: 'module',
    main: './lib/index.mjs',
    exports: { '.': './lib/index.mjs', './package.json': './package.json' },
    engines: { node: '>=18', dsh: cfg.enginesDsh || '^0.2.0-rc.2' },
    publishConfig: { access: 'public' },
    dependencies: sortedObject(dependencies),
    dsh: {
      bundle: { patch: './cordis.patch.yml' },
      suite: './dsh-suite.json',
      category: 'service',
      platform: 'both',
    },
    meta: { title: manifest.title, description: manifest.description },
    files: ['lib/', 'contract/', 'dsh-suite.json', 'composition.lock.json', 'cordis.patch.yml', 'README.md', 'services.json'],
    license: manifest.license,
    scripts: {},
    author: REPO_AUTHOR,
    repository: { type: 'git', url: REPO_META.git, directory: dir },
    bugs: { url: REPO_META.bugs },
    homepage: `${REPO_META.tree}/${dir}#readme`,
  })
}

/**
 * suite 的 services.json（broker 侧的进程清单）。
 *
 * 工作台**不在**这里：它是宿主进程内的 cordis 行（挂 `ctx.webServer` 前缀 +
 * `ctx.tools.register`），没有端口、没有子进程，broker 不该再去拉起它。
 * 这里只留仍然真的是独立进程的东西（如 skills-service）。
 */
export function renderSuiteServices({ manifest }) {
  const services = []
  if (manifest.services.includes('skills')) {
    services.push({
      id: 'dsh-skills',
      cmd: ['node', '${PACKAGE_DIR}/node_modules/@capyclaw/skills-service/server.mjs', '--port', '${PORT}'],
      // 端口交给 broker 分配：写死数字会把业务/文档/用户绑在一个固定端口上，
      // 也让多套件/多实例无法共存。`'auto'` 是 broker spec 支持的取值。
      ports: { main: 'auto' },
      url: 'http://127.0.0.1:${PORT}',
      keepAlive: true,
      healthPath: '/healthz',
    })
  }
  return jsonText({ services })
}

/** suite 的 lib/index.mjs：组合包本体不注册服务，仅承载 cordis.patch.yml。 */
export function renderSuiteEntry({ manifest }) {
  const name = manifest.pkgName.replace(/^@[^/]+\//, '')
  return `/** ${manifest.pkgName} 是组合包：自身不注册服务，仅承载 cordis.patch.yml。 */
export const name = '${name}'

export function apply() {
  // 组合行由 cordis.patch.yml 插入；这里保持空实现，便于包结构校验与独立加载。
}
`
}

/** MIT 许可证正文（生成包的默认许可；非 MIT 的包在项目根放 LICENSE 源文件并登记 copy）。 */
export const MIT_LICENSE = `MIT License

Copyright (c) 2026 CapyClaw

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`

/**
 * 生成 suite 的四个外壳文件（dsh-suite.json / package.json / services.json / lib/index.mjs）。
 *
 * 所有版本、路径、capabilities、rows、checks 都从成员包与项目声明派生；
 * 项目侧只在 config.suite 里声明名字、标题、描述、包含哪些公共插件。
 */
export function renderSuiteShells({ ctx, cfg, suitePkg, skillPackages, packageVersion, contractVersion }) {
  const suite = cfg.suite
  if (!suite) throw new Error('config.suite 必填（suite 包外壳的唯一声明处）')
  if (!cfg.suiteVersion) throw new Error('config.suiteVersion 必填（suite 包与清单的版本源）')
  const pkgName = suite.pkgName || '@capyclaw/' + suite.name.replace(/^capyclaw-/, '')
  const manifest = {
    pkgName,
    name: suite.name,
    version: cfg.suiteVersion,
    title: suite.title,
    description: suite.description,
    license: suite.license || 'MIT',
    components: suite.components || [],
    support: suite.support || [],
    services: suite.services || ['workbench'],
    workbench: { pkgName: cfg.workbench.pkgName, editorHost: !!cfg.workbench.editorHost },
  }

  const suiteManifest = renderSuiteManifest({
    cfg, manifest, packageVersion, contractVersion, skillPackages, suitePkgDir: suitePkg,
  })
  ctx.writeChecked(join(suitePkg, 'dsh-suite.json'), jsonText(suiteManifest), `${suite.name}/dsh-suite.json`)

  /* suite 的 npm 依赖 = 清单里的全部成员（含 components 组合进来的公共插件），
   * 版本一律 ^<本地当前版本>，与 npm 发布名对齐。
   * 成员（workbench / skill）住在 artifacts/plugin 下，不是工作区包，版本从生成参数取。 */
  const memberVersions = new Map([
    [cfg.workbench.pkgName, packageVersion],
    ...(cfg.editorPackage ? [[cfg.editorPackage.pkgName, cfg.editorPackage.version]] : []),
    ...skillPackages.map((entry) => [entry.name, entry.version]),
  ])
  const dependencies = {}
  for (const name of Object.keys(suiteManifest.packages)) {
    dependencies[name] = '^' + (memberVersions.get(name) || workspaceVersion(name))
  }
  for (const name of manifest.components) {
    /* components 用的是目录名（capyclaw-asset-service）；npm 依赖要写包名（@capyclaw/asset-service）。 */
    const componentPkg = JSON.parse(readFileSync(join(workspacePackageDir(name), 'package.json'), 'utf8'))
    dependencies[componentPkg.name] = '^' + componentPkg.version
  }
  ctx.writeChecked(join(suitePkg, 'package.json'), renderSuitePackage({ manifest, cfg, suitePkgDir: suitePkg, dependencies }), `${suite.name}/package.json`)
  ctx.writeChecked(join(suitePkg, 'services.json'), renderSuiteServices({ cfg, manifest, packageVersion }), `${suite.name}/services.json`)
  ctx.writeChecked(join(suitePkg, 'lib', 'index.mjs'), renderSuiteEntry({ manifest }), `${suite.name}/lib/index.mjs`)
  if (manifest.license === 'MIT') {
    ctx.writeChecked(join(suitePkg, 'LICENSE'), MIT_LICENSE, `${suite.name}/LICENSE`)
  }
  return suiteManifest
}

// ---------------------------------------------------------------------------
// 基建供应表：构建期拼接进 workbench 的 plugin-kit 运行时文件（唯一登记处）
// ---------------------------------------------------------------------------

/**
 * plugin-kit 源 → workbench 目标。只登记「构建时拼接进产物」的运行时文件；
 * packages 级公共插件（service-host 等）走 server/shared 快照
 * （build/sync-shared.mjs 的 PUBLIC_SHARED），不在此表。
 *
 * flatten：拍平到目标目录后需改写 `'../tuning.mjs'` → `'./tuning.mjs'`
 * （否则会解析到 server/tuning.mjs，relay 调优键不同，造成静默错配）。
 *
 * 新增拼接文件：在 sources 里加一行，再在对应 bridge 的 kitInfra 里选键；
 * 不要在各 build-plugin.mjs 里直接写 copyChecked/copyFlattened 调用。
 */
export const INFRA_KIT_FILES = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'supply.manifest.json'), 'utf8'),
).infraKitFiles

// ---------------------------------------------------------------------------
// 构建驱动：一套流水线，各 bridge 只提供差异配置
// ---------------------------------------------------------------------------

/**
 * 跑完整插件构建（步骤 0~7，与历史三份 build-plugin.mjs 逐步对齐）。
 *
 * config（各 bridge 的差异声明）：
 *   ns / nsLabel / contractFile / contractTitle / contractCapabilitiesSource /
 *   providerPrefix / noteSkipExpr / noteExpr
 *                                  skill 包生成参数与契约形态（原 SKILL_CFG）
 *   workbenchDir / suiteDir        plugin/ 下的两个目录名
 *   host                           renderWorkbenchHost 参数；null = 手写 host.mjs
 *   packageReadme                  工作台包 README 的源文件（相对项目根）；
 *                                  默认 'README.package.md'，null = 不生成
 *   suiteReadme                    suite 包 README 的源文件（相对项目根）；
 *                                  默认 'README.suite.md'，null = 不生成
 *   skillPackages                  SKILL_PACKAGES 表（行格式被 scripts/release/bump.mjs 解析）
 *   copies                         [源, workbench 目标] 的 MCP 源拷贝表
 *   serverSource                   手写服务端源码目录（相对项目根）；默认 'src/server'，
 *                                  无服务端源码的项目显式传 null。逐文件拷进 workbench/server，
 *                                  产物目录只留生成物
 *   copyDirs                       [[src 相对路径, workbench 内目标], ...] 业务静态目录整目录同步
 *                                  （如 browser 的 ui/ 与 demo/），与 serverSource 同规则
 *   kitInfra                       INFRA_KIT_FILES 的键（拼接哪些基建文件）
 *   syncCoreDir                    bridge 有 src/core 镜像时 true
 *   legacyDirs                     需清理的废弃产物目录（--check 时报错）
 *   editor                         { assetEnv, assetPath, dest, missingLabel, writeLabel } | null
 *   toolContractSkills             生成 references/tool-contract.md 的 skill 名
 *   required                       [[dir, [files...]], ...] 包完整性清单
 *
 * checkOnly 默认取 `--check`（各项目的 build-plugin.mjs 不再各自解析 argv）。
 */
export async function runBridgeBuild({ root, config, checkOnly = process.argv.includes('--check') }) {
  const {
    workbenchDir, suiteDir, nsLabel, contractFile, providerPrefix,
    noteSkipExpr, noteExpr, host = null, packageReadme = 'README.package.md', suiteReadme = 'README.suite.md', skillPackages, copies = [],
    serverSource = 'src/server', copyDirs = [], kitInfra = [], syncCoreDir = false, legacyDirs = [], editor = null,
    editorPackage = null,
    toolContractSkills = [], required = [],
  } = config

  const PLUGIN_ROOT = join(root, 'artifacts', 'plugin')
  const KIT_ROOT = join(REPO_ROOT, 'C/packages', 'capyclaw-plugin-kit')
  const WORKBENCH = join(PLUGIN_ROOT, workbenchDir)
  const SUITE_PKG = join(PLUGIN_ROOT, suiteDir)
  /* editor 成员包目录（可选）：声明后编辑器静态资产全部落这里，workbench 不再带 editor/。 */
  const EDITOR_PKG = editorPackage ? join(PLUGIN_ROOT, editorPackage.dir) : null
  const ctx = createCheckedFs(checkOnly)
  const skillCfg = { ns: config.ns, nsLabel, contractFile, providerPrefix, noteSkipExpr, noteExpr }

  /* 0. 公共插件快照（必须在 import tools.mjs 之前生成）。
   *    suite 元数据对账放到生成之后（清单是产物，首跑时还不存在）。 */
  syncSharedDir(join(root, 'src', 'mcp', 'shared'), { force: !checkOnly, check: checkOnly })
  syncSharedDir(join(WORKBENCH, 'server', 'shared'), { force: !checkOnly, check: checkOnly })
  /* 快照由 syncSharedDir 自己落盘，白名单闸要认得它们。 */
  for (const dir of [join(root, 'src', 'mcp', 'shared'), join(WORKBENCH, 'server', 'shared')]) {
    if (!existsSync(dir)) continue
    for (const rel of walkFiles(dir)) ctx.markProduced(join(dir, rel))
  }

  /* 1. 生成工具契约快照（唯一真源：capabilities → registry → tools.mjs）。
   * ppt 侧历史上导出名为 CAPABILITY_LIST（同一数组的别名），统一取 CAPABILITIES。 */
  const toolModule = await import(pathToFileURL(join(root, 'src', 'mcp', 'tools.mjs')).href)
  const { TOOLS, TOOL_META, FEATURES } = toolModule
  const rawCapabilities = toolModule.CAPABILITIES
  const contractCapabilities = config.contractCapabilitiesSource === 'registry'
    ? toolModule.CAPABILITY_LIST
    : rawCapabilities
  if (!Array.isArray(rawCapabilities) || !Array.isArray(contractCapabilities)) {
    throw new Error('tools.mjs 未导出所需的能力清单')
  }
  const { CONTRACT_VERSION, PACKAGE_VERSION } = await import(pathToFileURL(join(root, 'src', 'mcp', 'contract.mjs')).href)

  const toolNames = TOOLS.map((tool) => tool.name).sort()
  const metaNames = Object.keys(TOOL_META).sort()
  if (toolNames.join('\n') !== metaNames.join('\n')) {
    throw new Error('registry 的 TOOL_META 与 TOOLS 不一致：\n' +
      `tools: ${toolNames.join(', ')}\nmeta:  ${metaNames.join(', ')}`)
  }
  const contract = {
    contractVersion: CONTRACT_VERSION,
    packageVersion: PACKAGE_VERSION,
    toolCount: TOOLS.length,
    tools: TOOLS.map((tool) => ({
      name: tool.name,
      kind: TOOL_META[tool.name].kind,
      since: TOOL_META[tool.name].since,
      capability: TOOL_META[tool.name].capability,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
    features: FEATURES,
    capabilities: contractCapabilities,
  }
  const contractJson = JSON.stringify(contract, null, 2) + '\n'
  const contractTargets = [
    [join(root, 'contract'), `contract/${contractFile}`],
    [join(WORKBENCH, 'contract'), `${workbenchDir}/contract/${contractFile}`],
    [join(SUITE_PKG, 'contract'), `${suiteDir}/contract/${contractFile}`],
  ]
  for (const entry of skillPackages) {
    contractTargets.push([join(skillPkgDir(PLUGIN_ROOT, entry), 'contract'), `${entry.dir}/contract/${contractFile}`])
  }
  /* editor 包也带一份契约快照：server 启动时按 major 锁步对账（装了就必须同 major）。 */
  if (EDITOR_PKG) {
    contractTargets.push([join(EDITOR_PKG, 'contract'), `${editorPackage.dir}/contract/${contractFile}`])
  }
  for (const [dir, label] of contractTargets) {
    ctx.writeChecked(join(dir, contractFile), contractJson, label)
  }

  /* 1.5 生成 capabilities.json 元数据（用于组件库） */
  {
    const capabilitiesMetadata = {
      version: 1,
      source: 'server/tools/capabilities',
      capabilities: rawCapabilities.map((cap) => ({
        id: cap.id,
        version: PACKAGE_VERSION,
        title: cap.title || cap.id,
        description: cap.description || '',
        tags: cap.tags || [],
        keywords: [],
        entry: {
          module: `./capabilities/${cap.id}.mjs`,
          export: `${cap.id}Capability`,
        },
        provides: {
          tools: cap.tools.map((t) => t.name),
          features: cap.features || [],
        },
        requires: cap.requires || [],
        dependsOn: cap.dependsOn || [],
      })),
    }
    ctx.writeChecked(join(WORKBENCH, 'capabilities.json'), JSON.stringify(capabilitiesMetadata, null, 2) + '\n', `${workbenchDir}/capabilities.json`)
  }

  /* 1.8 包外壳：workbench 的 package.json / plugin.mjs 由这里生成（不出 cordis.patch.yml）。
   *     历史上这三件是躺在产物目录里的手写文件，仓库地址与版本一路腐烂
   *     （repository.directory 仍指向已不存在的 extensions/bridges/…）。 */
  {
    const workbench = config.workbench
    if (!workbench) throw new Error('config.workbench 必填（workbench 包外壳的唯一声明处）')
    const shellCfg = {
      ...workbench,
      ns: config.ns,
      nsLabel,
      /* 端口不再进壳：工作台要么挂宿主路由（无端口），要么由基建/OS 分配。
       * 只在开发时允许显式传一个（写进日志用，不进产物）。 */
      ...(Number(config.port) > 0 ? { port: Number(config.port) } : {}),
      mcp: config.mcp || null,
    }
    ctx.writeChecked(join(WORKBENCH, 'package.json'), renderWorkbenchPackage({ cfg: shellCfg, pkgDir: WORKBENCH, version: PACKAGE_VERSION }), `${workbenchDir}/package.json`)
    ctx.writeChecked(join(WORKBENCH, 'plugin.mjs'), renderWorkbenchEntry({ cfg: shellCfg }), `${workbenchDir}/plugin.mjs`)
    /* 静态文件（LICENSE / 第三方声明）住在项目根，属 A 段手写资产，构建只做拷贝。 */
    for (const [src, dest] of Object.entries(workbench.copy || {})) {
      const from = join(root, src)
      if (!existsSync(from)) throw new Error(`缺少静态文件: ${from}（项目根下）`)
      ctx.writeChecked(join(WORKBENCH, dest), readFileSync(from, 'utf8'), `${workbenchDir}/${dest}`)
    }
  }

  /* 1.9 editor 成员包外壳（声明 editorPackage 时）：package.json / 定位模块 /
   *     许可与第三方声明 / README / 静态拷贝（index.html）。资产文件本体在步骤 3/4 落。 */
  if (EDITOR_PKG) {
    ctx.writeChecked(join(EDITOR_PKG, 'package.json'), renderEditorPackage({ cfg: editorPackage, pkgDir: EDITOR_PKG, version: editorPackage.version }), `${editorPackage.dir}/package.json`)
    ctx.writeChecked(join(EDITOR_PKG, 'lib', 'index.mjs'), renderEditorEntry({ ns: config.ns }), `${editorPackage.dir}/lib/index.mjs`)
    for (const [src, dest] of Object.entries(editorPackage.copy || {})) {
      const from = join(root, src)
      if (!existsSync(from)) throw new Error(`缺少静态文件: ${from}（项目根下）`)
      ctx.writeChecked(join(EDITOR_PKG, dest), readFileSync(from, 'utf8'), `${editorPackage.dir}/${dest}`)
    }
    if (editorPackage.readme) {
      const readmeSrc = join(root, editorPackage.readme)
      if (!existsSync(readmeSrc)) throw new Error(`缺少 editor README 源文件: ${readmeSrc}`)
      ctx.writeChecked(join(EDITOR_PKG, 'README.md'), readFileSync(readmeSrc, 'utf8'), `${editorPackage.dir}/README.md`)
    }
    copyMcpEntries(editorPackage.copies || [], { root, workbench: EDITOR_PKG, ctx })
  }

  /* 2. host.mjs：三 bridge 同形，固定为对 embedded-host.mjs 的转出入口，无条件生成。
   *    embedded-host.mjs 仅在有 host 模板配置时生成；browser 的为手写源码
   *    （projects/browser/src/server/embedded-host.mjs，经 serverSource 拷入）。 */
  ctx.writeChecked(join(WORKBENCH, 'lib', 'host.mjs'), `export { name, apply } from '../server/embedded-host.mjs'
`, `${workbenchDir}/lib/host.mjs`)
  /* 2.2 运行时框架：B 提供 relay 骨架（HTTP/MCP/锁/发现/独立入口），A 只写业务钩子。 */
  ctx.writeChecked(
    join(WORKBENCH, 'server', 'workbench-framework.mjs'),
    readFileSync(join(REPO_ROOT, 'A/build', 'framework', 'workbench-framework.mjs'), 'utf8'),
    `${workbenchDir}/server/workbench-framework.mjs`,
  )
  /* 2.3 桌面窗口不在产物里：它是基建能力（@capyclaw/portal-hud 主区舞台）。
   *     workbench 只提供页面，就绪时把编辑地址记进活动台账；开不开窗由舞台的
   *     内容闸与链接拦截决定，业务侧不声明窗口几何。 */
  if (host) {
    const hostSource = renderWorkbenchHost({ ...host, nsLabel, editorPackage })
    /* 产物自检：模板插值不能残留 undefined，且必须导出 name。 */
    assertRendered(hostSource, { required: ['export const name'], label: `${host.ns || 'workbench'} host.mjs` })
    ctx.writeChecked(join(WORKBENCH, 'server', 'embedded-host.mjs'), hostSource, `${workbenchDir}/server/embedded-host.mjs`)
  }

  /* 2.5 工作台包 README：手写源在项目根，不放在产物目录里（产物可整目录重建）。 */
  if (packageReadme) {
    const readmeSrc = join(root, packageReadme)
    if (!existsSync(readmeSrc)) {
      throw new Error(`缺少工作台 README 源文件: ${readmeSrc}（不需要时传 packageReadme: null）`)
    }
    ctx.writeChecked(join(WORKBENCH, 'README.md'), readFileSync(readmeSrc, 'utf8'), `${workbenchDir}/README.md`)
  }

  /* 3. MCP 拷贝 + 手写服务端源码 + core 镜像 + 基建拼接（INFRA_KIT_FILES） */
  copyMcpEntries(copies, { root, workbench: WORKBENCH, ctx })
  if (serverSource) ctx.copyTree(join(root, serverSource), join(WORKBENCH, 'server'), 'server')
  /* 业务静态目录（UI / demo 之类）：A 段源码在 src/ 下，B 段整目录同步进产物。 */
  for (const [srcRel, destRel] of copyDirs) {
    ctx.syncDir(join(root, srcRel), join(WORKBENCH, destRel), destRel)
  }
  ctx.syncDir(join(root, 'src', 'mcp', 'tools'), join(WORKBENCH, 'server', 'tools'), 'server/tools')
  if (syncCoreDir) ctx.syncDir(join(root, 'src', 'core'), join(WORKBENCH, 'core'), 'core')
  for (const dir of legacyDirs) {
    const target = join(WORKBENCH, dir)
    if (checkOnly) {
      if (existsSync(target)) throw new Error(`[check] ${dir} 已废弃，请运行 npm run build 清理`)
    } else {
      rmSync(target, { recursive: true, force: true })
    }
  }
  for (const key of kitInfra) {
    const entry = INFRA_KIT_FILES[key]
    if (!entry) throw new Error(`未知的基建拼接键: ${key}（见 INFRA_KIT_FILES）`)
    const from = join(KIT_ROOT, 'src', entry.src)
    /* editor 成员包的资产在包根：dst 以 editor/ 开头的基建件（heartbeat-worker）
     * 剥掉前缀落 EDITOR_PKG；未声明 editorPackage 的 bridge 行为不变。 */
    const to = EDITOR_PKG && entry.dst.startsWith('editor/')
      ? join(EDITOR_PKG, entry.dst.slice('editor/'.length))
      : join(WORKBENCH, entry.dst)
    /* 包依赖转发：实现只在 plugin-kit，工作台侧一行 export（零拷贝）。 */
    if (entry.shim) ctx.writeChecked(to, shimText(entry.shim), entry.dst)
    else if (entry.flatten) ctx.copyFlattened(from, to, entry.dst)
    else ctx.copyChecked(from, to, entry.dst)
  }

  /* 4. 编辑器打包 + 运行时资产（纯运行时；无编辑器的 bridge 跳过）。
   *    声明 editorPackage 时全部落 editor 成员包（包根），workbench 保持 headless。 */
  if (editor) {
    const require = createRequire(import.meta.url)
    await buildEditorApp({
      root, workbench: WORKBENCH, ctx, esbuild: require('esbuild'),
      destDir: EDITOR_PKG,
      label: EDITOR_PKG ? `${editorPackage.dir}/app.js` : null,
    })
    writeRuntimeAsset({
      asset: editor.assetPath,
      dest: EDITOR_PKG && editor.dest.startsWith('editor/')
        ? join(EDITOR_PKG, editor.dest.slice('editor/'.length))
        : join(WORKBENCH, editor.dest),
      ctx,
      missingLabel: editor.missingLabel,
      writeLabel: editor.dest,
      requiredMarkers: editor.requiredMarkers,
    })
  }

  /* 5. 技能源 → 单 skill 包 + 生成工具契约参考 */
  for (const entry of skillPackages) {
    syncSkillPackage(entry, { ctx, pluginRoot: PLUGIN_ROOT, kitRoot: KIT_ROOT, root, cfg: skillCfg })
    if (toolContractSkills.includes(entry.skill)) {
      ctx.writeChecked(
        join(skillPkgDir(PLUGIN_ROOT, entry), 'skills', entry.skill, 'references', 'tool-contract.md'),
        renderToolContractMarkdown(contract, config.contractTitle),
        `${entry.dir}/skills/${entry.skill}/references/tool-contract.md`,
      )
    }
  }
  {
    const { lintSkills } = await import(pathToFileURL(join(root, 'build', 'lint-skills.mjs')).href)
    const lint = lintSkills()
    if (!lint.ok) ctx.fail('skill lint 未通过:\n' + lint.errors.join('\n'))
    for (const warning of lint.warnings) console.log(`! ${warning}`)
  }

  /* 5.5 suite 外壳：dsh-suite.json / package.json / services.json / lib/index.mjs 全量生成。
   *     成员版本、capabilities、paths 一律从成员包与项目声明派生——手写清单必然腐烂。 */
  renderSuiteShells({
    ctx, cfg: config, suitePkg: SUITE_PKG, skillPackages, packageVersion: PACKAGE_VERSION, contractVersion: CONTRACT_VERSION,
  })

  /* 5.6 suite 元数据对账：清单已生成，此时才能和公共插件自条目比对。 */
  {
    const drift = checkSuiteDrift({ quiet: true })
    if (!drift.ok) ctx.fail('suite 元数据漂移:\n- ' + drift.issues.join('\n- '))
  }

  /* 6. 组合锁 + suite patch 生成（patch 须先于 sanity：首跑时由这里产出） */
  writeCompositionLock({ suitePkg: SUITE_PKG, ctx })
  await generateSuitePatch({ suitePkg: SUITE_PKG, ctx })

  /* 6.5 suite 包 README：手写源在项目根，不放在产物目录里（与工作台 README 同规则）。 */
  if (suiteReadme) {
    const readmeSrc = join(root, suiteReadme)
    if (!existsSync(readmeSrc)) {
      throw new Error(`缺少 suite README 源文件: ${readmeSrc}（不需要时传 suiteReadme: null）`)
    }
    ctx.writeChecked(join(SUITE_PKG, 'README.md'), readFileSync(readmeSrc, 'utf8'), `${suiteDir}/README.md`)
  }

  /* 7. 所有包的完整性 sanity */
  verifyRequiredFiles(required, { pluginRoot: PLUGIN_ROOT, ctx })
  verifySkillPackages(skillPackages, { pluginRoot: PLUGIN_ROOT, ctx, contractFile })
  const workbenchManifest = JSON.parse(readFileSync(join(WORKBENCH, 'package.json'), 'utf8'))
  if (workbenchManifest.version !== PACKAGE_VERSION) {
    ctx.fail(`contract.mjs 的 PACKAGE_VERSION=${PACKAGE_VERSION} 与 workbench package.json=${workbenchManifest.version} 不一致`)
  }
  if (EDITOR_PKG) {
    const editorManifest = JSON.parse(readFileSync(join(EDITOR_PKG, 'package.json'), 'utf8'))
    /* UI 线独立 semver：只要求与 config.editorPackage.version 声明一致，
     * 不要求等于 PACKAGE_VERSION（兼容判定走契约 major，见 editor-assets 解析器）。 */
    if (editorManifest.version !== editorPackage.version) {
      ctx.fail(`editor 包版本必须与 config.editorPackage.version=${editorPackage.version} 一致，实际 ${editorManifest.version}`)
    }
  }
  const suiteManifest = JSON.parse(readFileSync(join(SUITE_PKG, 'package.json'), 'utf8'))
  /* suite 不得再声明内核行：@capyclaw/core 是公共基建的唯一声明者。
   * 多发一份 foundation 行会让卸载守卫把两个 bundle 判成互相占用（bundle-in-use）。 */
  const suiteDefinition = JSON.parse(readFileSync(join(SUITE_PKG, 'dsh-suite.json'), 'utf8'))
  const duplicated = (suiteDefinition.rows || []).filter((row) => INFRA_ROW_IDS.has(row.id))
  if (duplicated.length > 0) {
    ctx.fail(`${suiteDefinition.name} 重复声明了公共基建行 ${duplicated.map((row) => row.id).join(', ')}：由 @capyclaw/core 统一声明`)
  }
  /* suite 的 dependencies 引用 npm 发布名（@capyclaw/*）；版本范围必须满足本地当前版本，
   * 否则发布出去的 suite 会装回旧插件（版本范围不匹配时 npm 直接失败或拉到旧版）。 */
  const memberLocalVersions = new Map([
    [workbenchManifest.name, workbenchManifest.version],
    ...(EDITOR_PKG ? [[editorPackage.pkgName, editorPackage.version]] : []),
    ...skillPackages.map((entry) => [entry.name, entry.version]),
  ])
  for (const [dep, localVersion] of memberLocalVersions) {
    const range = suiteManifest.dependencies?.[dep]
    if (!range) ctx.fail(`${suiteManifest.name} 缺少依赖: ${dep}`)
    if (!satisfies(localVersion, range)) {
      ctx.fail(`${suiteManifest.name} 依赖 ${dep}@${range}，但本地版本是 ${localVersion}——请 bump 依赖范围`)
    }
  }
  if (suiteManifest.dsh?.suite !== './dsh-suite.json') ctx.fail(`${suiteManifest.name} 未声明 dsh.suite`)
  loadSuiteManifest(SUITE_PKG) // 走一遍加载路径（校验/组合/渲染已在 generateSuitePatch 完成）

  /* 8. 产物白名单闸：B 段不允许出现「构建不产出」的文件。
   *    运行时状态目录（relay 的 hostDir、单实例锁）按相对路径忽略。 */
  const stray = findStrayFiles({
    pluginRoot: PLUGIN_ROOT,
    produced: ctx.produced,
    ignore: [/\/data\//, /\.relay-instance\.lock$/, /^\.host\//],
  })
  if (stray.length) {
    const hint = checkOnly
      ? '（构建不产出这些文件——删掉，或把它们变成 build 的生成物）'
      : '（已阻止构建；这些文件没有生成来源，B 段不允许手写）'
    ctx.fail(`产物目录里出现未登记文件 ${hint}:\n- ` + stray.join('\n- '))
  }

  console.log(checkOnly
    ? '✓ 所有包全部最新（check 通过，无未登记文件）'
    : `✓ 构建完成：${TOOLS.length} 个工具 / ${skillPackages.length + 2 + (editorPackage ? 1 : 0)} 个包 → ${PLUGIN_ROOT}`)
}
