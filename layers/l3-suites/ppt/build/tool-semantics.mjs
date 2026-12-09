/**
 * PPT 工作台的工具语义表——产物 server/embedded-host.mjs 里 semanticsFor 的唯一真源。
 *
 * 语义表是套件自己的业务数据，所以放在套件的 build/ 下，由 build-plugin.mjs 经
 * host.toolSemantics 交给桥构建模板（tooling/build/bridge-build.mjs）渲染；模板不认识任何套件。
 * 条目顺序与分组注释就是生成源里的字面量顺序（build-plugin.mjs --check 逐字节对账，别随手重排）。
 *
 * 形状：{ domainArtifact, groups: [{ comment, tools: { <tool>: { produces, consumes } } }] }
 *   produces  这个工具产出什么（artifact:<mime> | result:<…> | meta:<…>）
 *   consumes  这个工具吃什么（域产物 artifact:deck，或别的工具的产出）
 * 没登记的工具走宿主的 DEFAULT_SEMANTICS（产出 result:status，消费域产物）。
 */
export const TOOL_SEMANTICS = {
  domainArtifact: 'artifact:deck',
  groups: [
    {
      comment: '产物导出 / 截图',
      tools: {
        ppt_export_pptx: { produces: ['artifact:file/pptx'], consumes: ['artifact:deck'] },
        ppt_screenshot: { produces: ['artifact:image/png', 'artifact:image/jpeg'], consumes: ['artifact:deck'] },
      },
    },
    {
      comment: '素材输入 / 文件导入 / 素材搜索',
      tools: {
        ppt_image: { produces: ['result:status'], consumes: ['artifact:image/*'] },
        ppt_import_pptx: { produces: ['artifact:deck'], consumes: ['artifact:file/pptx'] },
        ppt_images: { produces: ['result:url'], consumes: [] },
      },
    },
    {
      comment: '读取 / 检查 / 元信息',
      tools: {
        ppt_capabilities: { produces: ['meta:capabilities'], consumes: [] },
        ppt_get_deck: { produces: ['artifact:deck'], consumes: ['artifact:deck'] },
        ppt_outline: { produces: ['artifact:deck'], consumes: ['artifact:deck'] },
        ppt_check: { produces: ['result:status'], consumes: ['artifact:deck'] },
        ppt_audit: { produces: ['result:status'], consumes: ['artifact:deck'] },
        ppt_inspect: { produces: ['result:status'], consumes: ['artifact:deck'] },
      },
    },
    {
      comment: '成稿 / 写入（从文本源生成作品）',
      tools: {
        ppt_write: { produces: ['artifact:deck'], consumes: ['artifact:text/markdown'] },
        ppt_deck: { produces: ['artifact:deck'], consumes: ['artifact:text/markdown'] },
      },
    },
    {
      comment: '会话级工具（不消费作品）',
      tools: {
        ppt_task: { produces: ['result:status'], consumes: [] },
        ppt_history: { produces: ['result:status'], consumes: ['artifact:deck'] },
      },
    },
  ],
}
