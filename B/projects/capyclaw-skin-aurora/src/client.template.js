/**
 * @capyclaw/skin-aurora · 浏览器半（构建输入）
 *
 * 装载协议与 DSH 其它客户端插件一致：window.__ModuleLoader__.load({ id, factory })。
 * 皮肤由三部分组成，全部在 apply 里注册、可完整卸载：
 *
 * 1. 主题 token 覆盖层 —— 只走 theme.overrideTokens，不碰任何组件内部样式；
 * 2. 星云底色 —— 一段只在 html[data-skin-aurora="on"] 下生效的样式表；
 * 3. 设置行 —— 设置 → 通用里的开关 + 三档光晕强度。
 *
 * 用户开关与强度存在 localStorage；缺省值由宿主 config 经
 * __DSH_SKIN_AURORA__ 注入（见 src/index.js 的 clientPanel.bootGlobals）。
 *
 * 构建时 build/build.mjs 会把下面三个占位符替换成 src/skin.mjs 的真值，
 * 保证配色、缺省值与强度档位只有一份定义。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/skin-aurora',
  factory: function (require) {
    var React = require('react')
    var h = React.createElement

    var PACKAGE_ID = '@capyclaw/skin-aurora'
    var NAMESPACE = 'settings.skin-aurora'
    var ATTRIBUTE = 'data-skin-aurora'
    var KEY_ENABLED = 'dsh-skin-aurora:enabled'
    var KEY_INTENSITY = 'dsh-skin-aurora:intensity'
    var LEVELS = ['soft', 'standard', 'rich']

    var TOKENS = __SKIN_TOKENS__
    var DEFAULTS = __SKIN_DEFAULTS__
    var INTENSITY = __SKIN_INTENSITY__

    /** 宿主开机注入的部署缺省值；没有注入时退回 DEFAULTS。 */
    var BOOT = (typeof globalThis !== 'undefined' && globalThis.__DSH_SKIN_AURORA__) || {}

    var DICTS = {
      zh: {
        title: '极光皮肤',
        description: '深空青紫极光：半透明星云底色、青绿主色与靛蓝状态色。关闭后立刻恢复默认配色。',
        on: '已启用',
        off: '已关闭',
        toggleOn: '关闭极光皮肤',
        toggleOff: '开启极光皮肤',
        intensity: '光晕强度',
        soft: '柔',
        standard: '标准',
        rich: '浓',
      },
      en: {
        title: 'Aurora skin',
        description: 'Deep-space aurora: a translucent nebula canvas with teal brand accents and indigo states. Turning it off restores the default palette immediately.',
        on: 'On',
        off: 'Off',
        toggleOn: 'Turn the Aurora skin off',
        toggleOff: 'Turn the Aurora skin on',
        intensity: 'Glow intensity',
        soft: 'Soft',
        standard: 'Standard',
        rich: 'Rich',
      },
    }

    /**
     * 只在开启时生效的样式表。
     *
     * 星云画在 body 上并 fixed 固定：滚动内容不会带着光斑一起跑。
     * bg-base 被 token 覆盖层设为 transparent，于是抬升面之下的区域就能看到它。
     * 三个 --ska-* 百分比由 apply 按强度写入 html 内联样式。
     */
    var CSS = [
      /* 外壳底色与星云 */
      'html[' + ATTRIBUTE + '="on"]{background-color:var(--dsw-alias-bg-layer-1);}',
      'html[' + ATTRIBUTE + '="on"] body{',
      'background-color:var(--dsw-alias-bg-layer-1)!important;',
      'background-image:',
      'radial-gradient(1100px 760px at 8% -12%,color-mix(in srgb,var(--dsw-alias-brand-primary) var(--ska-a,18%),transparent),transparent 62%),',
      'radial-gradient(980px 700px at 98% -2%,color-mix(in srgb,var(--dsw-alias-link) var(--ska-b,13%),transparent),transparent 60%),',
      'radial-gradient(720px 560px at 50% 112%,color-mix(in srgb,var(--dsw-alias-state-done-primary) var(--ska-c,8%),transparent),transparent 64%)!important;',
      'background-attachment:fixed!important;',
      'background-repeat:no-repeat!important;',
      '}',
      'html[' + ATTRIBUTE + '="on"] ::selection{',
      'background:color-mix(in srgb,var(--dsw-alias-brand-primary) 32%,transparent);',
      'color:var(--dsw-alias-label-primary);',
      '}',

      /* 设置行 */
      '.ska-row{display:flex;align-items:center;gap:16px;padding:16px 0;box-sizing:border-box;',
      'border-bottom:.5px solid var(--dsw-alias-border-l2);flex-wrap:wrap;}',
      '.ska-rowText{display:flex;flex-direction:column;gap:4px;flex:1 1 220px;min-width:0;}',
      '.ska-title{color:var(--dsw-alias-label-primary);font-size:14px;line-height:22px;}',
      '.ska-desc{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;}',
      '.ska-controls{display:flex;align-items:center;gap:12px;flex:none;margin-left:auto;}',
      '.ska-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:999px;',
      'border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);}',
      '.ska-segBtn{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);',
      'font:inherit;font-size:12px;line-height:18px;padding:2px 10px;border-radius:999px;cursor:pointer;',
      'transition:background .15s ease,color .15s ease;}',
      '.ska-segBtn:hover{background:var(--dsw-alias-interactive-bg-hover-solid);}',
      '.ska-segBtn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px;}',
      '.ska-segBtn[aria-pressed="true"]{background:var(--dsw-alias-brand-primary);',
      'color:var(--dsw-alias-label-primary-inverted);}',
      '.ska-state{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;}',
      '.ska-switch{position:relative;flex:none;width:36px;height:20px;padding:0;cursor:pointer;',
      'border:.5px solid var(--dsw-alias-border-l3);border-radius:999px;background:var(--dsw-alias-bg-layer-2);',
      'transition:background .2s ease,border-color .2s ease;}',
      '.ska-switch:hover{background:var(--dsw-alias-interactive-bg-hover-solid);}',
      '.ska-switch:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px;}',
      '.ska-switchOn,.ska-switchOn:hover{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);}',
      '.ska-thumb{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;',
      'background:var(--dsw-alias-switch-thumb);transition:transform .2s ease;}',
      '.ska-switchOn .ska-thumb{transform:translateX(16px);}',
      '@media (prefers-reduced-motion:reduce){.ska-segBtn,.ska-switch,.ska-thumb{transition:none;}}',
    ].join('')

    function clamp(value, min, max, fallback) {
      var number = Number(value)
      if (!Number.isFinite(number)) return fallback
      return Math.min(max, Math.max(min, number))
    }

    function readEnabled(fallback) {
      try {
        var raw = window.localStorage.getItem(KEY_ENABLED)
        if (raw === '1') return true
        if (raw === '0') return false
      } catch (error) { /* localStorage 被禁用时按缺省值运行 */ }
      return fallback
    }

    function readIntensity(fallback) {
      try {
        var raw = window.localStorage.getItem(KEY_INTENSITY)
        if (raw !== null) return clamp(raw, INTENSITY.min, INTENSITY.max, fallback)
      } catch (error) { /* 同上 */ }
      return fallback
    }

    function write(key, value) {
      try {
        window.localStorage.setItem(key, String(value))
      } catch (error) { /* 设置只在本次会话生效 */ }
    }

    /** 数值 → 最近的预设档位名。 */
    function levelOf(intensity) {
      var best = LEVELS[0]
      var distance = Infinity
      for (var i = 0; i < LEVELS.length; i += 1) {
        var value = INTENSITY.presets[LEVELS[i]]
        var current = Math.abs(value - intensity)
        if (current < distance) {
          distance = current
          best = LEVELS[i]
        }
      }
      return best
    }

    var bootEnabled = BOOT.enabled === undefined ? DEFAULTS.enabled : BOOT.enabled !== false
    var bootIntensity = clamp(BOOT.intensity, INTENSITY.min, INTENSITY.max, DEFAULTS.intensity)

    /** 跨组件与插件生命周期共享的状态；设置行每次打开都会重新挂载。 */
    var state = {
      enabled: readEnabled(bootEnabled),
      intensity: readIntensity(bootIntensity),
    }

    /** 由 apply 安装：切换开关、调整强度时重画皮肤。 */
    var setSkin = function () {}

    /** 活跃 palette 挂载的 setter registry（重复挂载保护）：每份 apply 装自己的
     *  setter；卸载时移除自己并交接给幸存者，最后一份离开才完全还原现场。
     *  否则先卸载的一份会把 setSkin 清成 noop、并摘掉另一份仍需要的属性/令牌层。 */
    var paletteSetters = []

    function AuroraRow(props) {
      var translate = props && typeof props.t === 'function' ? props.t : function (key) {
        return (DICTS.zh && DICTS.zh[key]) || key
      }
      var [enabled, setEnabled] = React.useState(state.enabled)
      var [intensity, setIntensity] = React.useState(state.intensity)
      var active = levelOf(intensity)

      function flip() {
        state.enabled = !state.enabled
        write(KEY_ENABLED, state.enabled ? '1' : '0')
        setSkin(state.enabled, state.intensity)
        setEnabled(state.enabled)
      }

      function choose(level) {
        state.intensity = INTENSITY.presets[level]
        write(KEY_INTENSITY, state.intensity)
        setSkin(state.enabled, state.intensity)
        setIntensity(state.intensity)
      }

      return h('div', { className: 'ska-row' },
        h('div', { className: 'ska-rowText' },
          h('div', { className: 'ska-title' }, translate('title')),
          h('div', { className: 'ska-desc' }, translate('description')),
        ),
        h('div', { className: 'ska-controls' },
          h('div', {
            className: 'ska-seg',
            role: 'group',
            'aria-label': translate('intensity'),
          }, LEVELS.map(function (level) {
            return h('button', {
              key: level,
              type: 'button',
              className: 'ska-segBtn',
              'aria-pressed': active === level,
              onClick: function () { choose(level) },
            }, translate(level))
          })),
          h('span', { className: 'ska-state' }, enabled ? translate('on') : translate('off')),
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': enabled,
            'aria-label': enabled ? translate('toggleOn') : translate('toggleOff'),
            className: enabled ? 'ska-switch ska-switchOn' : 'ska-switch',
            onClick: flip,
          }, h('span', { className: 'ska-thumb' })),
        ),
      )
    }

    return {
      name: 'skin-aurora',
      inject: ['theme', 'locale', 'slots'],
      apply: function (ctx) {
        var theme = ctx.get('theme')
        var locale = ctx.get('locale')
        var slots = ctx.get('slots')
        if (theme === undefined || slots === undefined) {
          console.error('[skin-aurora] 主题或插槽服务不可用，皮肤未安装')
          return
        }

        ctx.effect(function () {
          var tag = document.createElement('style')
          tag.dataset.plugin = PACKAGE_ID
          tag.dataset.pluginCss = PACKAGE_ID + '/skin'
          tag.textContent = CSS
          document.head.appendChild(tag)
          return function () { tag.remove() }
        }, 'skin-aurora: stylesheet')

        ctx.effect(function () {
          var root = document.documentElement
          var disposeLayer = null

          function applyIntensity() {
            var scale = INTENSITY.presets[levelOf(state.intensity)] || 1
            root.style.setProperty('--ska-a', Math.round(18 * scale) + '%')
            root.style.setProperty('--ska-b', Math.round(13 * scale) + '%')
            root.style.setProperty('--ska-c', Math.round(8 * scale) + '%')
          }

          function paint() {
            if (disposeLayer !== null) {
              disposeLayer()
              disposeLayer = null
            }
            if (state.enabled) {
              root.setAttribute(ATTRIBUTE, 'on')
              disposeLayer = theme.overrideTokens(PACKAGE_ID, TOKENS)
            } else {
              root.removeAttribute(ATTRIBUTE)
            }
            applyIntensity()
          }

          var mySetSkin = function (enabled, intensity) {
            state.enabled = enabled === true
            if (intensity !== undefined) {
              state.intensity = clamp(intensity, INTENSITY.min, INTENSITY.max, state.intensity)
            }
            paint()
          }
          paletteSetters.push(mySetSkin)
          setSkin = mySetSkin
          paint()

          return function () {
            var i = paletteSetters.indexOf(mySetSkin)
            if (i < 0) return   // 幂等：同一份 cleanup 不重复执行
            paletteSetters.splice(i, 1)
            setSkin = paletteSetters.length > 0
              ? paletteSetters[paletteSetters.length - 1]
              : function () {}
            if (disposeLayer !== null) {
              disposeLayer()
              disposeLayer = null
            }
            if (paletteSetters.length === 0) {
              root.removeAttribute(ATTRIBUTE)
              root.style.removeProperty('--ska-a')
              root.style.removeProperty('--ska-b')
              root.style.removeProperty('--ska-c')
            } else {
              // 仍有别的挂载活跃：用幸存 setter 重断言皮肤（宿主 overrideTokens
              // 按 PACKAGE_ID 键控，dispose 本份层可能摘掉了共享令牌层）。
              setSkin(state.enabled, state.intensity)
            }
          }
        }, 'skin-aurora: palette layer')

        ctx.effect(function () {
          if (locale === undefined) return
          var disposers = Object.keys(DICTS).map(function (id) {
            return locale.register(NAMESPACE, id, DICTS[id])
          })
          return function () {
            for (var i = 0; i < disposers.length; i += 1) disposers[i]()
          }
        }, 'skin-aurora: dictionaries')

        slots.inject('settings.general.item', function () {
          return slots.register({
            name: 'settings.general.item',
            id: 'skin-aurora',
            order: 13,
            locale: NAMESPACE,
          }, AuroraRow)
        })
      },
    }
  },
})
