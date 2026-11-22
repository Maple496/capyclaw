// 离线 ddr0 · 浏览器半
//
//   - 左侧全局面板区（和「插件」「自动化任务」同一排）多一个「离线 ddr0」入口；
//   - 主区域用同源 iframe 承载离线站：index.html 由宿主半直出，/api 与
//     /config.json 由宿主半反代，所以这里只负责挂入口和画框。
//   - 站点前缀不写死：先按宿主注入的 __DSH_OFFLINE_DDR0__.site 试，再依次
//     退回 foundation 共享宿主的默认前缀与根前缀；先探测 /config.json 再开
//     iframe，避免把 404 页当站点画进主区域。
//   - 主题跟随 DSH：站点自己提供 Theme/ThemeSync 运行时与两个 localStorage 键
//     （<slug>_theme 首帧模式、<slug>_theme_follow_ext 跟随开关），并在开启跟随
//     时每 10s 轮询 /api/theme/sync。这里三件事都走站点既有接口——装载前写首帧
//     键并打开跟随，装载后调 Theme.apply 立即对齐（不等 10s），DSH 主题切换时
//     重推一遍；同时把模式 POST 给宿主半的 /api/theme/sync，让站点的轮询拿到同
//     一份真源。另按站点桥协议发 {type:'fw:theme', mode} 并应答 theme-query。
window.__ModuleLoader__.load({
  id: '@capyclaw/offline-ddr0',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement

    const PANEL = 'offline-ddr0'
    const LABEL = '离线 ddr0'
    const boot = globalThis.__DSH_OFFLINE_DDR0__
    const INJECTED = boot && typeof boot.site === 'string' ? boot.site.replace(/\/+$/, '') : ''
    // foundation 默认把共享宿主挂在 /plugins/foundation-shared 下；根前缀留给
    // 宿主直接挂 /offline-ddr0 的情形。
    const CANDIDATES = [INJECTED, '/plugins/foundation-shared/offline-ddr0', '/offline-ddr0']
      .filter((value, index, list) => typeof value === 'string' && value && list.indexOf(value) === index)

    // 站点把主题存在 <site.slug>_theme，跟随开关存在 <site.slug>_theme_follow_ext
    // （见站点 Theme/ThemeSync 实现）。父页面与站点同源，所以这两个键都能直接写。
    function themeKey(slug) {
      return `${slug || 'site'}_theme`
    }

    function followKey(slug) {
      return `${slug || 'site'}_theme_follow_ext`
    }

    function clampMode(value) {
      return value === 'dark' ? 'dark' : 'light'
    }

    // theme 是可选服务（和 my-works 一样用 ctx.inject 等待它就绪）；
    // 服务出现之前/不存在时退到系统偏好，避免首帧空白。
    function fallbackMode() {
      try {
        if (globalThis.matchMedia && globalThis.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark'
      } catch {
        /* ignore */
      }
      return 'light'
    }

    function createThemeStore(ctx) {
      const listeners = new Set()
      let mode = fallbackMode()
      let off = null
      const notify = () => {
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch (error) {
            console.error('[offline-ddr0] 主题监听失败', error)
          }
        }
      }
      const applySnapshot = (snapshot) => {
        const scheme = snapshot && snapshot.active && snapshot.active.colorScheme
        if (scheme === 'dark' || scheme === 'light') {
          mode = scheme
          notify()
        }
      }
      try {
        // 等待 theme 服务：DSH 切主题、换主题包、偏好为 system 而系统配色翻转
        // 都会走 theme/change。
        ctx.inject(['theme'], (c) => {
          applySnapshot(c.theme.getTheme())
          off = c.on('theme/change', applySnapshot)
        })
      } catch (error) {
        console.error('[offline-ddr0] 接入 theme 服务失败', error)
      }
      return {
        get: () => mode,
        subscribe(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        dispose() {
          listeners.clear()
          if (typeof off === 'function') off()
        },
      }
    }

    function useThemeMode(store) {
      return React.useSyncExternalStore(store.subscribe, store.get, store.get)
    }

    // 首帧预置：站点在自己启动脚本里同步读这个键，写在 iframe 发起请求之前
    // 就不会出现「先浅后深」。同时把站点的「跟随外部主题」开关打开——这是站点
    // 自带的接口，打开后它会每 10s 拉一次 /api/theme/sync。
    function seedTheme(entry, mode) {
      if (!entry) return
      try {
        localStorage.setItem(themeKey(entry.slug), clampMode(mode))
        localStorage.setItem(followKey(entry.slug), '1')
      } catch {
        /* 隐私模式等写入失败：只影响首帧，装载后还会 apply 一次 */
      }
    }

    // 把 DSH 的当前明暗推给宿主半的 /api/theme/sync（站点轮询它，后端没有这个端点，
    // 由本插件的宿主半接管）。失败不提示：站点首帧键与 apply 仍然生效。
    function pushMode(entry, mode) {
      if (!entry) return
      try {
        fetch(`${entry.base}/api/theme/sync`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: clampMode(mode) }),
          keepalive: true,
        }).catch(() => {})
      } catch {
        /* ignore */
      }
    }

    function paintFrame(frame, mode) {
      if (!frame) return
      const value = clampMode(mode)
      let win = null
      try {
        win = frame.contentWindow
      } catch {
        return
      }
      if (!win) return
      // 站点桥协议（免 channel，父→应用），它现在不一定监听，但保持对齐。
      try {
        win.postMessage({ type: 'fw:theme', mode: value }, '*')
      } catch {
        /* ignore */
      }
      try {
        // 同源：站点自带 Theme 运行时是唯一真源。
        if (win.Theme && typeof win.Theme.apply === 'function') {
          // 跟随开关以宿主为准，避免用户在站点里切了又被 10s 轮询覆盖回来时闪烁。
          if (typeof win.Theme.setFollowExt === 'function') win.Theme.setFollowExt(true)
          win.Theme.apply(value)
          return
        }
        const doc = win.document
        if (doc && doc.documentElement) {
          doc.documentElement.setAttribute('data-theme', value)
          doc.documentElement.style.colorScheme = value
        }
      } catch {
        /* 跨源/还没文档：只能靠 postMessage */
      }
    }

    // 站点装载完成后立刻拉一次，省掉首轮 10s 等待。
    function refreshSync(frame) {
      try {
        const win = frame && frame.contentWindow
        if (win && win.ThemeSync && typeof win.ThemeSync.refresh === 'function') win.ThemeSync.refresh()
      } catch {
        /* ignore */
      }
    }

    function SiteIcon(props) {
      const size = (props && props.size) || 18
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('circle', { cx: 12, cy: 12, r: 8.2 }),
        h('path', { d: 'M3.9 12h16.2' }),
        h('path', { d: 'M12 3.8c2.2 2.4 3.3 5.2 3.3 8.2s-1.1 5.8-3.3 8.2c-2.2-2.4-3.3-5.2-3.3-8.2S9.8 6.2 12 3.8Z' }),
      )
    }

    function Hint({ children }) {
      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '100%',
            height: '100%',
            padding: '24px',
            color: 'var(--dsw-alias-label-secondary, #8a8f98)',
            fontSize: '13px',
            textAlign: 'center',
          },
        },
        children,
      )
    }

    async function probe(base) {
      try {
        const res = await fetch(`${base}/config.json`, { credentials: 'same-origin' })
        if (!res.ok) return null
        const body = await res.json()
        if (!body || typeof body.apiBaseUrl !== 'string') return null
        const slug = body.site && typeof body.site.slug === 'string' ? body.site.slug : ''
        return { base, slug }
      } catch {
        return null
      }
    }

    // 带超时的探测：扫端口时不能被一个死端口拖住整轮。
    async function probeFast(base, ms) {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null
      const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : null
      try {
        const res = await fetch(`${base}/config.json`, {
          credentials: 'omit',
          signal: ctrl ? ctrl.signal : undefined,
        })
        if (!res.ok) return null
        const body = await res.json()
        if (!body || typeof body.apiBaseUrl !== 'string') return null
        const slug = body.site && typeof body.site.slug === 'string' ? body.site.slug : ''
        return { base, slug }
      } catch {
        return null
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    // 共享宿主若退化到独立端口（旧 foundation / 启动时序），相对前缀必然 404。
    // 独立端口由 OS 分配，通常紧挨着 GUI 端口：扫 127.0.0.1 的 +1..+8，
    // 两种挂载形态都试。插件发 CORS *，跨源命中也能用；结果记 sessionStorage。
    async function discoverStandalone() {
      try {
        const cached = sessionStorage.getItem('offline-ddr0-base')
        if (cached) {
          const hit = await probeFast(cached, 900)
          if (hit) return hit
        }
      } catch {
        /* 隐私模式等：直接扫 */
      }
      const port = Number(location.port) || (location.protocol === 'https:' ? 443 : 80)
      const origins = []
      for (let delta = 1; delta <= 8; delta += 1) origins.push(`http://127.0.0.1:${port + delta}`)
      const results = await Promise.all(
        origins.map(async (origin) => {
          const direct = await probeFast(`${origin}/offline-ddr0`, 900)
          if (direct) return direct
          return probeFast(`${origin}/plugins/foundation-shared/offline-ddr0`, 900)
        }),
      )
      const hit = results.find(Boolean)
      if (hit) {
        try {
          sessionStorage.setItem('offline-ddr0-base', hit.base)
        } catch {
          /* ignore */
        }
      }
      return hit || null
    }

    function createPanel(store) {
      return function SitePanel() {
        const [entry, setEntry] = React.useState(null)
        const [failed, setFailed] = React.useState(false)
        const [manageOpen, setManageOpen] = React.useState(false)
        const [localItems, setLocalItems] = React.useState(null)
        const [localErr, setLocalErr] = React.useState('')
        const frameRef = React.useRef(null)
        const fileRef = React.useRef(null)
        const mode = useThemeMode(store)

        React.useEffect(() => {
          let alive = true
          ;(async () => {
            // 宿主半可能比自己晚一步就位（共享宿主补挂前缀、端口刚起来），
            // 所以失败不立刻认输：再等一会儿重试，避免只剩一句「没有响应」。
            for (let round = 0; round < 3; round += 1) {
              if (round > 0) await new Promise((resolve) => setTimeout(resolve, 1200))
              for (const base of CANDIDATES) {
                const probeResult = await probe(base)
                if (probeResult) {
                  if (!alive) return
                  seedTheme(probeResult, store.get())
                  setEntry(probeResult)
                  return
                }
              }
              const found = await discoverStandalone()
              if (found) {
                if (!alive) return
                seedTheme(found, store.get())
                setEntry(found)
                return
              }
            }
            if (alive) setFailed(true)
          })()
          return () => {
            alive = false
          }
        }, [])

        // 装载后与每次主题切换：预置存储键、推给宿主半、再推进 iframe。
        React.useEffect(() => {
          if (!entry) return
          seedTheme(entry, mode)
          pushMode(entry, mode)
          paintFrame(frameRef.current, mode)
        }, [entry, mode])

        // 站点若按桥协议回问 theme-query（应用页装载晚于父侧推送时的补拉口），
        // 只应答自己这个 iframe 发出的请求。
        React.useEffect(() => {
          function onMessage(event) {
            const frame = frameRef.current
            if (!frame || event.source !== frame.contentWindow) return
            const data = event.data
            if (!data || data.type !== 'theme-query') return
            paintFrame(frame, store.get())
          }
          window.addEventListener('message', onMessage)
          return () => window.removeEventListener('message', onMessage)
        }, [])

        if (failed) {
          return h(Hint, null, '离线站没有响应：宿主半没挂上，或后端端口不可达。')
        }
        if (!entry) return h(Hint, null, '正在连接离线站…')

        // ---- 本地作品库：管理/导入/打开/删除 ----
        async function refreshLocal() {
          try {
            const res = await fetch(`${entry.base}/api/local/works`, { credentials: 'omit' })
            if (!res.ok) throw new Error(String(res.status))
            const body = await res.json()
            setLocalItems(Array.isArray(body.items) ? body.items : [])
            setLocalErr('')
          } catch {
            setLocalItems([])
            setLocalErr('当前宿主半还没有本地库接口：请重启一次 DSH 再试。')
          }
        }

        function openLocal(id) {
          const frame = frameRef.current
          const win = frame && frame.contentWindow
          try {
            if (win && win.ItemViewOrchestrator && typeof win.ItemViewOrchestrator.resolveAndOpen === 'function') {
              win.ItemViewOrchestrator.resolveAndOpen('works', id)
            } else if (win) {
              win.postMessage({ type: 'offline-ddr0-open', itemType: 'works', id }, '*')
            }
          } catch {
            try {
              win.postMessage({ type: 'offline-ddr0-open', itemType: 'works', id }, '*')
            } catch {
              /* ignore */
            }
          }
          setManageOpen(false)
        }

        async function deleteLocal(id) {
          try {
            await fetch(`${entry.base}/api/local/works/${id}`, { method: 'DELETE', credentials: 'omit' })
          } catch {
            /* ignore */
          }
          refreshLocal()
        }

        async function exportLocal() {
          try {
            const res = await fetch(`${entry.base}/api/local/export`, { credentials: 'omit' })
            if (!res.ok) throw new Error(String(res.status))
            const body = await res.json()
            const blob = new Blob([JSON.stringify(body, null, 2)], { type: 'application/json' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = `offline-ddr0-works-${new Date().toISOString().slice(0, 10)}.json`
            a.click()
            URL.revokeObjectURL(url)
            setLocalErr('')
          } catch (error) {
            setLocalErr(`导出失败：${error.message}`)
          }
        }

        async function importFile(file) {
          if (!file) return
          const text = await file.text()
          const ext = (file.name.split('.').pop() || '').toLowerCase()
          const payload = {
            name: file.name.replace(/\.[^.]+$/, ''),
            description: `浏览器导入 ${file.name}`,
          }
          if (ext === 'json') {
            try {
              Object.assign(payload, JSON.parse(text))
            } catch {
              payload.html = text
            }
          } else if (ext === 'js') {
            payload.code = text
          } else {
            payload.html = text
          }
          try {
            const res = await fetch(`${entry.base}/api/local/works`, {
              method: 'POST',
              credentials: 'omit',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            })
            const body = await res.json().catch(() => null)
            if (!res.ok) throw new Error((body && body.detail) || String(res.status))
            setLocalErr('')
          } catch (error) {
            setLocalErr(`导入失败：${error.message}`)
          }
          refreshLocal()
        }

        const btnStyle = {
          border: '1px solid var(--dsw-alias-border, rgba(128,128,128,.35))',
          background: 'transparent',
          color: 'inherit',
          borderRadius: 6,
          padding: '3px 10px',
          fontSize: 12,
          cursor: 'pointer',
        }
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', width: '100%', height: '100%', position: 'relative' } },
          h(
            'div',
            {
              style: {
                display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
                borderBottom: '1px solid var(--dsw-alias-border, rgba(128,128,128,.25))',
                fontSize: 12, color: 'var(--dsw-alias-label-secondary, #8a8f98)', flex: '0 0 auto',
              },
            },
            h('button', {
              type: 'button', style: btnStyle,
              onClick: () => { setManageOpen(true); refreshLocal() },
            }, `本地作品${Array.isArray(localItems) ? `（${localItems.length}）` : ''}`),
            h('button', { type: 'button', style: btnStyle, onClick: () => fileRef.current && fileRef.current.click() }, '导入'),
            h('button', { type: 'button', style: btnStyle, onClick: exportLocal }, '导出备份'),
            h('input', {
              ref: fileRef, type: 'file', accept: '.html,.htm,.js,.json', style: { display: 'none' },
              onChange: (ev) => {
                const file = ev.target.files && ev.target.files[0]
                ev.target.value = ''
                importFile(file)
              },
            }),
            h('span', { style: { marginLeft: 'auto' } }, '离线可用 · 无需登录'),
          ),
          h('iframe', {
            ref: frameRef,
            src: `${entry.base}/`,
            title: LABEL,
            allow: 'fullscreen',
            onLoad: () => {
              const frame = frameRef.current
              paintFrame(frame, store.get())
              refreshSync(frame)
            },
            style: { flex: 1, minHeight: 0, width: '100%', border: '0', display: 'block', background: 'transparent' },
          }),
          manageOpen
            ? h(
              'div',
              {
                style: {
                  position: 'absolute', inset: 0, background: 'rgba(0,0,0,.35)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50,
                },
                onClick: (ev) => { if (ev.target === ev.currentTarget) setManageOpen(false) },
              },
              h(
                'div',
                {
                  style: {
                    width: 'min(680px, 92%)', maxHeight: '80%', overflow: 'auto',
                    background: 'var(--dsw-alias-bg-primary, #fff)', color: 'var(--dsw-alias-label-primary, #222)',
                    borderRadius: 12, padding: 16, boxShadow: '0 12px 40px rgba(0,0,0,.25)',
                  },
                },
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', marginBottom: 10 } },
                  h('strong', null, '本地作品库'),
                  h('span', { style: { marginLeft: 8, fontSize: 11, opacity: .65 } }, '其它会话：inbox 丢文件 或 POST /api/local/works'),
                  h('button', { type: 'button', style: { ...btnStyle, marginLeft: 'auto' }, onClick: () => setManageOpen(false) }, '关闭'),
                ),
                localErr ? h('div', { style: { color: '#c0392b', fontSize: 12, marginBottom: 8 } }, localErr) : null,
                localItems === null
                  ? h('div', { style: { fontSize: 12, opacity: .7 } }, '加载中…')
                  : localItems.length === 0
                    ? h('div', { style: { fontSize: 12, opacity: .7 } }, '还没有本地作品。点右上「导入」，或让其它会话往 inbox 目录丢文件。')
                    : h(
                      'div',
                      null,
                      localItems.map((item) => h(
                        'div',
                        {
                          key: item.id,
                          style: {
                            display: 'flex', alignItems: 'center', padding: '8px 4px',
                            borderBottom: '1px solid var(--dsw-alias-border, rgba(128,128,128,.15))', fontSize: 13,
                          },
                        },
                        h('span', null, `${item.emoji || '📦'} ${item.name}`),
                        h('span', { style: { opacity: .6, fontSize: 11, marginLeft: 8 } }, item.ref),
                        item.local_kind === 'session'
                          ? h('span', { style: { fontSize: 10, marginLeft: 8, padding: '1px 6px', borderRadius: 8, background: 'rgba(59,130,246,.15)', color: '#3b82f6' } }, '会话')
                          : null,
                        h('span', { style: { opacity: .5, fontSize: 10, marginLeft: 6 } }, `v${item.latest_version || 1}`),
                        h(
                          'span',
                          { style: { marginLeft: 'auto', display: 'flex', gap: 6 } },
                          h('button', { type: 'button', style: btnStyle, onClick: () => openLocal(item.id) }, '打开'),
                          h('button', { type: 'button', style: { ...btnStyle, color: '#c0392b' }, onClick: () => deleteLocal(item.id) }, '删除'),
                        ),
                      )),
                    ),
              ),
            )
            : null,
        )
      }
    }

    function apply(ctx) {
      const store = createThemeStore(ctx)
      try {
        // Cordis effect：插件卸载/禁用时退订主题事件。
        ctx.effect(() => () => store.dispose())
      } catch (error) {
        console.error('[offline-ddr0] 注册主题清理失败', error)
      }

      const SitePanel = createPanel(store)

      ctx.slots.inject('sidebar.panellist', () => {
        try {
          return ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL, order: 8, label: () => LABEL },
            SiteIcon,
          )
        } catch (error) {
          console.error('[offline-ddr0] 侧栏入口注册失败', error)
          return () => {}
        }
      })
      ctx.slots.inject('main', () => {
        try {
          return ctx.slots.register({ name: 'main', key: PANEL }, SitePanel)
        } catch (error) {
          console.error('[offline-ddr0] 主区域注册失败', error)
          return () => {}
        }
      })
    }

    exports.name = 'offline-ddr0'
    exports.inject = ['slots']
    exports.apply = apply
    return module.exports
  },
})
