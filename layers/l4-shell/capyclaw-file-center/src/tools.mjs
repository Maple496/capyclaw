/**
 * 工具面（file_*）。
 *
 * 为什么不并进各套件：文件是跨套件的东西。放进 browser 就变成 ppt 依赖 browser，
 * 放进每个套件就变成「各自为政」——正是要消掉的状态。这里 domain 留空，
 * 所以不受模式锁限制：任何会话、任何模式下都能用同一组工具搬文件。
 */
export function textResult(text) {
  const value = typeof text === 'string' ? text : JSON.stringify(text, null, 2)
  return { content: [{ type: 'text', text: value }] }
}

export function renderResult(_args, value) {
  if (value && Array.isArray(value.content)) return value.content
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

function ownerOf(args, exec) {
  return {
    workId: args?.workId || 'main',
    sessionId: args?.sessionId || exec?.agent?.session?.id || null,
  }
}

/**
 * @param {object} deps
 * @param {ReturnType<import('./store.mjs').createFileStore>} deps.store
 * @param {ReturnType<import('./ingest.mjs').createIngest>} deps.ingest
 */
export function createTools({ store, ingest }) {
  const output = {
    schema: { type: 'object', additionalProperties: true },
    render: renderResult,
  }

  return [
    {
      name: 'file_put',
      description: [
        '把文件收进文件中心，返回统一引用 @file/<id>。这是文件进入系统的唯一入口。',
        '来源五选一：path=本机绝对路径；url=远程地址（由中心下载，套件不自己抓）；attachment=聊天附件 id（只登记引用、不复制字节，字节仍留在 DSH 附件仓）；base64=内容（也接受 data URL）；ref=已在中心里的 @file/@asset。',
        '同一份字节 + 同一名字重复入库是幂等的（返回 deduped:true），不会产生重复条目。',
        '拿到 @file/<id> 之后：browser_upload 传 attachments/documents 或先用 file_path 换成本机路径；其它套件用 url 字段直接取。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '本机绝对路径' },
          url: { type: 'string', description: 'http(s) 地址，由中心下载后入库' },
          attachment: { type: 'string', description: '聊天附件 id（32~64 位 hex）' },
          base64: { type: 'string', description: 'base64 内容；data URL 亦可' },
          ref: { type: 'string', description: '已在中心的引用：@file/<id> / @asset/<sha256>' },
          name: { type: 'string', description: '文件名（含后缀）；缺省从来源推断' },
          mime: { type: 'string', description: 'MIME；缺省按后缀推断' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签，便于 list 过滤' },
          scope: { type: 'string', enum: ['work', 'session', 'global'], description: '可见范围，默认 work（同 work 内所有会话可见）' },
          workId: { type: 'string', description: '归属作品 id，默认 main' },
          sessionId: { type: 'string', description: '归属会话 id，默认当前会话' },
          producer: { type: 'string', description: '产生者标识（套件名/工具名），便于溯源' },
        },
      },
      output,
      async execute(args = {}, exec) {
        const owner = ownerOf(args, exec)
        const meta = {
          name: args.name,
          mime: args.mime,
          tags: args.tags,
          scope: args.scope,
          producer: args.producer,
          workId: owner.workId,
          sessionId: owner.sessionId,
        }
        let entry
        try {
          if (args.path) entry = await ingest.putPath(args.path, meta)
          else if (args.url) entry = await ingest.putUrl(args.url, meta)
          else if (args.attachment) entry = await ingest.putAttachment(args.attachment, meta)
          else if (args.base64) entry = await ingest.putBase64(args.base64, meta)
          else if (args.ref) entry = await ingest.putRef(args.ref, meta)
          else return textResult('需要 path / url / attachment / base64 / ref 之一。')
        } catch (error) {
          return textResult(`入库失败：${error?.message || error}${error?.code ? `（${error.code}）` : ''}`)
        }
        return textResult({ ok: true, ...entry })
      },
    },
    {
      name: 'file_list',
      description: [
        '列出文件中心里的条目（不含已删除）。默认按创建时间倒序。',
        'q 按名字模糊匹配；tag 精确命中标签；scope/workId/sessionId 过滤归属。',
        '跨会话共享：默认 scope=work 的条目同 work 内所有会话都能看到并取用。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          q: { type: 'string', description: '名字关键词' },
          tag: { type: 'string', description: '标签' },
          scope: { type: 'string', enum: ['work', 'session', 'global'] },
          workId: { type: 'string' },
          sessionId: { type: 'string' },
          limit: { type: 'number', description: '最多返回条数，默认 50，上限 500' },
        },
      },
      output,
      async execute(args = {}) {
        const entries = store.list(args)
        return textResult({ ok: true, count: entries.length, root: store.root, entries })
      },
    },
    {
      name: 'file_stat',
      description: '看一个文件的元数据（名字、大小、sha256、origin、归属、标签、下载地址）。不返回字节。origin=blob 表示字节在中心 blobs/；origin=attachment 表示只登记了引用、字节仍留在 DSH 附件仓。',
      parameters: {
        type: 'object',
        properties: { ref: { type: 'string', description: '@file/<id> 或 fileId' } },
        required: ['ref'],
      },
      output,
      async execute(args = {}) {
        const entry = store.get(args.ref)
        if (!entry) return textResult(`文件不存在：${args.ref}`)
        return textResult({ ok: true, ...entry })
      },
    },
    {
      name: 'file_path',
      description: [
        '把中心的文件物化成本机路径，给只认路径的消费者用（present 交付、发信附件、browser_upload 的 files、office/PPTist 导入、外部脚本）。',
        '物化副本按 TTL 由 file_gc 清理；从不修改字节。',
        '传 dir 可指定落到某个目录（例如交付物目录、某套件的 import 目录），缺省用中心的 tmp。',
        '命名约定：显式给 dir 时**沿用原始文件名**（交付物要拿这个路径去展示/发信，名字必须和入库名一致）；'
          + '缺省 tmp 是跨会话共享目录，会带 fileId 前缀保证唯一。'
          + '同名但内容不同的文件绝不覆盖，会退回带前缀的名字。',
        '要交付给用户（present）或当附件发时：传 dir 换成本机路径即可，**不要为了好看的文件名重新导出一份**。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: '@file/<id> 或 fileId' },
          dir: { type: 'string', description: '目标目录绝对路径；缺省 <root>/tmp（共享目录，名字带 fileId 前缀）' },
        },
        required: ['ref'],
      },
      output,
      async execute(args = {}) {
        try {
          const out = store.materialize(args.ref, { dir: args.dir })
          return textResult({ ok: true, path: out.path, reused: out.reused, ...out.entry })
        } catch (error) {
          return textResult(`物化失败：${error?.message || error}`)
        }
      },
    },
    {
      name: 'file_update',
      description: '改条目属性：改名、改标签、合并 meta、改可见范围。字节不变。',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: '@file/<id> 或 fileId' },
          name: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          meta: { type: 'object', additionalProperties: true },
          scope: { type: 'string', enum: ['work', 'session', 'global'] },
        },
        required: ['ref'],
      },
      output,
      async execute(args = {}) {
        try {
          const entry = store.update(args.ref, args)
          return textResult({ ok: true, ...entry })
        } catch (error) {
          return textResult(`更新失败：${error?.message || error}`)
        }
      },
    },
    {
      name: 'file_delete',
      description: '删除条目。默认软删（字节留到 gc 判定无引用后才回收）；purge=true 立即硬删。',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: '@file/<id> 或 fileId' },
          purge: { type: 'boolean', description: 'true=立即硬删不可恢复' },
        },
        required: ['ref'],
      },
      output,
      async execute(args = {}) {
        const removed = store.remove(args.ref, { purge: args.purge === true })
        return textResult({ ok: removed, removed, ref: args.ref, purge: args.purge === true })
      },
    },
    {
      name: 'file_gc',
      description: [
        '清理派生物与无引用字节：过期 tmp 物化副本、没有任何存活条目引用的 blob、超期软删条目、library 死链。',
        '只动可丢弃的副本和被删条目的字节，绝不会删掉仍被条目引用的文件。',
        '外部引用的字节（origin=attachment，来自 DSH 附件仓）不属于本中心，这里既不统计也不删除。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          tmpMaxAgeMs: { type: 'number', description: 'tmp 副本保留毫秒，默认 24 小时' },
          purgeMaxAgeMs: { type: 'number', description: '软删条目保留毫秒，默认 7 天' },
        },
      },
      output,
      async execute(args = {}) {
        return textResult({ ok: true, ...store.gc(args) })
      },
    },
  ]
}