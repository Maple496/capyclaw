import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDeck } from '../src/core/deck-layout.js'
import { auditDeck } from '../src/core/audit.js'
import {
  emOf, emUnits, measureText, elementFontSize, LINE_HEIGHT,
} from '../src/core/measure.js'
import {
  formatInspect, inspectDeck, layoutOfSlide, measureElement, paragraphsOf, plainOf, resolveSlide,
} from '../src/core/inspect.js'

const codes = (page) => page.issues.map((issue) => issue.code)

test('量尺：全角按 1em、数字按 0.56em 累加，行数按框宽折行', () => {
  assert.equal(emOf('深'), 1)
  assert.equal(emOf('0'), 0.56)
  assert.equal(emUnits('深'), 1)
  assert.ok(Math.abs(emUnits('00') - 1.12) < 1e-9)

  /* 3 个汉字 60px、框宽 180px：一行 3 个正好放下 */
  const one = measureText('深圳湾', { width: 180, fontSize: 60 })
  assert.equal(one.lines, 1)
  assert.equal(one.need, Math.round(60 * LINE_HEIGHT))

  /* 同样字号、框宽 90px：只能放 1.5 个字 → 2 行 */
  const two = measureText('深圳湾', { width: 90, fontSize: 60 })
  assert.equal(two.lines, 2)
  assert.equal(two.need, Math.round(2 * 60 * LINE_HEIGHT))
})

test('"1,720 万" 这种中文夹数字不会被误判成两行', () => {
  /* 旧算法按「整串含 CJK 就当每字 1em」算：7 个字 × 60px = 420px，290px 的框判 2 行。
     逐字 em 累加是 3.84em，60px 下只有 230px，一行放得下。 */
  const m = measureText('1,720 万', { width: 290, fontSize: 60 })
  assert.equal(m.lines, 1)
  assert.equal(m.need, Math.round(60 * LINE_HEIGHT))
})

test('纯文本提取：<p>/<br> 都算换行，标签与实体被还原', () => {
  assert.deepEqual(paragraphsOf('<p style="font-size: 20px">甲</p><p>乙</p>'), ['甲', '乙'])
  assert.deepEqual(paragraphsOf('甲<br>乙'), ['甲', '乙'])
  assert.equal(plainOf('<p>a &amp; b</p>'), 'a & b\n')
})

test('字号取 content 里 inline 的最大值，没有则退回默认 20', () => {
  const el = { type: 'text', content: '<p style="font-size: 44px">价值</p>' }
  assert.equal(elementFontSize(el, (e) => e.content), 44)
  assert.equal(elementFontSize({ type: 'text', content: '<p>无字号</p>' }, (e) => e.content), 20)
})

test('stat 版式自己算字号：带单位的长数字不会折成两行压标签', () => {
  /* 真实稿件里的三组：1798.95万 / 1997 km² / 45 年。
     固定 60px 时「1798.95万」要折成两行（180px）压住标签——版式现在按最长的一组缩字号。 */
  const deck = buildDeck({
    title: '体检样例',
    slides: [{
      layout: 'stat',
      title: '关键指标',
      stats: [
        { value: '1798.95万', label: '2024 年末常住人口' },
        { value: '1997 km²', label: '陆域面积' },
        { value: '45 年', label: '1980 年设特区' },
      ],
    }],
  })
  const page = inspectDeck(deck).pages[0]
  assert.equal(page.layout, 'stat')
  assert.deepEqual(codes(page), [])
  const value = page.elements.find((el) => el.id === 'lt_st_val_0_0')
  assert.ok(value.fontSize < 60, `字号应缩到一行放得下，实际 ${value.fontSize}px`)
  assert.ok(value.fontSize >= 34, '不应小于 34px')
  assert.equal(value.lines, 1)
  /* 三组数字共用一个字号：三列视觉一致 */
  const sizes = page.elements.filter((el) => /^lt_st_val_/.test(el.id)).map((el) => el.fontSize)
  assert.equal(new Set(sizes).size, 1)
})

test('体检能看见数字溢出并指出压住哪个标签（盒子被改小或导入的 deck）', () => {
  const deck = {
    title: 't',
    slides: [{
      id: 'lt_stat_0',
      elements: [
        { type: 'text', id: 'v', left: 60, top: 190, width: 277, height: 110, content: '<p style="font-size: 60px">一万二千三百</p>' },
        { type: 'text', id: 'lab', left: 60, top: 310, width: 277, height: 60, content: '<p style="font-size: 16px">常住人口</p>' },
      ],
    }],
  }
  const page = inspectDeck(deck).pages[0]
  const overflow = page.issues.find((issue) => issue.code === 'text-overflow')
  assert.ok(overflow, '应该报 text-overflow')
  assert.equal(overflow.element, 'v')
  assert.equal(overflow.severity, 'error')
  assert.equal(overflow.collidesWith, 'lab')
  assert.match(overflow.message, /会压住下面 lab「常住人口」/)
})

