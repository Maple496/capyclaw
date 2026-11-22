/** 编辑器轻量 UI：状态点与临时提示，不暴露内部连接状态。 */
export function createUi({ root = document } = {}) {
  let timer = null
  const find = (selector) => root.querySelector(selector)
  return {
    note(message) {
      const element = find('[data-note]')
      if (!element) return
      element.textContent = message || ''
      clearTimeout(timer)
      if (message && !/失败|错误|未连接|未就绪|不能/.test(message)) {
        timer = setTimeout(() => {
          if (element.textContent === message) element.textContent = ''
        }, 4000)
      }
    },
    badge(text, kind) {
      const element = find('[data-badge]')
      if (!element) return
      element.textContent = text || ''
      element.dataset.kind = kind || ''
    },
    /* 空态：这个会话还没有稿子时盖住空白画布，说清楚「空的是真的空」，
     * 免得用户把编辑器自带的示例页当成自己的内容。
     * 显隐用行内 style 兜底：光靠 hidden 属性会被 `[data-empty] { display: grid }`
     * 盖掉（作者样式赢得过 UA 的 `[hidden]`），遮罩会一直挂在画布上。 */
    emptyState(show) {
      const element = find('[data-empty]')
      if (!element) return
      if (show) {
        element.removeAttribute('hidden')
        element.style.display = 'grid'
      } else {
        element.setAttribute('hidden', '')
        element.style.display = 'none'
      }
    },
  }
}
