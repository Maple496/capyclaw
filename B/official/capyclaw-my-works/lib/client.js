// 我的作品 · 浏览器半边
//
//   - 侧栏加一个「我的作品」入口，主区域是作品库页面（/my-works/，iframe）
//   - 页面里点「做同款」：页面 postMessage 一段草稿，这里开一个新对话并把草稿
//     填进输入框（不直接发送，用户补完内容再发）
//
// 明暗与语言跟随 dsh：主题 / locale 服务在的话推给页面，切换时再推。
window.__ModuleLoader__.load({
  id: '@capyclaw/my-works',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement
    const PANEL = 'my-works'
    const SRC = '/my-works/'
    const LABEL = { zh: '我的作品', en: 'My Works' }

    // 一页画框：作品库
    function WorksIcon(props) {
      const s = (props && props.size) || 18
      return h(
        'svg',
        {
          width: s,
          height: s,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinejoin: 'round',
          strokeLinecap: 'round',
          'aria-hidden': 'true',
        },
        h('rect', { x: 3.5, y: 4.5, width: 17, height: 15, rx: 1.5 }),
        h('circle', { cx: 9, cy: 10, r: 1.4 }),
        h('path', { d: 'M4 17.5l4.6-4.6 3.4 3.4 2.5-2.5 5.5 5.5' }),
      )
    }

    function apply(ctx) {
      const frames = new Set()
      let scheme = null
      const post = (frame) => {
        if (scheme && frame?.contentWindow) frame.contentWindow.postMessage({ type: 'my-works:scheme', scheme }, location.origin)
      }
      ctx.inject(['theme'], (c) => {
        const push = (snap) => {
          scheme = snap.active.colorScheme
          frames.forEach(post)
        }
        push(c.theme.getTheme())
        c.on('theme/change', push)
      })

      let lang = /^en\b/i.test(navigator.language) ? 'en' : 'zh'
      const postLang = (frame) => {
        if (frame?.contentWindow) frame.contentWindow.postMessage({ type: 'my-works:locale', lang }, location.origin)
      }
      ctx.inject(['locale'], (c) => {
        const push = (snap) => {
          lang = snap.active
          frames.forEach(postLang)
        }
        push(c.locale.getSnapshot())
        c.on('locale/change', push)
      })

      function WorksPanel() {
        const ref = React.useRef(null)
        // 首帧语言放在地址里；之后的切换走 postMessage，不重新加载页面
        const [src] = React.useState(() => `${SRC}?lang=${lang}`)
        React.useEffect(() => {
          const self = ref.current
          if (self) frames.add(self)
          function onMessage(e) {
            const frame = ref.current
            if (!frame || e.source !== frame.contentWindow || e.origin !== location.origin) return
            const m = e.data
            if (!m || m.type !== 'my-works:start' || typeof m.prompt !== 'string') return
            try {
              ctx.uiWorkspace.startSession(undefined, { prompt: m.prompt, whenDraftExists: 'replace' })
            } catch (err) {
              console.error('[my-works] 开新对话失败', err)
              frame.contentWindow.postMessage(
                { type: 'my-works:start-failed', message: String((err && err.message) || err) },
                location.origin,
              )
            }
          }
          addEventListener('message', onMessage)
          return () => {
            removeEventListener('message', onMessage)
            frames.delete(self)
          }
        }, [])
        return h('iframe', {
          ref,
          src,
          title: LABEL[lang],
          allow: 'fullscreen',
          onLoad: (e) => {
            post(e.currentTarget)
            postLang(e.currentTarget)
          },
          style: { width: '100%', height: '100%', border: 0, display: 'block', background: 'transparent' },
        })
      }

      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: 7, label: () => LABEL[lang] }, WorksIcon),
      )
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL }, WorksPanel))
    }

    exports.isPlugin = true
    exports.inject = ['slots', 'uiWorkspace']
    exports.apply = apply
    return module.exports
  },
})
