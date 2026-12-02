/**
 * 输入通道：鼠标 / 滚轮 / 键盘事件在这里统一出口。
 *
 * 为什么要单独一层：
 * - 无头 Chromium 里「发一个输入事件」的成本几乎完全取决于**是否逐条等待协议回执**。
 *   实测（bench/probe-input-batch.mjs，headless chromium 156）：
 *     · 顺序 await 4 个 Input.dispatchMouseEvent ≈ 48.7ms（每个事件等一帧渲染 ~16.5ms）
 *     · 一次并发发出同样 4 个事件 ≈ 4.3ms（CDP 队列保序，浏览器自己合并同一帧内的移动）
 *     · locator.click() 25.6ms（Playwright 的稳定帧 + actionability 轮询）
 *     · 我们自己命中校验后直发 pressed+released ≈ 2.6ms
 *   所以：移动轨迹一次发完、按下/松开一起发，既快又不改变页面上看到的事件顺序。
 * - 拟人轨迹的**事件数量与形态**由 human.mjs 决定，这里只负责把点与键送进页面，
 *   两边都不重复实现对方的职责（单一真源）。
 * - 假页面/老驱动没有 CDP 时整体退化为 page.mouse / page.keyboard，语义不变。
 */

const sessions = new WeakMap()

function cdpSession(page) {
  const cached = sessions.get(page)
  if (cached) return cached
  let session = null
  try {
    if (typeof page.context === 'function' && typeof page.context().newCDPSession === 'function') {
      session = page.context().newCDPSession(page)
    }
  } catch {
    session = null
  }
  if (!session) return null
  session.catch(() => null)
  sessions.set(page, session)
  return session
}

async function resolveSession(page) {
  const pending = cdpSession(page)
  if (!pending) return null
  try {
    return await pending
  } catch {
    sessions.delete(page)
    return null
  }
}

function fallback(page) {
  const mouse = page.mouse || {}
  const keyboard = page.keyboard || {}
  return {
    kind: 'page',
    hasPointer: typeof mouse.click === 'function',
    hasWheel: typeof mouse.wheel === 'function',
    hasKeyboard: typeof keyboard.type === 'function',
    async move(points) {
      for (const point of points) {
        if (typeof mouse.move !== 'function') return
        await mouse.move(point.x, point.y)
      }
    },
    async click(x, y, holdMs) {
      if (typeof mouse.click !== 'function') throw new Error('INPUT_UNAVAILABLE')
      await mouse.click(x, y)
      if (holdMs > 0) await page.waitForTimeout(holdMs)
    },
    async wheel(steps) {
      for (const step of steps) {
        if (typeof mouse.wheel !== 'function') throw new Error('INPUT_UNAVAILABLE')
        await mouse.wheel(0, step.dy)
      }
    },
    async type(text) {
      if (typeof keyboard.type !== 'function') throw new Error('INPUT_UNAVAILABLE')
      await keyboard.type(text)
    },
    async insertText(text) {
      if (typeof keyboard.insertText === 'function') await keyboard.insertText(text)
      else if (typeof keyboard.type === 'function') await keyboard.type(text)
      else throw new Error('INPUT_UNAVAILABLE')
    },
    async press(key) {
      if (typeof keyboard.press !== 'function') throw new Error('INPUT_UNAVAILABLE')
      await keyboard.press(key)
    },
  }
}

/**
 * 为一个页面取输入通道（同一页面复用同一个 CDP 会话，避免每次动作重开）。
 * 返回的方法全部是「把事件送进页面」的原语，不含任何拟人/重试策略。
 */
export async function openInput(page) {
  const session = await resolveSession(page)
  if (!session) return fallback(page)
  const send = (method, params) => session.send(method, params)
  return {
    kind: 'cdp',
    hasPointer: true,
    hasWheel: true,
    hasKeyboard: true,
    /** 一次并发发完整条轨迹：协议保序，页面最终停在最后一个点。 */
    async move(points) {
      if (!points.length) return
      await Promise.all(points.map((point) => send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: point.x, y: point.y, button: 'none', buttons: 0,
      }).catch(() => null)))
    },
    /** 按下与松开一起发；两者之间只在需要「按住时长」时才等待。 */
    async click(x, y, holdMs) {
      const press = send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1,
      })
      if (holdMs > 0) {
        await press.catch(() => null)
        await page.waitForTimeout(holdMs)
        await send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1,
        }).catch(() => null)
        return
      }
      await Promise.all([
        press.catch(() => null),
        send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1,
        }).catch(() => null),
      ])
    },
    /** 滚轮：分段并发送达，浏览器按队列逐条滚动，总位移等于各段之和。 */
    async wheel(steps) {
      if (!steps.length) return
      await Promise.all(steps.map((step) => send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: step.x, y: step.y, deltaX: 0, deltaY: step.dy,
      }).catch(() => null)))
    },
    async type(text) {
      await page.keyboard.type(text)
    },
    async insertText(text) {
      if (typeof page.keyboard.insertText === 'function') await page.keyboard.insertText(text)
      else await page.keyboard.type(text)
    },
    async press(key) {
      await page.keyboard.press(key)
    },
  }
}

/** 页面关闭时释放会话缓存（引擎在 registerPage 的 close 回调里调用）。 */
export function closeInput(page) {
  const pending = sessions.get(page)
  sessions.delete(page)
  if (!pending) return
  Promise.resolve(pending).then((session) => session.detach().catch(() => null)).catch(() => null)
}
