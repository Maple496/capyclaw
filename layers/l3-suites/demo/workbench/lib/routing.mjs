/**
 * 能力路由卡：未锁定会话的系统提示里渲染成「能力路由表」的一行，让模型知道
 * 「什么话该进这个领域」。规范见 docs/reference/capability-routing.md。
 * 卡随 registry.ROUTING 自动进路由表，domain 随之可被模式锁选中——不需要改底座。
 */
export const ROUTING = {
  title: '演示工作台',
  whenToUse: '演示工作台负责对数一段文字做纯本地统计（字符数、词段数、行数、非空行数），不上传、不联网；用户说「数数字数/行数」「统计一下这段文字」时用它。',
  triggers: ['统计一下这段文字有多少字', '数数这段话有多少词、多少行', '打开演示工作台'],
  entryTools: ['demo_text_stats', 'demo_ping'],
  notFor: [
    '不是文档编辑/排版/改写，那是 canvas 领域',
    '不是网页抓取或联网检索，那是 browser 领域',
    '超出字符/词段/行统计的请求（翻译、摘要、计算器）直接说明不适用，不要硬凑',
  ],
  skill: 'demo-guide',
  order: 500,
}