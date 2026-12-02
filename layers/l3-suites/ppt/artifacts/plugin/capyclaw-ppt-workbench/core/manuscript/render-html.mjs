/**
 * deck → 自包含 HTML（1000×562.5 画布，等比缩放）。
 * 只覆盖引擎当前会产出元素类型（text / shape），其余类型给占位框并标注，
 * 不装作渲染成功——渲染不出来必须看得见。
 */

const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d)

function renderElement(el) {
  const box = `left:${num(el.left)}px;top:${num(el.top)}px;width:${num(el.width)}px;height:${num(el.height)}px;`
  const rot = el.rotate ? `transform:rotate(${num(el.rotate)}deg);` : ''
  if (el.type === 'text') {
    /* content 已经是引擎产出的 HTML（textEl 内部对用户文本做过 escapeHtml），
     * 这里必须原样注入；再转义一次就会把 <p style=...> 当字面量显示出来。 */
    return `<div class="el el-text" data-id="${esc(el.id)}" style="${box}${rot}">${el.content || ''}</div>`
  }
  if (el.type === 'shape') {
    const vb = Array.isArray(el.viewBox) && el.viewBox.length === 2 ? el.viewBox : [200, 200]
    const fill = esc(el.fill || 'transparent')
    const path = esc(el.path || 'M 0 0 L 200 0 L 200 200 L 0 200 Z')
    return `<div class="el el-shape" data-id="${esc(el.id)}" style="${box}${rot}">` +
      `<svg viewBox="0 0 ${vb[0]} ${vb[1]}" preserveAspectRatio="none"><path d="${path}" fill="${fill}"/></svg></div>`
  }
  if (el.type === 'image' && el.src) {
    return `<div class="el" data-id="${esc(el.id)}" style="${box}${rot}"><img src="${esc(el.src)}" alt="" style="width:100%;height:100%;object-fit:cover"/></div>`
  }
  return `<div class="el el-unsupported" data-id="${esc(el.id)}" style="${box}${rot}">${esc(el.type || 'unknown')}</div>`
}

function renderSlide(slide, i) {
  const bg = slide.background && slide.background.color ? slide.background.color : '#ffffff'
  const els = (slide.elements || []).map(renderElement).join('')
  return `<section class="slide" data-index="${i}" data-id="${esc(slide.id)}" style="background:${esc(bg)}">${els}</section>`
}

/** 只渲染页面部分（编辑器预览用，JS 负责缩放）。 */
export function renderSlidesHtml(deck) {
  return (deck.slides || []).map(renderSlide).join('')
}

/** 独立 HTML（可直接双击打开 / 传阅 / 存档）。 */
export function renderStandaloneHtml(deck, opts = {}) {
  const title = esc(deck.title || '稿件编译产物')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${title}</title>
<style>
  :root{--w:1000;--h:562.5}
  *{box-sizing:border-box}
  body{margin:0;background:#0b0e14;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
  .deck{padding:24px;display:flex;flex-direction:column;gap:24px;align-items:center}
  .slide{position:relative;width:1000px;height:562.5px;overflow:hidden;flex:0 0 auto;
    box-shadow:0 8px 32px rgba(0,0,0,.45);border-radius:2px}
  .el{position:absolute}
  .el-text{overflow:hidden}
  .el-text p{margin:0;line-height:1.32;white-space:pre-wrap;word-break:break-word}
  .el-shape svg{display:block;width:100%;height:100%}
  .el-unsupported{outline:1px dashed #f59e0b;color:#f59e0b;font:12px/1.4 monospace;padding:4px}
  @media print{
    body{background:#fff}
    .deck{padding:0;gap:0}
    .slide{box-shadow:none;page-break-after:always;border-radius:0}
  }
</style></head>
<body><div class="deck">${renderSlidesHtml(deck)}</div>
<script>
  // 等比缩放到视口宽度（画布逻辑坐标恒为 1000×562.5，不做二次排版）
  function fit(){
    var w = Math.min(document.documentElement.clientWidth - 48, 1280)
    var s = w / 1000
    document.querySelectorAll('.slide').forEach(function(el){
      el.style.transformOrigin = 'top center'
      el.style.transform = 'scale(' + s + ')'
      el.style.marginBottom = (562.5 * (s - 1)) + 'px'
    })
  }
  addEventListener('resize', fit); fit()
</script>
</body></html>`
}
