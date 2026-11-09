/**
 * @capyclaw/skin-clean · 浏览器半
 *
 * 一张只做品牌替换的样式表 + 一次标题改写：不改配色、不动布局。
 *
 * 1. 侧边栏左上角：隐藏 deepseek HARNESS 标识与鲸鱼图标，换成水豚 logo + 品牌字标；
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
    var TILE = STYLE.logoTile
    var LOGO_URL = 'url("' + LOGO + '")'
    /** 窗口名：Electron 的窗口标题跟随 document.title，桌面端就是任务栏上的名字。 */
    var WINDOW_TITLE = HEADLINE
    var FILL = 'background:linear-gradient(92deg,var(--dsw-alias-label-primary) 22%,var(--dsw-alias-brand-primary));' +
      '-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;'

    var CSS = [
      /* —— 侧边栏左上角品牌 —— */
      /* 隐藏官方标识与文字，只留自绘的 logo + 品牌名 */
      '[class*="_brand"][class*="_wide"] [class*="_brandIdentity"]{display:none!important}',
      '[class*="_brand"][class*="_wide"]{gap:8px!important}',
      /* 前置的 logo：水豚抱橘子，垫一层米蓝圆角底板 */
      '[class*="_brand"][class*="_wide"]::before{',
      'content:"";flex:none;width:24px;height:24px;border-radius:8px;',
      'background:' + TILE + ' ' + LOGO_URL + ' center/86% no-repeat;',
      'box-shadow:inset 0 0 0 1px rgba(79,37,9,.12);',
      '}',
      /* 品牌字标 */
      '[class*="_brand"][class*="_wide"]::after{',
      'content:' + JSON.stringify(BRAND) + ';',
      'font-family:' + FONT + ';',
      'font-size:17px;font-weight:650;line-height:24px;letter-spacing:-.015em;',
      'white-space:nowrap;',
      FILL,
      '}',
      /* 折叠态左侧栏里的小鲸鱼 */
      '[class*="_railMark"]{display:none!important}',

      /* —— 新会话欢迎页 Hero —— */
      /* 鲸鱼图标那一格（conversation.hero.brand.mark 槽位）整体换成 logo */
      '[class*="_stack"]>[class*="_headline"] [class*="_fishHitbox"]{',
      'flex:none;width:42px;height:42px;border-radius:14px;',
      'background:' + TILE + ' ' + LOGO_URL + ' center/86% no-repeat;',
      'box-shadow:inset 0 0 0 1px rgba(79,37,9,.12);',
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
     */
    function pinWindowTitle() {
      var previous = document.title
      var hadPrevious = previous !== WINDOW_TITLE
      var pin = function () {
        if (document.title !== WINDOW_TITLE) document.title = WINDOW_TITLE
      }
      pin()
      var observer = new MutationObserver(pin)
      observer.observe(document.head, { childList: true, subtree: true, characterData: true })
      return function () {
        observer.disconnect()
        if (hadPrevious) document.title = previous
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
