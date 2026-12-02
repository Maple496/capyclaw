#!/usr/bin/env node
/**
 * DSH 插件独立打包 CLI（单插件 → 可分发的 zip）。
 *
 * 用法:
 *   node pack-plugin.mjs <插件目录> [--out <目录>]
 *
 * 输出:
 *   <out>/<A|B|C>/<name>-<version>.zip（默认 <out> = 仓根 dist/；类别由分发面决定，
 *   仓外插件按独立类 B 落盘）
 *
 * 这是 `dsh-release release <目录>` 的薄封装：打包实现只有一份
 * （@capyclaw/plugin-kit 的 packPlugin），闸门也只有一份（验证器 + 发布闸 +
 * vendor 依赖内置）。不再有绕过发布闸、把 zip 写到 dist/ 之外的第二条路径。
 */
import fs from 'node:fs'
import path from 'node:path'

import { buildIndex, DEFAULT_OUT, releasePlugin } from '../../capyclaw-plugin-release/lib/index.mjs'
import { distributionSurface } from '../../capyclaw-plugin-release/lib/surface.mjs'

function usage() {
  console.log(`
DSH 插件打包工具（与 dsh-release 同一实现）

用法:
  node pack-plugin.mjs <插件目录> [--out <源目录>]

说明:
  - 默认输出到仓根 dist/，产物落 dist/<A|B|C>/<name>-<version>.zip
  - 打包前过两道闸：插件规范验证（dsh-release 同款）+ 发布闸
  - 始终包含 package.json、README、LICENSE、THIRD_PARTY_NOTICES（存在时）
  - 按 package.json files 收集，支持目录、文件与 ! 排除项
  - 打包后重建 <out>/index.json，保证索引与 zip 同步
`)
}

function parseArgs(argv) {
  const options = { src: '', out: DEFAULT_OUT }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--out' || arg === '-o') options.out = argv[++i]
    else if (arg.startsWith('--out=')) options.out = arg.slice('--out='.length)
    else if (!options.src) options.src = arg
    else throw new Error(`未知参数: ${arg}`)
  }
  return options
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`✗ ${error.message}`)
    usage()
    process.exit(1)
  }
  if (options.help || !options.src) {
    usage()
    process.exit(options.help ? 0 : 1)
  }

  const srcDir = path.resolve(options.src)
  if (!fs.existsSync(path.join(srcDir, 'package.json'))) {
    console.error(`✗ 找不到插件 package.json: ${srcDir}`)
    process.exit(1)
  }

  try {
    const out = path.resolve(options.out)
    const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'))
    const entry = distributionSurface({ out }).plugins.find((item) => item.name === pkg.name)
    const result = await releasePlugin(srcDir, { out, className: entry?.cls })
    const index = buildIndex(out)
    console.log(`✓ 已打包: ${result.outFile}`)
    console.log(`  文件数: ${result.files.length}${result.vendored?.length ? `；内置依赖: ${result.vendored.join(', ')}` : ''}`)
    console.log(`  源索引: ${path.join(path.resolve(options.out), 'index.json')}（${index.plugins.length} 条）`)
    console.log('  安装:')
    console.log('    1) 解压到任意目录')
    if (result.pkg.dsh?.suite) {
      console.log('    2) node layers/l2-libraries/capyclaw-suite-kit/bin/dsh-suite.mjs install <解压后的目录> --profile web')
    } else {
      console.log('    2) dsh plugin --profile web add <解压后的目录>')
    }
  } catch (error) {
    console.error(`✗ ${error.message}`)
    process.exit(1)
  }
}

await main()
