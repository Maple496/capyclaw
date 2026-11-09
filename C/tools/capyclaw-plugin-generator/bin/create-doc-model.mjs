#!/usr/bin/env node
/**
 * 文档模型脚手架：从「一份领域文档的形态」直接生成可用的读/定位/改/校验四件套。
 *
 * 生成内容（不依赖具体宿主，可直接放进任意 workbench 的 server/ 下）：
 *   model/schema.mjs        唯一需要按领域改的文件（怎么分页、ID 在哪、文本在哪）
 *   model/tools.mjs         <ns>_read / <ns>_edit / <ns>_validate 三个工具工厂
 *   model/model.test.mjs    定位 → 打补丁 → 校验 的回归测试
 *   model/README.md         接入步骤
 *
 * 用法：
 *   node tools/capyclaw-plugin-generator/bin/create-doc-model.mjs \
 *     --ns sheet --title "表格工作台" --out ./my-plugins/sheet
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TEMPLATES = path.join(HERE, '..', 'templates', 'doc-model')

function printHelp() {
  console.log(`
文档模型脚手架

用法:
  node create-doc-model.mjs --ns sheet --title "表格工作台" --out ./out/sheet

参数:
  --ns <kebab>       命名空间/工具前缀（必填，如 sheet → sheet_read）
  --title <text>     显示标题（默认取 ns）
  --out <dir>        输出目录（必填）
  --force            覆盖已存在的文件
  --help, -h         显示帮助

生成:
  <out>/model/schema.mjs
  <out>/model/tools.mjs
  <out>/model/model.test.mjs
  <out>/model/README.md
`)
}

function parseArgs(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`参数缺少值: ${arg}`)
      return value
    }
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--force') options.force = true
    else if (arg === '--ns') options.ns = next()
    else if (arg.startsWith('--ns=')) options.ns = arg.slice(5)
    else if (arg === '--title') options.title = next()
    else if (arg.startsWith('--title=')) options.title = arg.slice(8)
    else if (arg === '--out') options.out = next()
    else if (arg.startsWith('--out=')) options.out = arg.slice(6)
    else throw new Error(`未知参数: ${arg}`)
  }
  return options
}

function slugOf(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
}

function render(templateRel, tokens) {
  const source = fs.readFileSync(path.join(TEMPLATES, templateRel), 'utf8')
  return source.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => (key in tokens ? tokens[key] : match))
}

function writeFile(file, content, force) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (fs.existsSync(file) && !force) throw new Error(`已存在，加 --force 覆盖: ${file}`)
  fs.writeFileSync(file, content, 'utf8')
  console.log('+ ' + path.relative(process.cwd(), file))
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`✗ ${error.message}`)
    process.exit(1)
  }
  if (options.help) return printHelp()

  const ns = slugOf(options.ns)
  if (!ns) {
    console.error('✗ 缺少 --ns（命名空间，如 sheet）')
    process.exit(1)
  }
  const out = options.out ? path.resolve(options.out) : null
  if (!out) {
    console.error('✗ 缺少 --out（输出目录）')
    process.exit(1)
  }
  const title = options.title || options.ns
  const tokens = {
    NS: ns,
    TITLE: title,
    NS_LABEL: title,
    CONST_PREFIX: ns.toUpperCase().replace(/-/g, '_'),
  }

  const files = [
    ['schema.mjs.tmpl', 'model/schema.mjs'],
    ['tools.mjs.tmpl', 'model/tools.mjs'],
    ['test.mjs.tmpl', 'model/model.test.mjs'],
    ['README.md.tmpl', 'model/README.md'],
  ]
  try {
    for (const [template, dest] of files) {
      writeFile(path.join(out, dest), render(template, tokens), options.force)
    }
  } catch (error) {
    console.error(`✗ ${error.message}`)
    process.exit(1)
  }
  console.log(`\n✓ 已生成 ${ns} 文档模型（4 个文件）`)
  console.log(`  下一步：改 model/schema.mjs 的适配函数 → node ${path.join(path.relative(process.cwd(), out), 'model', 'model.test.mjs')}`)
}

main()
