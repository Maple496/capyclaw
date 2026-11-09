/**
 * dsh-portal-hud 浏览器半。
 *
 * 装载协议与其它 dsh 客户端插件一致：`window.__ModuleLoader__.load({ id, factory })`，
 * factory 里用 CJS 组装 Cordis 插件并返回 module.exports。
 *
 * 形态：注册到 `shell.overlay`（frame-wide 浮层，不占任何栏位），右下角一枚圆形按钮。
 *   - 徽标 = 基建监听到的总操作次数（99+ 封顶）；
 *   - 点开是一张面板：最近被操作的端口、每个端口被操作了多少次；
 *   - 点某个端口 → POST /__portal_hud__/open → 基建把那一扇窗开出来（同 URL 只有一扇）。
 *
 * 只做展示与转发：不开窗、不管端口、不管进程。
 */
window.__ModuleLoader__.load({ id: '@capyclaw/portal-hud', factory: (require) => {
  var module = { exports: {} }; var exports = module.exports;

  var React = require('react')
  var e = React.createElement

  /** 浮层插槽：整帧覆盖、在所有栏位之上，不参与布局。 */
  var SLOT = 'shell.overlay'
  var PREFIX = '/__portal_hud__'
  var POLL_MS = 1500
  var MAX_BADGE = 99

  /** 主题 token（都带亮/暗双值）：跟着宿主换肤，不写死颜色。 */
  var C = {
    surface: 'var(--dsw-alias-bg-overlay)',
    layer: 'var(--dsw-alias-bg-layer-1)',
    layer2: 'var(--dsw-alias-bg-layer-2)',
    border: 'var(--dsw-alias-border-l1)',
    border2: 'var(--dsw-alias-border-l2)',
    brand: 'var(--dsw-alias-brand-primary)',
    text: 'var(--dsw-alias-label-primary)',
    muted: 'var(--dsw-alias-label-secondary)',
  }

  function badgeText(total) {
    var value = Number(total) || 0
    return value > MAX_BADGE ? MAX_BADGE + '+' : String(value)
  }

  /** 从 URL 里取 “127.0.0.1:39311” 这种短标签。 */
  function endpointLabel(one) {
    if (one.port) return '127.0.0.1:' + one.port
    var hit = String(one.url || '').match(/^https?:\/\/([^/]+)/i)
    return hit ? hit[1] : String(one.url || '')
  }

  function timeLabel(iso) {
    if (!iso) return ''
    var at = Date.parse(iso)
    if (!isFinite(at)) return ''
    var delta = Math.floor((Date.now() - at) / 1000)
    if (delta < 5) return '刚刚'
    if (delta < 60) return delta + ' 秒前'
    if (delta < 3600) return Math.floor(delta / 60) + ' 分钟前'
    if (delta < 86400) return Math.floor(delta / 3600) + ' 小时前'
    return Math.floor(delta / 86400) + ' 天前'
  }

  function post(path, body) {
    return fetch(PREFIX + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (res) {
      return res.json().catch(function () { return {} }).then(function (json) {
        // HTTP 状态和 body.ok 任意一个说不成功，就当失败抛出去，
        // 免得界面把 403/500 显示成“已清空”。
        if (!res.ok || (json && json.ok === false)) {
          var error = new Error((json && json.error) || ('HTTP ' + res.status))
          error.body = json
          throw error
        }
        return json
      })
    })
  }

  function Hud() {
    var openState = React.useState(false)
    var open = openState[0]; var setOpen = openState[1]
    var dataState = React.useState({ ok: true, total: 0, ports: [] })
    var data = dataState[0]; var setData = dataState[1]
    var flashState = React.useState('')
    var flash = flashState[0]; var setFlash = flashState[1]
    var busyState = React.useState('')
    var busy = busyState[0]; var setBusy = busyState[1]

    React.useEffect(function () {
      var stopped = false
      var timer = null
      var inflight = false
      var delay = POLL_MS

      function schedule(next) {
        if (stopped) return
        timer = setTimeout(run, next)
      }

      function run() {
        if (stopped) return
        if (document.hidden) { schedule(POLL_MS); return }
        if (inflight) { schedule(delay); return }
        inflight = true
        fetch(PREFIX + '/state', { headers: { accept: 'application/json' } })
          .then(function (res) { return res.json() })
          .then(function (body) {
            if (!stopped && body && typeof body === 'object') setData(body)
            delay = POLL_MS
          })
          .catch(function () {
            // 宿主半还没起来/正在重启：退避，别每 1.5s 敲一次。
            delay = Math.min(15000, delay * 2)
          })
          .then(function () {
            inflight = false
            schedule(delay)
          })
      }
      run()
      return function () { stopped = true; if (timer) clearTimeout(timer) }
    }, [])

    React.useEffect(function () {
      if (!flash) return
      var timer = setTimeout(function () { setFlash('') }, 2200)
      return function () { clearTimeout(timer) }
    }, [flash])

    var ports = Array.isArray(data.ports) ? data.ports : []
    var total = Number(data.total) || 0

    function openPort(one) {
      setBusy(one.id || one.url)
      post('/open', { id: one.id || one.url })
        .then(function (body) {
          if (body && body.ok) setFlash((body.reused ? '已聚焦 ' : '已打开 ') + (one.title || endpointLabel(one)))
          else setFlash((body && body.error) || (body && body.skipped) || '打开失败')
        })
        .catch(function (error) { setFlash('打开失败：' + (error && error.message ? error.message : error)) })
        .then(function () { setBusy('') })
    }

    function clearCounts() {
      post('/clear', {})
        .then(function (body) {
          if (!body || body.ok !== true) { setFlash('清空失败'); return }
          setFlash('计数已清空')
          setData({ ok: true, total: 0, ports: [] })
        })
        .catch(function (error) { setFlash('清空失败：' + (error && error.message ? error.message : error)) })
    }

    /* ---- 圆形按钮 ---- */
    var badge = e('span', {
      style: {
        position: 'absolute', top: '-4px', right: '-4px',
        minWidth: '18px', height: '18px', padding: '0 4px',
        borderRadius: '9px', background: 'var(--dsw-alias-state-error-primary)',
        color: '#fff', fontSize: '11px', lineHeight: '18px', fontWeight: 600,
        textAlign: 'center', boxShadow: '0 0 0 2px ' + C.surface,
      },
    }, badgeText(total))

    var button = e('button', {
      type: 'button',
      title: '端口活动（点开查看最近被操作的端口）',
      onClick: function () { setOpen(!open) },
      style: {
        position: 'relative', width: '46px', height: '46px', borderRadius: '50%',
        border: '1px solid ' + C.border2, background: C.layer,
        color: C.text, cursor: 'pointer', boxShadow: '0 6px 18px rgba(0,0,0,.18)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        transition: 'transform .12s ease, background .12s ease',
      },
    },
    e('span', { style: { fontSize: '18px', lineHeight: 1 } }, '⧉'),
    total > 0 ? badge : null)

    /* ---- 面板 ---- */
    var stateError = data && data.ok === false ? String(data.error || '宿主半不可用') : ''
    var rows = stateError
      ? e('div', { style: { padding: '14px 12px', color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', lineHeight: 1.5 } }, stateError)
      : ports.length === 0
      ? e('div', { style: { padding: '18px 12px', color: C.muted, fontSize: '12px', textAlign: 'center' } }, '还没有端口活动')
      : ports.map(function (one) {
        var key = one.id || one.url
        var active = busy === key
        return e('button', {
          key: key,
          type: 'button',
          onClick: function () { openPort(one) },
          title: (one.url || '') + '\n点击打开/聚焦窗口',
          style: {
            display: 'flex', alignItems: 'center', gap: '10px', width: '100%',
            padding: '8px 10px', margin: '0 0 4px 0', borderRadius: '8px',
            border: '1px solid transparent', background: 'transparent',
            color: C.text, textAlign: 'left', cursor: 'pointer',
          },
          onMouseEnter: function (event) { event.currentTarget.style.background = C.layer2 },
          onMouseLeave: function (event) { event.currentTarget.style.background = 'transparent' },
        },
        e('div', { style: { flex: '1 1 auto', minWidth: 0 } },
          e('div', {
            style: {
              fontSize: '13px', fontWeight: 500, whiteSpace: 'nowrap',
              overflow: 'hidden', textOverflow: 'ellipsis',
            },
          }, one.title || key),
          e('div', {
            style: {
              fontSize: '11px', color: C.muted, marginTop: '2px', whiteSpace: 'nowrap',
              overflow: 'hidden', textOverflow: 'ellipsis',
            },
          }, endpointLabel(one) + (one.lastAt ? ' · ' + timeLabel(one.lastAt) : ''))),
        e('span', {
          style: {
            flex: '0 0 auto', minWidth: '26px', padding: '1px 6px', borderRadius: '9px',
            background: C.layer2, color: active ? C.brand : C.text,
            fontSize: '11px', fontWeight: 600, textAlign: 'center',
          },
        }, active ? '…' : badgeText(one.count)))
      })

    var panel = open
      ? e('div', {
        style: {
          position: 'absolute', right: 0, bottom: '54px', width: '320px',
          maxHeight: '420px', display: 'flex', flexDirection: 'column',
          background: C.surface, color: C.text, border: '1px solid ' + C.border,
          borderRadius: '12px', boxShadow: '0 14px 40px rgba(0,0,0,.24)',
          overflow: 'hidden', pointerEvents: 'auto',
        },
      },
      e('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: '8px',
          padding: '10px 12px', borderBottom: '1px solid ' + C.border,
        },
      },
      e('span', { style: { fontSize: '13px', fontWeight: 600 } }, '端口活动'),
      e('span', {
        style: {
          fontSize: '11px', color: C.muted, padding: '1px 6px', borderRadius: '9px',
          background: C.layer2,
        },
      }, '共 ' + total + ' 次'),
      e('span', { style: { flex: '1 1 auto' } }),
      e('button', {
        type: 'button',
        onClick: clearCounts,
        style: {
          border: 'none', background: 'transparent', color: C.muted,
          fontSize: '11px', cursor: 'pointer', padding: '2px 4px',
        },
      }, '清空')),
      e('div', { style: { padding: '8px', overflowY: 'auto', flex: '1 1 auto' } }, rows),
      e('div', {
        style: {
          padding: '7px 12px', borderTop: '1px solid ' + C.border,
          fontSize: '11px', color: C.muted, minHeight: '14px',
        },
      }, flash || '点端口才开窗，不会自己弹'))
      : null

    return e('div', {
      style: {
        position: 'fixed', right: '20px', bottom: '58px',
        display: 'flex', flexDirection: 'column', alignItems: 'flex-end',
        pointerEvents: 'none', zIndex: 40,
      },
    },
    panel,
    e('div', { style: { pointerEvents: 'auto' } }, button))
  }

  module.exports = {
    name: 'portal-hud',
    inject: ['slots'],
    apply: function (ctx) {
      ctx.slots.inject(SLOT, function () {
        return ctx.slots.register({ name: SLOT, id: 'capyclaw-portal-hud', order: 90 }, Hud)
      })
    },
  }

  return module.exports
}})
