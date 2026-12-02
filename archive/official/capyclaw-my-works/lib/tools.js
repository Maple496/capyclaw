// 我的作品 · 注册给模型的工具
//
// 三个工具都在 Host 进程里执行：作品库在家目录的 $DSH_HOME/my-works 下，
// 模型的 bash/pwsh 沙箱写不进去。工具注册在根上，所有智能体预设都能继承。
import { isAbsolute } from 'node:path'
import { addWork, listWorks, removeWork } from './library.js'
import { unpublish } from './gateway-bridge.js'

const str = (description, extra = {}) => ({ type: 'string', description, ...extra })
const text = (value) => [{ type: 'text', text: value }]

// 参数校验：注册的是原始 JSON Schema，没有 defineTool 帮忙挡，这里自己校验
function check(args, schema) {
  const errs = []
  for (const k of schema.required || []) if (args?.[k] === undefined || args[k] === '') errs.push(`缺少 ${k}`)
  for (const [k, v] of Object.entries(args || {})) {
    const p = schema.properties[k]
    if (!p) errs.push(`未知参数 ${k}`)
    else if (typeof v !== 'string') errs.push(`${k} 应该是字符串`)
  }
  if (errs.length) throw new Error(errs.join('；'))
}

function summary(w) {
  const bits = [w.kind, w.skill, w.column && `专栏：${w.column}`, w.theme].filter(Boolean)
  return `${w.title}（${w.id}${bits.length ? `，${bits.join(' / ')}` : ''}${w.missing ? '，文件已不在原位置' : ''}）`
}

const ADD_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['path', 'title'],
  properties: {
    path: str('交付物的绝对路径：网页 / PPT 给 HTML 文件，卡片给任务目录（收 output/ 里的图）'),
    title: str('作品标题，会显示在作品库卡片上'),
    skill: str('做这份作品用的 skill 名，例如 guizang-ppt-skill、guizang-social-card-skill、guizang-page-skill'),
    theme: str('主题 id，例如 ink-classic、ikb'),
    column: str('用户说这是某个连载 / 专栏的一期时填专栏名，作品库会把同一专栏的各期归在一起'),
    note: str('给以后「做同款」时看的一句备注（版式、语气、尺寸等）'),
  },
}

export const addTool = {
  name: 'my_works_add',
  description:
    '把一份做完的作品登记进侧栏「我的作品」。用户说「登记这个作品」「放进我的作品」「保存到作品库」时调用；登记后用户能在侧栏看到卡片、点开预览、一键做同款。同一个文件或目录重复登记只会更新，不会新增。',
  parameters: ADD_PARAMS,
  timeoutMs: 30_000,
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'title', 'files', 'kind'],
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        files: { type: 'integer' },
        kind: { type: 'string' },
      },
    },
    render: (_args, v) =>
      text(`已登记《${v.title}》（${v.id}，${v.files} 个文件）。用户可以在侧栏「我的作品」里看到它。`),
  },
  async execute(args) {
    check(args, ADD_PARAMS)
    if (!isAbsolute(args.path)) throw new Error('path 要用绝对路径')
    const w = addWork(args.path, {
      skill: args.skill,
      title: args.title,
      theme: args.theme,
      column: args.column,
      note: args.note,
    })
    return { id: w.id, title: w.title, files: w.files.length, kind: w.kind }
  },
}

const LIST_PARAMS = { type: 'object', additionalProperties: false, properties: {} }

export const listTool = {
  name: 'my_works_list',
  description: '列出侧栏「我的作品」里登记过的作品（标题、id、分类、是否还在原位置）。用户问「我做过哪些作品」时调用。',
  parameters: LIST_PARAMS,
  timeoutMs: 15_000,
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['total', 'works'],
      properties: {
        total: { type: 'integer' },
        works: { type: 'array', items: { type: 'string' } },
      },
    },
    render: (_args, v) => text(v.total ? `作品库里有 ${v.total} 份作品：\n- ${v.works.join('\n- ')}` : '作品库还是空的。'),
  },
  async execute() {
    const works = listWorks()
    return { total: works.length, works: works.map(summary) }
  },
}

const REMOVE_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: {
    id: str('要移出作品库的作品 id（my_works_list 里能看到）'),
  },
}

export const removeTool = {
  name: 'my_works_remove',
  description: '把一份作品从侧栏「我的作品」里移出（只删登记记录，不删磁盘上的文件）。',
  parameters: REMOVE_PARAMS,
  timeoutMs: 15_000,
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    },
    render: (_args, v) => text(v.ok ? '已从作品库移出（文件没有删）。' : '作品库里没有这个 id。'),
  },
  async execute(args) {
    check(args, REMOVE_PARAMS)
    const ok = removeWork(args.id)
    // 与 HTTP /api/remove 一致：删登记后也注销网关条目，否则 /s/my-works/f/<id>/
    // 仍可访问——删除不真删（网关条目泄漏）。
    if (ok) await unpublish(args.id)
    return { ok }
  },
}

export const TOOLS = [addTool, listTool, removeTool]
