/**
 * Browser half of the "drop to install" bundle.
 *
 * Adds one tab to the Plugins page. Dropping an archive on it uploads the bytes to the Host
 * half, which unpacks them into a local plugin folder; the tab then hands that folder to the
 * page's own `install({ spec })`, so the shipped install dialog keeps the confirm step,
 * progress, cancellation and diagnostics.
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/plugin-drop',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'pluginDrop'

    const DICT = {
      en: {
        tab: 'Drop to install',
        heading: 'Drop a plugin package here',
        hint: 'Accepts .zip, .tgz or .tar.gz containing a DSH plugin bundle.',
        choose: 'Choose a file…',
        busy: 'Reading the package…',
        ready: 'Handing it to the installer…',
        unavailable: 'The Host route is not reachable. Drag-and-drop install needs the Web GUI.',
        unsupported: 'Unsupported file type. Use .zip, .tgz or .tar.gz.',
        failed: 'Could not read the package:',
        once: 'One archive at a time.',
        note: 'The archive is unpacked into your local plugin folder and installed as a linked bundle.',
      },
      zh: {
        tab: '拖拽安装',
        heading: '把插件包拖到这里',
        hint: '支持 .zip / .tgz / .tar.gz，压缩包里要有 DSH 插件（声明了 dsh.bundle.patch）。',
        choose: '选择文件…',
        busy: '正在读取插件包…',
        ready: '正在交给安装对话框…',
        unavailable: '没有连上宿主路由，拖拽安装只在 Web 版可用。',
        unsupported: '不支持的文件类型，请用 .zip、.tgz 或 .tar.gz。',
        failed: '读取插件包失败：',
        once: '一次只能拖一个压缩包。',
        note: '压缩包会解到本机插件目录，并以链接包的方式安装。',
      },
    }

    function useLocaleRevision(locale) {
      const [revision, setRevision] = React.useState(() => locale.getSnapshot().revision)
      React.useEffect(() => locale.subscribe(() => setRevision(locale.getSnapshot().revision)), [locale])
      return revision
    }

    function Icon() {
      return h(
        'svg',
        {
          viewBox: '0 0 48 48',
          width: 40,
          height: 40,
          fill: 'none',
          'aria-hidden': true,
          style: { display: 'block', margin: '0 auto 14px' },
        },
        h('path', {
          d: 'M24 6v21m0 0 8-8m-8 8-8-8',
          stroke: 'var(--dsw-alias-brand-primary)',
          strokeWidth: 2.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M8 32v6a4 4 0 0 0 4 4h24a4 4 0 0 0 4-4v-6',
          stroke: 'var(--dsw-alias-brand-primary)',
          strokeWidth: 2.4,
          strokeLinecap: 'round',
        }),
      )
    }

    function DropTab(props) {
      const { install, locale } = props
      useLocaleRevision(locale)
      const t = locale.bind(NS)
      const [over, setOver] = React.useState(false)
      const [phase, setPhase] = React.useState({ kind: 'idle' })
      const input = React.useRef(null)

      const take = React.useCallback(
        async (file) => {
          if (!file) return
          if (!/\.(zip|tgz|tar\.gz|tar)$/i.test(file.name)) {
            setPhase({ kind: 'error', message: t('unsupported') })
            return
          }
          setPhase({ kind: 'busy', name: file.name })
          try {
            const response = await fetch('/dsh-plugin-drop/prepare', {
              method: 'POST',
              headers: {
                'content-type': 'application/octet-stream',
                'x-dsh-filename': encodeURIComponent(file.name),
              },
              body: file,
            })
            const payload = await response.json().catch(() => null)
            if (response.status === 404 || response.status === 405) throw new Error(t('unavailable'))
            if (!response.ok || !payload) throw new Error(`HTTP ${response.status}`)
            if (!payload.ok) throw new Error(payload.message || payload.error || `HTTP ${response.status}`)
            setPhase({ kind: 'ready' })
            if (typeof install === 'function') {
              install({ spec: payload.spec, title: payload.name, version: payload.version })
            }
            setPhase({ kind: 'idle' })
          } catch (error) {
            const message = error && error.message ? error.message : String(error)
            setPhase({ kind: 'error', message: message === t('unavailable') ? message : `${t('failed')} ${message}` })
          }
        },
        [install, t],
      )

      const onDrop = (event) => {
        event.preventDefault()
        event.stopPropagation()
        setOver(false)
        const files = event.dataTransfer && event.dataTransfer.files
        if (!files || files.length === 0) return
        if (files.length > 1) setPhase({ kind: 'error', message: t('once') })
        take(files[0])
      }

      const zoneStyle = {
        border: `1px dashed ${over ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l2)'}`,
        borderRadius: 12,
        background: over ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-bg-layer-1)',
        padding: '56px 24px',
        textAlign: 'center',
        color: 'var(--dsw-alias-label-primary)',
        transition: 'background 120ms ease, border-color 120ms ease',
        cursor: 'pointer',
      }

      const body =
        phase.kind === 'busy' || phase.kind === 'ready'
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 } },
              h(Icon),
              h('div', { style: { fontSize: 15, fontWeight: 600 } }, t('busy')),
              h(
                'div',
                { style: { fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' } },
                phase.name || '',
              ),
            )
          : h(
              'div',
              null,
              h(Icon),
              h('div', { style: { fontSize: 16, fontWeight: 600 } }, t('heading')),
              h(
                'div',
                {
                  style: {
                    fontSize: 12.5,
                    lineHeight: 1.7,
                    color: 'var(--dsw-alias-label-secondary)',
                    marginTop: 8,
                    maxWidth: 420,
                    marginLeft: 'auto',
                    marginRight: 'auto',
                  },
                },
                t('hint'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  onClick: (event) => {
                    event.stopPropagation()
                    if (input.current) input.current.click()
                  },
                  onDragOver: (event) => event.stopPropagation(),
                  style: {
                    marginTop: 18,
                    padding: '7px 16px',
                    borderRadius: 8,
                    border: '1px solid var(--dsw-alias-border-l1)',
                    background: 'var(--dsw-alias-bg-overlay)',
                    color: 'var(--dsw-alias-label-primary)',
                    fontSize: 13,
                    cursor: 'pointer',
                  },
                },
                t('choose'),
              ),
            )

      return h(
        'div',
        { style: { margin: '8px 0 32px' } },
        h(
          'div',
          {
            onDragOver: (event) => {
              event.preventDefault()
              if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
              setOver(true)
            },
            onDragEnter: (event) => {
              event.preventDefault()
              setOver(true)
            },
            onDragLeave: () => setOver(false),
            onDrop,
            onClick: () => {
              if (phase.kind === 'idle' && input.current) input.current.click()
            },
            style: zoneStyle,
          },
          body,
        ),
        h(
          'input',
          {
            type: 'file',
            accept: '.zip,.tgz,.tar.gz,.tar,application/zip',
            ref: input,
            style: { display: 'none' },
            onChange: (event) => {
              const chosen = event.target.files && event.target.files[0]
              take(chosen)
              event.target.value = ''
            },
          },
        ),
        phase.kind === 'error'
          ? h(
              'div',
              {
                role: 'alert',
                style: {
                  marginTop: 12,
                  fontSize: 12.5,
                  lineHeight: 1.6,
                  color: 'var(--dsw-alias-state-error-primary)',
                },
              },
              phase.message,
            )
          : null,
        h(
          'div',
          {
            style: {
              marginTop: 12,
              fontSize: 11.5,
              lineHeight: 1.6,
              color: 'var(--dsw-alias-label-secondary)',
              textAlign: 'center',
            },
          },
          t('note'),
        ),
      )
    }

    return {
      /* 0.3：slots / locale 都不写成必需注入（0.3 没有 slots 服务，locale 也未必装配；
         必需项缺席 ⇒ 整个插件 pending，连 tab 都静默消失）。一律运行时按路径取：
         ctx.reflect.get(path, false) 优先（不受 inject 门禁、缺服务给 undefined），
         单段名再退 ctx.get。 */
      inject: [],
      apply(ctx) {
        const svc = (name) => {
          try {
            const reflect = ctx && ctx.reflect
            if (reflect && typeof reflect.get === 'function') {
              const hit = reflect.get(name, false)
              if (hit) return hit
            }
          } catch (error) { /* 老宿主：落到 ctx.get */ }
          try { return typeof ctx.get === 'function' ? ctx.get(name) : null } catch (error) { return null }
        }
        const locale = svc('locale')
        if (locale && typeof locale.register === 'function') {
          ctx.effect(() => locale.register(NS, 'en', DICT.en), 'plugin-drop: en dictionary')
          ctx.effect(() => locale.register(NS, 'zh', DICT.zh), 'plugin-drop: zh dictionary')
        }
        const label = locale && typeof locale.bind === 'function' ? locale.bind(NS) : (key) => key
        const slots = svc('slots')
        if (!slots) return
        ctx.effect(() => slots.inject('plugins.tab', () =>
          slots.register(
            {
              name: 'plugins.tab',
              id: 'plugin-drop',
              order: 40,
              label: () => label('tab'),
            },
            (props) => h(DropTab, { install: props.install, locale: locale }),
          ),
        ), 'plugin-drop: plugins tab')
      },
    }
  },
})
