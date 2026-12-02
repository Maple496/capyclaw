/* 由 build/build.mjs 生成，勿手改。源：src/client.template.js + src/skin.mjs */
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

    var TOKENS = {
  "--dsw-alias-bg-base": {
    "light": "transparent",
    "dark": "transparent"
  },
  "--dsw-alias-bg-layer-1": {
    "light": "#f8fbff",
    "dark": "#0b1224"
  },
  "--dsw-alias-bg-layer-2": {
    "light": "#eef4fb",
    "dark": "#111a30"
  },
  "--dsw-alias-bg-layer-3": {
    "light": "#e6eef8",
    "dark": "#17223c"
  },
  "--dsw-alias-bg-overlay": {
    "light": "#fdfeff",
    "dark": "#0d1526"
  },
  "--dsw-alias-bg-module-platform": {
    "light": "#eef4fb",
    "dark": "#101a2f"
  },
  "--dsw-alias-bg-skeleton": {
    "light": "rgba(15, 40, 80, 0.05)",
    "dark": "rgba(230, 240, 255, 0.06)"
  },
  "--dsw-alias-bg-mask-1": {
    "light": "rgba(12, 28, 52, 0.28)",
    "dark": "rgba(2, 6, 18, 0.62)"
  },
  "--dsw-alias-border-l1": {
    "light": "rgba(15, 45, 90, 0.06)",
    "dark": "rgba(148, 180, 255, 0.08)"
  },
  "--dsw-alias-border-l2": {
    "light": "rgba(15, 45, 90, 0.12)",
    "dark": "rgba(148, 180, 255, 0.14)"
  },
  "--dsw-alias-border-l2-darkmode-thin": {
    "light": "rgba(15, 45, 90, 0.09)",
    "dark": "rgba(148, 180, 255, 0.10)"
  },
  "--dsw-alias-border-l3": {
    "light": "rgba(15, 45, 90, 0.20)",
    "dark": "rgba(148, 180, 255, 0.22)"
  },
  "--dsw-alias-border-l4": {
    "light": "rgba(15, 45, 90, 0.30)",
    "dark": "rgba(148, 180, 255, 0.32)"
  },
  "--dsw-alias-label-primary": {
    "light": "#0b1a2e",
    "dark": "#e8eefc"
  },
  "--dsw-alias-label-primary-dimmed": {
    "light": "#16263d",
    "dark": "#d3dcf2"
  },
  "--dsw-alias-label-primary-foreground": {
    "light": "#f8fbff",
    "dark": "#0b1224"
  },
  "--dsw-alias-label-primary-inverted": {
    "light": "#f8fbff",
    "dark": "#0b1224"
  },
  "--dsw-alias-label-primary-bluish": {
    "light": "#123a56",
    "dark": "#dbe7ff"
  },
  "--dsw-alias-label-secondary": {
    "light": "#3f5573",
    "dark": "#a9b7d6"
  },
  "--dsw-alias-label-tertiary": {
    "light": "#607694",
    "dark": "#7f8db0"
  },
  "--dsw-alias-label-caption": {
    "light": "#8296b0",
    "dark": "#66739a"
  },
  "--dsw-alias-label-dimmed": {
    "light": "#dbe6f2",
    "dark": "#2a3552"
  },
  "--dsw-alias-label-document-preview": {
    "light": "#3f5573",
    "dark": "#a9b7d6"
  },
  "--dsw-alias-brand-primary": {
    "light": "#0f766e",
    "dark": "#5eead4"
  },
  "--dsw-alias-brand-primary-invert": {
    "light": "#f0fdfa",
    "dark": "#062a2a"
  },
  "--dsw-alias-brand-primary-new-colorprimary-new-color": {
    "light": "#0f766e",
    "dark": "#5eead4"
  },
  "--dsw-alias-brand-text": {
    "light": "#0b5f59",
    "dark": "#9ff5e6"
  },
  "--dsw-alias-button-primary-fill": {
    "light": "#0f766e",
    "dark": "#2dd4bf"
  },
  "--dsw-alias-button-primary-hover": {
    "light": "#115e59",
    "dark": "#5eead4"
  },
  "--dsw-alias-button-primary-dimmed": {
    "light": "#d7efe9",
    "dark": "#123c3a"
  },
  "--dsw-alias-button-contrast-fill": {
    "light": "#0f766e",
    "dark": "#5eead4"
  },
  "--dsw-alias-button-elevated-fill": {
    "light": "#ffffff",
    "dark": "#16213a"
  },
  "--dsw-alias-button-floating-fill": {
    "light": "#ffffff",
    "dark": "#121c33"
  },
  "--dsw-alias-button-floating-hover": {
    "light": "#eef5fb",
    "dark": "#1a2745"
  },
  "--dsw-alias-button-ghost-active-fill": {
    "light": "#e6f0f9",
    "dark": "#1a2745"
  },
  "--dsw-alias-button-ghost-active-hover": {
    "light": "#edf5fc",
    "dark": "#223154"
  },
  "--dsw-alias-button-ghost-active-border": {
    "light": "#b9cde2",
    "dark": "#2f4570"
  },
  "--dsw-alias-button-info-fill": {
    "light": "#4f46e5",
    "dark": "#6366f1"
  },
  "--dsw-alias-button-info-hover": {
    "light": "#4338ca",
    "dark": "#818cf8"
  },
  "--dsw-alias-button-tool-bar-fill": {
    "light": "rgba(15, 118, 110, 0.06)",
    "dark": "rgba(94, 234, 212, 0.06)"
  },
  "--dsw-alias-button-tool-bar-fill-invisible": {
    "light": "rgba(15, 118, 110, 0)",
    "dark": "rgba(94, 234, 212, 0)"
  },
  "--dsw-alias-button-tool-bar-hover": {
    "light": "rgba(15, 118, 110, 0.10)",
    "dark": "rgba(94, 234, 212, 0.12)"
  },
  "--dsw-alias-interactive-bg-hover": {
    "light": "rgba(15, 118, 110, 0.07)",
    "dark": "rgba(94, 234, 212, 0.08)"
  },
  "--dsw-alias-interactive-bg-hover-solid": {
    "light": "#e8f2f9",
    "dark": "#16213a"
  },
  "--dsw-alias-interactive-bg-active": {
    "light": "rgba(15, 118, 110, 0.12)",
    "dark": "rgba(94, 234, 212, 0.14)"
  },
  "--dsw-alias-interactive-bg-hover-accent": {
    "light": "rgba(15, 118, 110, 0.12)",
    "dark": "rgba(94, 234, 212, 0.14)"
  },
  "--dsw-alias-interactive-bg-hover-danger": {
    "light": "rgba(185, 28, 28, 0.08)",
    "dark": "rgba(248, 113, 113, 0.16)"
  },
  "--dsw-alias-state-business-primary": {
    "light": "#0f766e",
    "dark": "#5eead4"
  },
  "--dsw-alias-state-business-tertiary": {
    "light": "#d8f1ec",
    "dark": "#123c3a"
  },
  "--dsw-alias-state-idle-primary": {
    "light": "#b9cde2",
    "dark": "#3a4a6b"
  },
  "--dsw-alias-state-success-primary": {
    "light": "#047857",
    "dark": "#6ee7b7"
  },
  "--dsw-alias-state-success-secondary": {
    "light": "#5aa88f",
    "dark": "#34d399"
  },
  "--dsw-alias-state-success-tertiary": {
    "light": "#e2f4ec",
    "dark": "#10362c"
  },
  "--dsw-alias-state-error-primary": {
    "light": "#b91c1c",
    "dark": "#fca5a5"
  },
  "--dsw-alias-state-error-secondary": {
    "light": "#d98a8a",
    "dark": "#f87171"
  },
  "--dsw-alias-state-warn-primary": {
    "light": "#a16207",
    "dark": "#fcd34d"
  },
  "--dsw-alias-state-warn-secondary": {
    "light": "#c39a4a",
    "dark": "#fbbf24"
  },
  "--dsw-alias-state-warn-label": {
    "light": "#8a5a0a",
    "dark": "#fcd34d"
  },
  "--dsw-alias-state-warn-tertiary": {
    "light": "#fbf1d9",
    "dark": "#3a2f12"
  },
  "--dsw-alias-state-done-primary": {
    "light": "#6d28d9",
    "dark": "#c4b5fd"
  },
  "--dsw-alias-link": {
    "light": "#1d4ed8",
    "dark": "#7dd3fc"
  },
  "--dsw-alias-markdown-code-block": {
    "light": "#eef4fb",
    "dark": "#0a1120"
  },
  "--dsw-alias-markdown-code-block-banner": {
    "light": "#f5f9fd",
    "dark": "#0d1626"
  },
  "--dsw-alias-markdown-code-segment-selected": {
    "light": "#ffffff",
    "dark": "#16213a"
  },
  "--dsw-alias-markdown-code-segment-unselected": {
    "light": "#eaf1f9",
    "dark": "#0a1120"
  },
  "--dsw-alias-markdown-inline-code": {
    "light": "#edf4fa",
    "dark": "#141f36"
  },
  "--dsw-alias-markdown-tag": {
    "light": "#e8f1f9",
    "dark": "#16213a"
  },
  "--dsw-alias-markdown-citation": {
    "light": "#eef4fb",
    "dark": "#101a2f"
  },
  "--dsw-alias-markdown-placeholder": {
    "light": "#e2ebf5",
    "dark": "#0f1830"
  },
  "--dsw-specific-sidebar-fill": {
    "light": "rgba(238, 246, 253, 0.78)",
    "dark": "rgba(9, 15, 30, 0.78)"
  },
  "--dsw-specific-sidebar-nav-item-active": {
    "light": "#e4eef9",
    "dark": "#17233d"
  },
  "--dsw-specific-sidebar-nav-item-active-accent": {
    "light": "#d8f1ec",
    "dark": "rgba(94, 234, 212, 0.14)"
  },
  "--dsw-menu-surface-fill": {
    "light": "rgba(252, 254, 255, 0.92)",
    "dark": "rgba(13, 21, 38, 0.92)"
  },
  "--dsw-alias-menu-group-header-fill": {
    "light": "rgba(252, 254, 255, 0.96)",
    "dark": "rgba(13, 21, 38, 0.96)"
  },
  "--dsw-alias-menu-icon": {
    "light": "#3f5573",
    "dark": "#a9b7d6"
  },
  "--dsw-alias-scrollbar-bg-l1": {
    "light": "#d6e2ef",
    "dark": "#24314e"
  },
  "--dsw-alias-scrollbar-bg-l2": {
    "light": "#c9d8e9",
    "dark": "#2c3b5c"
  },
  "--dsw-alias-scrollbar-hover-l1": {
    "light": "#bfd1e5",
    "dark": "#32436a"
  },
  "--dsw-alias-scrollbar-hover-l2": {
    "light": "#b3c8df",
    "dark": "#3b4e78"
  },
  "--dsw-alias-tooltip-bg": {
    "light": "#0b1a2e",
    "dark": "#101a2e"
  },
  "--dsw-alias-tooltip-key-bg": {
    "light": "#243d5c",
    "dark": "#1c2a48"
  },
  "--dsw-alias-toast-bg": {
    "light": "#0b1a2e",
    "dark": "#101a2e"
  },
  "--dsw-alias-toast-label": {
    "light": "#f8fbff",
    "dark": "#e8eefc"
  },
  "--dsw-alias-switch-thumb": {
    "light": "#ffffff",
    "dark": "#e8eefc"
  },
  "--dsw-alias-turn-trigger-bg": {
    "light": "#eef4fb",
    "dark": "#101a2f"
  },
  "--dsw-alias-turn-trigger-bg-hover": {
    "light": "rgba(15, 118, 110, 0.06)",
    "dark": "rgba(94, 234, 212, 0.08)"
  },
  "--dsw-alias-settings-card-fill": {
    "light": "#eef4fb",
    "dark": "#111a30"
  },
  "--dsw-alias-settings-card-stroke": {
    "light": "rgba(15, 45, 90, 0.22)",
    "dark": "rgba(148, 180, 255, 0.20)"
  }
}
    var DEFAULTS = {"enabled":true,"intensity":1}
    var INTENSITY = {"min":0.4,"max":1.6,"presets":{"soft":0.65,"standard":1,"rich":1.45}}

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
