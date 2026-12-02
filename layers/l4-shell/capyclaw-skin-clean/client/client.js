/* 由 build/build.mjs 生成，勿手改。源：src/client.template.js + src/brand.mjs + src/logo.svg */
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

    var DEFAULTS = {"brand":"CapyClaw.com","headline":"CapyClaw"}
    var STYLE = {"font":"ui-sans-serif,system-ui,\"Segoe UI Variable Display\",\"Segoe UI\",sans-serif","markFrom":"#5eead4","markTo":"#818cf8"}
    /** data:image/svg+xml 的整串，构建期由 src/logo.svg 编码而来。 */
    var LOGO = "data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2096%2096%22%20width%3D%2296%22%20height%3D%2296%22%3E%20%3Cpath%20id%3D%22head%22%20fill%3D%22%23AC6C48%22%20d%3D%22M72.52%2089.38C71.87%2089.64%2071.75%2089.88%2070.56%2090.16C69.38%2090.44%2068.52%2090.75%2065.41%2091.05C62.3%2091.36%2055.65%2091.83%2051.91%2091.99C48.17%2092.15%2046.41%2092.15%2042.98%2092C39.55%2091.85%2034.23%2091.41%2031.33%2091.08C28.43%2090.75%2027.61%2090.56%2025.58%2090.03C23.56%2089.49%2020.85%2088.61%2019.18%2087.87C17.5%2087.13%2016.66%2086.46%2015.53%2085.59C14.4%2084.71%2013.57%2084.17%2012.39%2082.64C11.22%2081.11%209.53%2078.49%208.47%2076.4C7.4%2074.31%206.72%2072.6%205.98%2070.1C5.25%2067.61%204.52%2064.43%204.05%2061.4C3.57%2058.37%203.23%2054.88%203.11%2051.92C3%2048.95%203.12%2046.63%203.36%2043.62C3.59%2040.6%204.06%2036.67%204.53%2033.84C5%2031.02%205.48%2029.11%206.19%2026.65C6.91%2024.2%208.59%2020.93%208.8%2019.1C9.01%2017.27%207.75%2016.71%207.44%2015.69C7.13%2014.67%206.98%2014.04%206.93%2012.97C6.89%2011.91%206.96%2010.21%207.18%209.3C7.4%208.38%207.9%207.85%208.27%207.5C8.65%207.14%209%207.16%209.44%207.18C9.88%207.2%2010.02%207.06%2010.91%207.61C11.8%208.15%2013.67%2010.29%2014.79%2010.46C15.9%2010.62%2016.72%209.1%2017.6%208.6C18.49%208.09%2018.6%207.91%2020.11%207.43C21.62%206.95%2023.06%206.25%2026.65%205.73C30.25%205.21%2036.8%204.59%2041.66%204.29C46.51%203.99%2050.32%203.85%2055.8%203.93C61.28%204.01%2070.4%204.53%2074.54%204.79C78.68%205.06%2078.86%205.12%2080.65%205.5C82.44%205.88%2083.97%206.36%2085.29%207.07C86.62%207.78%2087.86%209.02%2088.62%209.77C89.37%2010.52%2089.33%2010.6%2089.81%2011.56C90.29%2012.52%2090.99%2013.7%2091.49%2015.52C91.98%2017.34%2092.57%2020.74%2092.79%2022.46C93%2024.18%2092.85%2024.73%2092.77%2025.85C92.69%2026.97%2092.74%2027.63%2092.31%2029.2C91.88%2030.77%2091.11%2033.36%2090.18%2035.29C89.25%2037.21%2088.22%2038.79%2086.74%2040.75C85.26%2042.71%2085.17%2043.15%2081.3%2047.03C77.43%2050.91%2067.01%2060.4%2063.51%2064.05C60%2067.69%2061.06%2067.37%2060.27%2068.91C59.49%2070.44%2059.06%2071.97%2058.78%2073.26C58.5%2074.55%2058.56%2075.72%2058.59%2076.63C58.62%2077.55%2058.69%2077.88%2058.96%2078.76C59.22%2079.63%2059.7%2081%2060.16%2081.91C60.62%2082.82%2061.08%2083.47%2061.72%2084.2C62.36%2084.92%2063.2%2085.7%2063.98%2086.27C64.76%2086.84%2064.97%2087.11%2066.39%2087.62C67.82%2088.14%2070.48%2088.79%2072.52%2089.38Z%22%2F%3E%20%3Cg%20fill%3D%22%23401D06%22%3E%20%3Cpath%20id%3D%22ear%22%20d%3D%22M8.77%207.29C9.06%207.31%209.86%207.29%2010.41%207.46C10.96%207.62%2011.49%207.88%2012.06%208.28C12.63%208.69%2013.46%209.45%2013.85%209.88C14.24%2010.3%2014.32%2010.6%2014.41%2010.82C14.5%2011.04%2014.46%2011.11%2014.39%2011.18C14.32%2011.26%2014.38%2010.87%2013.99%2011.26C13.6%2011.64%2012.68%2012.62%2012.04%2013.49C11.41%2014.36%2010.67%2015.59%2010.18%2016.47C9.68%2017.34%209.37%2018.48%209.07%2018.73C8.77%2018.99%208.64%2018.42%208.4%2017.98C8.15%2017.54%207.86%2016.99%207.61%2016.1C7.37%2015.21%207.02%2013.67%206.93%2012.67C6.83%2011.66%206.98%2010.72%207.05%2010.08C7.12%209.44%207.21%209.2%207.35%208.83C7.49%208.46%207.67%208.11%207.89%207.86C8.1%207.61%208.5%207.44%208.65%207.34C8.8%207.25%208.48%207.28%208.77%207.29Z%22%2F%3E%20%3Cpath%20id%3D%22eye%22%20d%3D%22M46.23%2019.76C46.33%2019.74%2046.54%2019.65%2046.7%2019.7C46.86%2019.74%2047.09%2019.86%2047.2%2020.04C47.32%2020.22%2047.4%2020.49%2047.4%2020.75C47.4%2021.01%2047.31%2021.28%2047.21%2021.59C47.1%2021.9%2046.96%2022.25%2046.75%2022.6C46.55%2022.95%2046.35%2023.31%2045.96%2023.69C45.56%2024.08%2044.99%2024.58%2044.4%2024.89C43.81%2025.2%2042.99%2025.46%2042.43%2025.57C41.88%2025.69%2041.66%2025.67%2041.08%2025.57C40.49%2025.48%2039.44%2025.18%2038.94%2025.01C38.45%2024.83%2038.47%2024.83%2038.08%2024.54C37.69%2024.24%2036.94%2023.62%2036.59%2023.24C36.25%2022.87%2036.11%2022.6%2036.02%2022.3C35.92%2022%2035.96%2021.65%2036.02%2021.45C36.08%2021.25%2036.24%2021.17%2036.35%2021.1C36.47%2021.03%2036.19%2020.82%2036.7%2021.04C37.22%2021.26%2038.77%2022.12%2039.45%2022.4C40.13%2022.68%2040.34%2022.68%2040.77%2022.73C41.19%2022.79%2041.47%2022.85%2042%2022.73C42.53%2022.6%2043.44%2022.24%2043.94%2021.97C44.44%2021.71%2044.65%2021.49%2045.01%2021.14C45.37%2020.78%2045.9%2020.05%2046.11%2019.82C46.31%2019.59%2046.13%2019.78%2046.23%2019.76Z%22%2F%3E%20%3Cpath%20id%3D%22nostril%22%20d%3D%22M83.5%2014.23C83.64%2014.2%2083.98%2014.12%2084.18%2014.15C84.37%2014.18%2084.53%2014.16%2084.7%2014.41C84.86%2014.67%2085.09%2015.12%2085.16%2015.7C85.24%2016.27%2085.2%2017.37%2085.16%2017.87C85.12%2018.38%2085.05%2018.49%2084.93%2018.73C84.8%2018.97%2084.61%2019.19%2084.41%2019.31C84.21%2019.43%2083.91%2019.43%2083.74%2019.42C83.57%2019.41%2083.49%2019.37%2083.38%2019.27C83.26%2019.16%2083.14%2019.06%2083.03%2018.79C82.92%2018.52%2082.74%2018.24%2082.71%2017.65C82.67%2017.07%2082.77%2015.8%2082.83%2015.29C82.88%2014.79%2082.94%2014.8%2083.04%2014.64C83.13%2014.47%2083.3%2014.36%2083.38%2014.29C83.46%2014.22%2083.37%2014.25%2083.5%2014.23Z%22%2F%3E%20%3C%2Fg%3E%20%3C%2Fsvg%3E"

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
