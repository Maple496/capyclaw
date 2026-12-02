/**
 * 极光皮肤（Aurora）的唯一数据源。
 *
 * 这里只放纯数据：包元信息、缺省配置、强度档位、两套配色 token。
 * 三种消费者共用同一份：
 *   - build/build.mjs 把 TOKENS / DEFAULTS / INTENSITY 注入浏览器半模板；
 *   - test/skin.test.mjs 校验 token 完整性、颜色格式与关键前景/背景对比度；
 *   - 文档引用 token 表时以这里为准。
 *
 * token 名与 DSH 主题运行时保持一致：值必须同时给 light / dark，
 * 只给一个会在用户切换明暗时失去可读性。
 */

/** 包与产品元信息（build 校验 package.json 与 locale 是否与这里一致）。 */
export const SKIN = {
  id: '@capyclaw/skin-aurora',
  pluginName: 'skin-aurora',
  version: '0.1.9',
  title: '极光皮肤',
  titleEn: 'Aurora skin',
  description: '深空青紫极光配色：半透明星云底色、青绿主色、靛蓝状态色；设置 → 通用里可随时开关或调整光晕强度。',
  descriptionEn: 'Deep-space aurora palette: a translucent nebula canvas, teal brand accents and indigo states. Toggle it or tune the glow from Settings → General.',
  localeNamespace: 'settings.skin-aurora',
  bootGlobal: '__DSH_SKIN_AURORA__',
  storage: {
    enabled: 'dsh-skin-aurora:enabled',
    intensity: 'dsh-skin-aurora:intensity',
  },
}

/** 首次安装（或未改过设置）时的缺省状态，可由宿主 config 覆盖。 */
export const DEFAULTS = {
  enabled: true,
  intensity: 1,
}

/** 光晕强度：数值越大，星云渐变越明显；设置行只暴露三档预设。 */
export const INTENSITY = {
  min: 0.4,
  max: 1.6,
  presets: {
    soft: 0.65,
    standard: 1,
    rich: 1.45,
  },
}

/**
 * 主题 token 覆盖层。
 *
 * 约定：
 * - `bg-base` 设为 transparent，让 body 上的星云渐变透上来；抬升面（layer-1/2/3）
 *   仍是实色，保证卡片、菜单和代码块的可读性；
 * - 颜色只用 6 位 hex 或 rgba()，便于测试脚本统一校验；
 * - 每个 token 都必须同时提供 light / dark。
 */
