/**
 * @capyclaw/skin-clean · 浏览器半
 *
 * 一张只做品牌替换的样式表 + 一次标题改写：不改配色、不动布局。
 *
 * 1. 侧边栏左上角：水豚 logo 占官方 brandMark 槽、品牌字标挂 brandName::after，
 *    官方鲸鱼与文字隐藏。logo 走真实槽位而非伪元素，caption-map 钉顶栏隐藏
 *    brandName 后只剩 logo，与鲸鱼位对齐；
 * 2. 新会话欢迎页：把鲸鱼图标换成同一枚 logo，隐藏「预览版」徽章，
 *    把「探索未至之境」换成品牌名；
 * 3. 窗口名：把 document.title 改成品牌名 —— 桌面端（Electron）的窗口标题就是
 *    document.title，任务栏与 Alt+Tab 显示的名字跟着变。
 *
 * 关于第 3 点：这是整套皮肤里唯一碰 DOM 的地方（写 document.title），因为标题
 * 没有对应的 CSS。写入只做一次、并用 MutationObserver 钉住（其它插件或路由若改
 * 回去会立刻改回来），卸载时还原成启用前的值。
 *
 * 装载协议与 DSH 其它客户端插件一致：window.__ModuleLoader__.load({ id, factory })。
 * 样式表在 apply 里插入、卸载时移除，禁用插件即恢复原样。
 *
 * 文案与图形来源三级：
 *   - 宿主 config 经 client-panel 注入的 globalThis.__DSH_SKIN_CLEAN__
 *     （见 index.js 的 bootGlobals，已做去引号/限长收敛）；
 *   - 注入缺失时退回构建期注入的 DEFAULTS；
 *   - logo 是 src/logo.svg 在构建期编码成的 data URI（不进运行时）。
 *
 * 本文件是构建产物：build/build.mjs 把下面三个占位符替换成 src/brand.mjs 与
 * src/logo.svg 的真值，保证字标、字体、logo 只有一份定义。改样式请改
 * src/client.template.js。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/skin-clean',
  factory: function () {
    var PACKAGE_ID = '@capyclaw/skin-clean'

    var DEFAULTS = __SKIN_DEFAULTS__
    var STYLE = __SKIN_STYLE__
    /** data:image/svg+xml 的整串，构建期由 src/logo.svg 编码而来。 */
    var LOGO = __SKIN_LOGO__

    /** 宿主开机注入的部署配置；没有注入时退回 DEFAULTS。 */
    var BOOT = (typeof globalThis !== 'undefined' && globalThis.__DSH_SKIN_CLEAN__) || {}

    var BRAND = typeof BOOT.brand === 'string' && BOOT.brand ? BOOT.brand : DEFAULTS.brand
    var HEADLINE = typeof BOOT.headline === 'string' && BOOT.headline ? BOOT.headline : DEFAULTS.headline

    var FONT = STYLE.font
    var LOGO_URL = 'url("' + LOGO + '")'
    /** 窗口名：Electron 的窗口标题跟随 document.title，桌面端就是任务栏上的名字。 */
    var WINDOW_TITLE = HEADLINE
    var FILL = 'background:linear-gradient(92deg,var(--dsw-alias-label-primary) 22%,var(--dsw-alias-brand-primary));' +
      '-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;'

    var CSS = [
      /* —— 侧边栏左上角品牌 —— */
      /* logo 占官方 brandMark 槽（藏鲸鱼子节点、换水豚底图）：caption-map 把品牌
         钉上顶栏并隐藏 brandName 时，剩下的天然就是这枚 logo，与鲸鱼位对齐。
         不用 ::before 画 logo——钉窄后它会和字标一起被裁切。 */
      '[class*="_brand"][class*="_wide"] [class*="_brandMark"]{',
      'flex:none;width:24px;height:24px;',
      'background:' + LOGO_URL + ' center/100% no-repeat;',
      '}',
      '[class*="_brand"][class*="_wide"] [class*="_brandMark"]>*{display:none!important}',
      /* 字标挂 brandName::after（官方文字与子节点收掉）：钉顶栏时 caption-map
         整块隐藏 brandName，字标随之消失，不会残留在 28px 盒里被裁成碎字 */
      '[class*="_brand"][class*="_wide"] [class*="_brandName"]{font-size:0!important;line-height:0!important}',
      '[class*="_brand"][class*="_wide"] [class*="_brandName"]>*{display:none!important}',
      '[class*="_brand"][class*="_wide"] [class*="_brandName"]::after{',
      'content:' + JSON.stringify(BRAND) + ';',
      'font-family:' + FONT + ';',
      'font-size:17px;font-weight:650;line-height:24px;letter-spacing:-.015em;',
      'white-space:nowrap;',
      FILL,
      '}',
      '[class*="_brand"][class*="_wide"] [class*="_brandIdentity"]{gap:8px!important}',
      /* 折叠态左侧栏里的小鲸鱼 */
      '[class*="_railMark"]{display:none!important}',

      /* —— 新会话欢迎页 Hero —— */
      /* 鲸鱼图标那一格（conversation.hero.brand.mark 槽位）整体换成 logo */
      '[class*="_stack"]>[class*="_headline"] [class*="_fishHitbox"]{',
      'flex:none;width:42px;height:42px;',
      'background:' + LOGO_URL + ' center/100% no-repeat;',
      '}',
      '[class*="_stack"]>[class*="_headline"] [class*="_fishHitbox"]>*{display:none!important}',
      '[class*="_stack"]>[class*="_headline"] [class*="_previewBadge"]{display:none!important}',
      '[class*="_stack"]>[class*="_headline"] [class*="_titleGroup"]>span:first-child{',
      'font-size:0!important;line-height:0!important;',
      '}',
      '[class*="_stack"]>[class*="_headline"] [class*="_titleGroup"]>span:first-child::after{',
      'content:' + JSON.stringify(HEADLINE) + ';',
      'font-family:' + FONT + ';',
      'font-size:30px;font-weight:600;line-height:40px;letter-spacing:-.02em;',
      FILL,
      '}',
    ].join('')

    /**
     * 把 document.title 钉成品牌名，并返回还原函数。
     *
     * 只写 document.title，不碰 <body>：桌面端窗口标题即页面标题，
     * 这样任务栏/Alt+Tab 显示的就是 CapyClaw。卸载时若启用前本来就有别的标题
     * （不是我们写的那个），还原回去。
     *
     * 重复挂载保护：多份 apply 共享同一个 observer 与「首挂载启用前的标题」。
     * 若每份各记各的 previous，后挂载者记到的已是品牌名（hadPrevious=false），
     * 先卸载者还原后会被幸存 observer 钉回、最后卸载者又不还原——全部卸载后
     * 标题永久残留品牌名。故只在首挂载捕获原标题/装 observer，最后一份卸载
     * 才 disconnect 并还原。
     */
    var titleMounts = 0
    var titleOriginal = null
    var titleObserver = null
    function pinWindowTitle() {
      var pin = function () {
        if (document.title !== WINDOW_TITLE) document.title = WINDOW_TITLE
      }
      if (titleMounts === 0) {
        titleOriginal = document.title
        pin()
        titleObserver = new MutationObserver(pin)
        titleObserver.observe(document.head, { childList: true, subtree: true, characterData: true })
      }
      titleMounts += 1
      var done = false
      return function () {
        if (done) return   // 幂等：同一份 cleanup 不重复计数
        done = true
        titleMounts -= 1
        if (titleMounts > 0) return   // 仍有挂载活跃：不还原、不断 observer
        titleMounts = 0
        if (titleObserver !== null) {
          titleObserver.disconnect()
          titleObserver = null
        }
        if (titleOriginal !== null && titleOriginal !== WINDOW_TITLE) document.title = titleOriginal
        titleOriginal = null
      }
    }

    return {
      name: 'skin-clean',
      apply: function (ctx) {
        ctx.effect(function () {
          var tag = document.createElement('style')
          tag.dataset.plugin = PACKAGE_ID
          tag.dataset.pluginCss = PACKAGE_ID + '/skin'
          tag.textContent = CSS
          document.head.appendChild(tag)
          return function () {
            tag.remove()
          }
        }, 'skin-clean: stylesheet')

        ctx.effect(pinWindowTitle, 'skin-clean: window title')
      },
    }
  },
})
