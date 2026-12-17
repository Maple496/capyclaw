/**
 * 能力路由卡：未锁定会话的系统提示里渲染成「能力路由表」的一行。
 * 商店排在靠前位置：新任务先经它判断「要不要装一个新插件」，再进具体领域。
 */
export const ROUTING = {
  title: '应用商店',
  whenToUse: '应用商店负责社区 app-suite 的目录/简介/安装/卸载/展示管理。用户说「应用商店/装个插件/有没有能做X的插件/管理或卸载插件/拖动排序」时用它；任何新任务若当前已装领域都不覆盖，先 appstore_catalog 读简介判断能否靠安装新 app-suite 解决，再决定安装或说明不适用。',
  triggers: ['打开应用商店', '有没有能做这件事的插件', '装一个插件', '卸载某个插件', '插件排序'],
  entryTools: ['appstore_catalog', 'appstore_detail', 'appstore_install'],
  notFor: [
    '已安装 suite 的领域操作（做 PPT/写文档/开网页/看屏幕/收发邮件/跑沙箱）直接进对应领域，不要绕商店',
    '不是 DSH 核心插件管理（profile 级 enable/disable 核心插件归 plugin_manager）',
    '目录里没有匹配简介时直接说明不适用，不要硬装',
  ],
  skill: 'app-store-guide',
  order: 40,
}