export const TOKENS = {
  /* ── 画布与表面 ─────────────────────────────────────────────── */
  '--dsw-alias-bg-base': { light: 'transparent', dark: 'transparent' },
  '--dsw-alias-bg-layer-1': { light: '#f8fbff', dark: '#0b1224' },
  '--dsw-alias-bg-layer-2': { light: '#eef4fb', dark: '#111a30' },
  '--dsw-alias-bg-layer-3': { light: '#e6eef8', dark: '#17223c' },
  '--dsw-alias-bg-overlay': { light: '#fdfeff', dark: '#0d1526' },
  '--dsw-alias-bg-module-platform': { light: '#eef4fb', dark: '#101a2f' },
  '--dsw-alias-bg-skeleton': { light: 'rgba(15, 40, 80, 0.05)', dark: 'rgba(230, 240, 255, 0.06)' },
  '--dsw-alias-bg-mask-1': { light: 'rgba(12, 28, 52, 0.28)', dark: 'rgba(2, 6, 18, 0.62)' },

  /* ── 边框：发丝线，靠明度而不是阴影分层 ─────────────────────── */
  '--dsw-alias-border-l1': { light: 'rgba(15, 45, 90, 0.06)', dark: 'rgba(148, 180, 255, 0.08)' },
  '--dsw-alias-border-l2': { light: 'rgba(15, 45, 90, 0.12)', dark: 'rgba(148, 180, 255, 0.14)' },
  '--dsw-alias-border-l2-darkmode-thin': { light: 'rgba(15, 45, 90, 0.09)', dark: 'rgba(148, 180, 255, 0.10)' },
  '--dsw-alias-border-l3': { light: 'rgba(15, 45, 90, 0.20)', dark: 'rgba(148, 180, 255, 0.22)' },
  '--dsw-alias-border-l4': { light: 'rgba(15, 45, 90, 0.30)', dark: 'rgba(148, 180, 255, 0.32)' },

  /* ── 文字层级 ───────────────────────────────────────────────── */
  '--dsw-alias-label-primary': { light: '#0b1a2e', dark: '#e8eefc' },
  '--dsw-alias-label-primary-dimmed': { light: '#16263d', dark: '#d3dcf2' },
  '--dsw-alias-label-primary-foreground': { light: '#f8fbff', dark: '#0b1224' },
  '--dsw-alias-label-primary-inverted': { light: '#f8fbff', dark: '#0b1224' },
  '--dsw-alias-label-primary-bluish': { light: '#123a56', dark: '#dbe7ff' },
  '--dsw-alias-label-secondary': { light: '#3f5573', dark: '#a9b7d6' },
  '--dsw-alias-label-tertiary': { light: '#607694', dark: '#7f8db0' },
  '--dsw-alias-label-caption': { light: '#8296b0', dark: '#66739a' },
  '--dsw-alias-label-dimmed': { light: '#dbe6f2', dark: '#2a3552' },
  '--dsw-alias-label-document-preview': { light: '#3f5573', dark: '#a9b7d6' },

  /* ── 品牌：白昼是深青，夜晚是极光青 ─────────────────────────── */
  '--dsw-alias-brand-primary': { light: '#0f766e', dark: '#5eead4' },
  '--dsw-alias-brand-primary-invert': { light: '#f0fdfa', dark: '#062a2a' },
  '--dsw-alias-brand-primary-new-colorprimary-new-color': { light: '#0f766e', dark: '#5eead4' },
  '--dsw-alias-brand-text': { light: '#0b5f59', dark: '#9ff5e6' },

  /* ── 按钮 ───────────────────────────────────────────────────── */
  '--dsw-alias-button-primary-fill': { light: '#0f766e', dark: '#2dd4bf' },
  '--dsw-alias-button-primary-hover': { light: '#115e59', dark: '#5eead4' },
  '--dsw-alias-button-primary-dimmed': { light: '#d7efe9', dark: '#123c3a' },
  '--dsw-alias-button-contrast-fill': { light: '#0f766e', dark: '#5eead4' },
  '--dsw-alias-button-elevated-fill': { light: '#ffffff', dark: '#16213a' },
  '--dsw-alias-button-floating-fill': { light: '#ffffff', dark: '#121c33' },
  '--dsw-alias-button-floating-hover': { light: '#eef5fb', dark: '#1a2745' },
  '--dsw-alias-button-ghost-active-fill': { light: '#e6f0f9', dark: '#1a2745' },
  '--dsw-alias-button-ghost-active-hover': { light: '#edf5fc', dark: '#223154' },
  '--dsw-alias-button-ghost-active-border': { light: '#b9cde2', dark: '#2f4570' },
  '--dsw-alias-button-info-fill': { light: '#4f46e5', dark: '#6366f1' },
  '--dsw-alias-button-info-hover': { light: '#4338ca', dark: '#818cf8' },
  '--dsw-alias-button-tool-bar-fill': { light: 'rgba(15, 118, 110, 0.06)', dark: 'rgba(94, 234, 212, 0.06)' },
  '--dsw-alias-button-tool-bar-fill-invisible': { light: 'rgba(15, 118, 110, 0)', dark: 'rgba(94, 234, 212, 0)' },
  '--dsw-alias-button-tool-bar-hover': { light: 'rgba(15, 118, 110, 0.10)', dark: 'rgba(94, 234, 212, 0.12)' },

  /* ── 交互态 ─────────────────────────────────────────────────── */
  '--dsw-alias-interactive-bg-hover': { light: 'rgba(15, 118, 110, 0.07)', dark: 'rgba(94, 234, 212, 0.08)' },
  '--dsw-alias-interactive-bg-hover-solid': { light: '#e8f2f9', dark: '#16213a' },
  '--dsw-alias-interactive-bg-active': { light: 'rgba(15, 118, 110, 0.12)', dark: 'rgba(94, 234, 212, 0.14)' },
  '--dsw-alias-interactive-bg-hover-accent': { light: 'rgba(15, 118, 110, 0.12)', dark: 'rgba(94, 234, 212, 0.14)' },
  '--dsw-alias-interactive-bg-hover-danger': { light: 'rgba(185, 28, 28, 0.08)', dark: 'rgba(248, 113, 113, 0.16)' },

  /* ── 状态色：成功青、错误珊瑚、警告琥珀、完成紫 ─────────────── */
  '--dsw-alias-state-business-primary': { light: '#0f766e', dark: '#5eead4' },
  '--dsw-alias-state-business-tertiary': { light: '#d8f1ec', dark: '#123c3a' },
  '--dsw-alias-state-idle-primary': { light: '#b9cde2', dark: '#3a4a6b' },
  '--dsw-alias-state-success-primary': { light: '#047857', dark: '#6ee7b7' },
  '--dsw-alias-state-success-secondary': { light: '#5aa88f', dark: '#34d399' },
  '--dsw-alias-state-success-tertiary': { light: '#e2f4ec', dark: '#10362c' },
  '--dsw-alias-state-error-primary': { light: '#b91c1c', dark: '#fca5a5' },
  '--dsw-alias-state-error-secondary': { light: '#d98a8a', dark: '#f87171' },
  '--dsw-alias-state-warn-primary': { light: '#a16207', dark: '#fcd34d' },
  '--dsw-alias-state-warn-secondary': { light: '#c39a4a', dark: '#fbbf24' },
  '--dsw-alias-state-warn-label': { light: '#8a5a0a', dark: '#fcd34d' },
  '--dsw-alias-state-warn-tertiary': { light: '#fbf1d9', dark: '#3a2f12' },
  '--dsw-alias-state-done-primary': { light: '#6d28d9', dark: '#c4b5fd' },
  '--dsw-alias-link': { light: '#1d4ed8', dark: '#7dd3fc' },

  /* ── Markdown / 代码块 ─────────────────────────────────────── */
  '--dsw-alias-markdown-code-block': { light: '#eef4fb', dark: '#0a1120' },
  '--dsw-alias-markdown-code-block-banner': { light: '#f5f9fd', dark: '#0d1626' },
  '--dsw-alias-markdown-code-segment-selected': { light: '#ffffff', dark: '#16213a' },
  '--dsw-alias-markdown-code-segment-unselected': { light: '#eaf1f9', dark: '#0a1120' },
  '--dsw-alias-markdown-inline-code': { light: '#edf4fa', dark: '#141f36' },
  '--dsw-alias-markdown-tag': { light: '#e8f1f9', dark: '#16213a' },
  '--dsw-alias-markdown-citation': { light: '#eef4fb', dark: '#101a2f' },
  '--dsw-alias-markdown-placeholder': { light: '#e2ebf5', dark: '#0f1830' },

  /* ── 框架外壳：侧栏、菜单、滚动条、气泡 ─────────────────────── */
  '--dsw-specific-sidebar-fill': { light: 'rgba(238, 246, 253, 0.78)', dark: 'rgba(9, 15, 30, 0.78)' },
  '--dsw-specific-sidebar-nav-item-active': { light: '#e4eef9', dark: '#17233d' },
  '--dsw-specific-sidebar-nav-item-active-accent': { light: '#d8f1ec', dark: 'rgba(94, 234, 212, 0.14)' },
  '--dsw-menu-surface-fill': { light: 'rgba(252, 254, 255, 0.92)', dark: 'rgba(13, 21, 38, 0.92)' },
  '--dsw-alias-menu-group-header-fill': { light: 'rgba(252, 254, 255, 0.96)', dark: 'rgba(13, 21, 38, 0.96)' },
  '--dsw-alias-menu-icon': { light: '#3f5573', dark: '#a9b7d6' },
  '--dsw-alias-scrollbar-bg-l1': { light: '#d6e2ef', dark: '#24314e' },
  '--dsw-alias-scrollbar-bg-l2': { light: '#c9d8e9', dark: '#2c3b5c' },
  '--dsw-alias-scrollbar-hover-l1': { light: '#bfd1e5', dark: '#32436a' },
  '--dsw-alias-scrollbar-hover-l2': { light: '#b3c8df', dark: '#3b4e78' },
  '--dsw-alias-tooltip-bg': { light: '#0b1a2e', dark: '#101a2e' },
  '--dsw-alias-tooltip-key-bg': { light: '#243d5c', dark: '#1c2a48' },
  '--dsw-alias-toast-bg': { light: '#0b1a2e', dark: '#101a2e' },
  '--dsw-alias-toast-label': { light: '#f8fbff', dark: '#e8eefc' },
  '--dsw-alias-switch-thumb': { light: '#ffffff', dark: '#e8eefc' },
  '--dsw-alias-turn-trigger-bg': { light: '#eef4fb', dark: '#101a2f' },
  '--dsw-alias-turn-trigger-bg-hover': { light: 'rgba(15, 118, 110, 0.06)', dark: 'rgba(94, 234, 212, 0.08)' },
  '--dsw-alias-settings-card-fill': { light: '#eef4fb', dark: '#111a30' },
  '--dsw-alias-settings-card-stroke': { light: 'rgba(15, 45, 90, 0.22)', dark: 'rgba(148, 180, 255, 0.20)' },
}
