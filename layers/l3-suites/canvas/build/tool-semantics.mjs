/**
 * Canvas 工作台的工具语义表——产物 server/embedded-host.mjs 里 semanticsFor 的唯一真源。
 *
 * 语义表是套件自己的业务数据，所以放在套件的 build/ 下，由 build-plugin.mjs 经
 * host.toolSemantics 交给桥构建模板（tooling/build/bridge-build.mjs）渲染；模板不认识任何套件。
 * 条目顺序与分组注释就是生成源里的字面量顺序（build-plugin.mjs --check 逐字节对账，别随手重排）。
 *
 * 形状：{ domainArtifact, groups: [{ comment, tools: { <tool>: { produces, consumes } } }] }
 *   produces  这个工具产出什么（artifact:<mime> | result:<…> | meta:<…>）
 *   consumes  这个工具吃什么（域产物 artifact:canvas，或别的工具的产出）
 * 没登记的工具走宿主的 DEFAULT_SEMANTICS（产出 result:status，消费域产物）。
 */
export const TOOL_SEMANTICS = {
  domainArtifact: 'artifact:canvas',
  groups: [
    {
      comment: '产物导出 / 截图',
      tools: {
        canvas_export: { produces: ['artifact:file/html'], consumes: ['artifact:canvas'] },
        canvas_screenshot: { produces: ['artifact:image/png'], consumes: ['artifact:canvas'] },
      },
    },
    {
      comment: '素材输入 / 文件导入 / 素材搜索',
      tools: {
        canvas_insert_image: { produces: ['result:status'], consumes: ['artifact:image/*'] },
      },
    },
    {
      comment: '读取 / 检查 / 元信息',
      tools: {
        canvas_capabilities: { produces: ['meta:capabilities'], consumes: [] },
        canvas_read: { produces: ['artifact:canvas'], consumes: ['artifact:canvas'] },
        canvas_audit: { produces: ['result:status'], consumes: ['artifact:canvas'] },
        canvas_search: { produces: ['result:status'], consumes: ['artifact:canvas'] },
      },
    },
    {
      comment: '成稿 / 写入（从文本源生成作品）',
      tools: {
        canvas_write_document: { produces: ['artifact:canvas'], consumes: ['artifact:text/markdown'] },
        canvas_append_blocks: { produces: ['artifact:canvas'], consumes: ['artifact:canvas'] },
      },
    },
    {
      comment: '会话级工具（不消费作品）',
      tools: {
        canvas_task: { produces: ['result:status'], consumes: [] },
        canvas_checkpoint: { produces: ['result:status'], consumes: [] },
        canvas_commands: { produces: ['meta:capabilities'], consumes: [] },
        canvas_history: { produces: ['result:status'], consumes: ['artifact:canvas'] },
      },
    },
  ],
}