test('体检数字与审计一致：同一处溢出两边都报 text-overflow', () => {
  const deck = buildDeck({
    title: '一致性',
    /* 28 个汉字标题：880px 宽 32px 字号一行只放 27.5 字 → 折成 2 行 96px，
       挤进 70px 的标题框。两个工具必须同时看见它。 */
    slides: [{ layout: 'bullets', title: '甲'.repeat(28), bullets: ['乙'] }],
  })
  const audit = auditDeck(deck)
  const inspect = inspectDeck(deck)
  const audited = audit.issues.filter((issue) => issue.code === 'text-overflow').map((i) => i.element)
  const inspected = inspect.pages[0].issues.filter((i) => i.code === 'text-overflow').map((i) => i.element)
  assert.ok(audited.length > 0, '审计应报溢出')
  assert.deepEqual(inspected.sort(), audited.sort())
})

test('越界：元素跑出画布会被标成 error', () => {
  const deck = {
    title: 't',
    slides: [{
      id: 'lt_bullets_0',
      elements: [{ type: 'text', id: 'x', left: 900, top: 40, width: 300, height: 60, content: '<p style="font-size: 20px">右边超了</p>' }],
    }],
  }
  const page = inspectDeck(deck).pages[0]
  const outside = page.issues.find((issue) => issue.code === 'outside')
  assert.ok(outside)
  assert.equal(outside.severity, 'error')
  assert.match(outside.message, /右边到 1200/)
})

test('重叠：两个文本框压在一起会被标出来（元素顺序即 z 序）', () => {
  const deck = {
    title: 't',
    slides: [{
      id: 'lt_bullets_0',
      elements: [
        { type: 'text', id: 'a', left: 60, top: 150, width: 400, height: 80, content: '<p style="font-size: 20px">上面的字</p>' },
        { type: 'text', id: 'b', left: 60, top: 160, width: 400, height: 80, content: '<p style="font-size: 20px">下面的字</p>' },
      ],
    }],
  }
  const page = inspectDeck(deck).pages[0]
  const overlap = page.issues.find((issue) => issue.code === 'overlap')
  assert.ok(overlap)
  assert.deepEqual(overlap.elements, ['a', 'b'])
  assert.match(overlap.message, /重叠 \d+%/)
})

test('字号过小是 warning，不会把正常页判成 error；空槽位不报', () => {
  const deck = {
    title: 't',
    slides: [{
      id: 'lt_bullets_0',
      elements: [
        { type: 'text', id: 'tiny', left: 60, top: 150, width: 400, height: 20, content: '<p style="font-size: 8px">脚注</p>' },
        /* 版式允许 kicker/sub/foot 为空，空文案不是问题 */
        { type: 'text', id: 'empty', left: 60, top: 200, width: 400, height: 20, content: '<p style="font-size: 20px"></p>' },
      ],
    }],
  }
  const page = inspectDeck(deck).pages[0]
  assert.deepEqual(codes(page), ['font-small'])
  assert.equal(page.errors, 0)
})

test('页码解析：1 起的页号、#p3、slide id、标题片段；越界与找不到分开报', () => {
  const deck = buildDeck({
    title: 't',
    slides: [
      { layout: 'cover', title: '深圳城市观察' },
      { layout: 'stat', title: '关键指标' },
      { layout: 'bullets', title: '下一步' },
    ],
  })
  assert.equal(resolveSlide(deck, 3), 2)
  assert.equal(resolveSlide(deck, '3'), 2)
  assert.equal(resolveSlide(deck, '#p2'), 1)
  assert.equal(resolveSlide(deck, deck.slides[1].id), 1)
  assert.equal(resolveSlide(deck, '关键指标'), 1)
  assert.equal(resolveSlide(deck, '9'), -1)
  assert.equal(resolveSlide(deck, '不存在的页'), -2)
  assert.equal(resolveSlide(deck, null), null)
})

test('版式名从 slide.id 反推，导入的 deck 没有版式名', () => {
  assert.equal(layoutOfSlide({ id: 'lt_stat_4' }), 'stat')
  assert.equal(layoutOfSlide({ id: 'lt_chart_page_2' }), 'chart')
  assert.equal(layoutOfSlide({ id: 'slide_abc' }), '')
})

test('报告格式：干净的页只占一行，指定页会全列元素', () => {
  const deck = buildDeck({
    title: 't',
    slides: [
      { layout: 'cover', title: '封面' },
      { layout: 'bullets', title: '要点', bullets: ['甲', '乙'] },
    ],
  })
  const whole = formatInspect(inspectDeck(deck))
  assert.match(whole, /第 1 页 · cover · \d+ 个元素 · 无问题/)
  assert.equal(whole.split('\n').filter((line) => line.startsWith('  ')).length, 0)

  const one = formatInspect(inspectDeck(deck, { only: 1 }), {})
  assert.match(one, /第 2 页/)
  assert.ok(one.split('\n').filter((line) => line.startsWith('  lt_')).length >= 3, '指定页应列出全部元素')
})

