/**
 * 稿件 → deck 的「落地」层。
 *
 * 单一真源之后这里只剩一件事：把「编译结果」写进工作台时，尽量只动真正变了的页。
 * 整份 load 会让编辑器重画整份 deck——用户看到的就是「先变白、再变蓝、最后才删页」。
 *
 * 曾经这里还有 applyPresentation / applyGeometry：把工作台上人工拖过的框、单独调过的
 * 底色搬到新产物上。那是第二条真源，也是「改字把蓝色打回白色」「只挪了个位置被判
 * drift」这类 bug 的根。现在视觉层（background / accent / notes / image）已经写进稿件
 * 语法，deck 是稿件的纯函数，那两层被删掉了。工作台画布上的手动改动只影响当前画面，
 * 下一次改稿会被重排——这是单一真源的代价，也已经写进 instructions 告诉模型。
 *
 * 剩下的配对难点是 id：编译产物的 id 里带页序号（lt_bullets_3），删掉第 7 页之后
 * 后面每页的 id 都会变。所以 diff 按「内容签名」而不是按 id 配。
 */

const textOf = (e) => String(e.content ?? e.text ?? e.value ?? '')

/** 比较两页时忽略 id：编译产物的 id 里带页序号，删一页后面全变，
 *  但那些页的内容一个字都没动——不该为此重画。 */
const withoutIds = (s) => JSON.stringify(s, (k, v) => (k === 'id' ? undefined : v))
const samePage = (a, b) => withoutIds(a) === withoutIds(b)

/** 内容签名：忽略 id、几何、背景，只认「这一页由哪些元素、什么文字构成」。 */
export function slideSig(slide) {
  const els = (slide && slide.elements ? slide.elements : []).map(
    (e) => `${e.type || ''}:${textOf(e)}`,
  )
  return `${slide && slide.layout ? slide.layout : ''}\u0002${els.join('\u0001')}`
}

function lcsPairs(a, b) {
  const n = a.length
  const m = b.length
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const pairs = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) { pairs.push([i, j]); i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++
    else j++
  }
  return pairs
}

/**
 * 最小 op 序列。返回 null 表示「这次别打补丁」，调用方退回一次 load。
 * 之所以要算 LCS：删一页会让后面每页的文字/签名都还在，但 id 全变；
 * 按 id 比会得出「删 1 页 + 改 20 页」，按签名比才是「删 1 页」。
 */
export function deckDiffOps(prev, next, { limit = 60 } = {}) {
  const p = (prev && prev.slides) || []
  const n = (next && next.slides) || []
  if (!p.length) return null
  if (JSON.stringify(prev.theme || null) !== JSON.stringify(next.theme || null)) return null

  const pairs = lcsPairs(p.map(slideSig), n.map(slideSig))
  const keptPrev = new Set(pairs.map(([i]) => i))
  const keptNext = new Set(pairs.map(([, j]) => j))

  const freePrev = p.map((_, i) => i).filter((i) => !keptPrev.has(i))
  const freeNext = n.map((_, j) => j).filter((j) => !keptNext.has(j))

  /* 剩下的一对一按顺序认成「改过的页」：它们应该走 update-slide，而不是删了再加。
   * 这样改一页只重画那一页，不会整份重排。 */
  const target = new Map()
  for (const [i, j] of pairs) target.set(j, i)
  const paired = Math.min(freePrev.length, freeNext.length)
  for (let x = 0; x < paired; x++) target.set(freeNext[x], freePrev[x])

  const ops = []
  const keep = new Set(target.values())
  for (let i = p.length - 1; i >= 0; i--) if (!keep.has(i)) ops.push({ op: 'remove-slide', index: i })
  if (ops.length > 20) return null

  const cur = p.map((_, i) => i).filter((i) => keep.has(i))
  for (let j = 0; j < n.length; j++) {
    const i = target.get(j)
    if (i == null) {
      ops.push({ op: 'add-slide', index: j, slide: n[j] })
      cur.splice(j, 0, -1 - j)
      continue
    }
    const at = cur.indexOf(i)
    if (at !== j) {
      ops.push({ op: 'move-slide', from: at, to: j })
      const [x] = cur.splice(at, 1)
      cur.splice(j, 0, x)
    }
    if (!samePage(p[i], n[j])) {
      ops.push({ op: 'update-slide', index: j, slide: n[j] })
    }
  }
  return ops.length <= limit ? ops : null
}