test('单个元素量尺：行数/所需高度按段落累加（多段之间 5px）', () => {
  const el = {
    type: 'text', id: 'm', left: 0, top: 0, width: 200, height: 100,
    content: '<p style="font-size: 20px">第一段</p><p style="font-size: 20px">第二段</p>',
  }
  const m = measureElement(el)
  assert.equal(m.lines, 2)
  assert.equal(m.need, 20 * LINE_HEIGHT * 2 + 5)
})

/* ---- 真实 deck 上抓到的两类误报（深圳城市观察，17 页） ---- */

test('短标题 + 右侧配图不算重叠：按字墨矩形比，不按文本框比', () => {
  /* 真实版式：封面标题框 880 宽，但只写了两个字；配图在 520,160。
     拿文本框比会得到「重叠 48%」，画面上它们根本不挨着。 */
  const deck = {
    title: 't',
    slides: [{
      id: 'lt_cover_0',
      elements: [
        { type: 'text', id: 'lt_cover_title_0', left: 60, top: 160, width: 880, height: 95, content: '<p style="font-size: 50px"><strong>深圳</strong></p>' },
        { type: 'image', id: 'img', left: 520, top: 160, width: 420, height: 280, src: '/media/abc' },
      ],
    }],
  }
  const page = inspectDeck(deck).pages[0]
  assert.deepEqual(codes(page), [])

  /* 标题写满一整行时，字确实会顶到图上——这时必须报 */
  const long = {
    title: 't',
    slides: [{
      id: 'lt_cover_0',
      elements: [
        { type: 'text', id: 'lt_cover_title_0', left: 60, top: 160, width: 880, height: 95, content: `<p style="font-size: 50px">${'深圳向海而生'.repeat(3)}</p>` },
        { type: 'image', id: 'img', left: 520, top: 160, width: 420, height: 280, src: '/media/abc' },
      ],
    }],
  }
  const hit = inspectDeck(long).pages[0]
  assert.ok(codes(hit).includes('overlap'), '写满的标题压到图必须报')
})

test('行盒留白不算溢出：60px 数字放进 80px 盒（差 10px）不报', () => {
  /* 真实 deck 第 6/10/13 页就是这样：编辑器把 110px 的槽位改成了 80px，
     60px 字号的行盒 90px —— 差 10px，画面上字好好的。 */
  const deck = {
    title: 't',
    slides: [{
      id: 'lt_stat_0',
      elements: [{
        type: 'text', id: 'v', left: 60, top: 190, width: 277, height: 80,
        content: '<p style="font-size: 60px; text-align: center"><strong>3.68</strong></p>',
      }],
    }],
  }
  assert.deepEqual(codes(inspectDeck(deck).pages[0]), [])

  /* 少一整行才会被看见：盒子只有一行高、文字两行 */
  const cramped = {
    title: 't',
    slides: [{
      id: 'lt_stat_0',
      elements: [{
        type: 'text', id: 'v', left: 60, top: 190, width: 277, height: 100,
        content: `<p style="font-size: 60px">${'一'.repeat(12)}</p>`,
      }],
    }],
  }
  const page = inspectDeck(cramped).pages[0]
  assert.ok(codes(page).includes('text-overflow'))
})

test('贴边按字墨判，不按文本框判：宽框 + 短文案不算贴边', () => {
  /* 真实案例：用户把封面副标题框拖到 x=107、宽 880（右边界 987，离画布只剩 13px），
     但那一行只写 20 个字、离右边还有 400 多像素。拿框去判会报一条假警报。 */
  const deck = {
    title: 't',
    slides: [{
      id: 'lt_cover_0',
      elements: [{
        type: 'text', id: 'sub', left: 107, top: 319, width: 880, height: 52,
        content: `<p style="font-size: 21px">${'四'.repeat(20)}</p>`,
      }],
    }],
  }
  assert.deepEqual(codes(inspectDeck(deck).pages[0]), [])

  /* 真的写满一整行、顶到右边 → 必须报 */
  const wide = {
    title: 't',
    slides: [{
      id: 'lt_cover_0',
      elements: [{
        type: 'text', id: 'sub', left: 60, top: 319, width: 940, height: 52,
        content: `<p style="font-size: 21px">${'四'.repeat(44)}</p>`,
      }],
    }],
  }
  assert.ok(codes(inspectDeck(wide).pages[0]).includes('near-edge'))
})

test('挤出去的文字只报一次「溢出」，不再重复报「重叠」', () => {
  const deck = buildDeck({
    title: 't',
    slides: [{
      layout: 'cover',
      /* 24 字标题 + 右侧配图：标题列收窄到 520px，50px 字号排 2 行 150px，盒子 120px */
      title: '一个特别长的封面标题用来触发换行溢出问题',
      subtitle: '副标题',
      image: '/media/abc',
    }],
  })
  const page = inspectDeck(deck).pages[0]
  assert.deepEqual(codes(page), ['text-overflow'])
  const issue = page.issues[0]
  assert.equal(issue.element, 'lt_cover_title_0')
  assert.equal(issue.collidesWith, 'lt_cover_sub_0')
  assert.equal(issue.severity, 'error')
})
