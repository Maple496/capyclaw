/**
 * 内核端口：能力模块唯一允许接触的 I/O 面。
 *
 * engine —— 浏览器引擎控制器（lib 侧 src/mcp/engine.mjs；relay 启动后
 *           setEngine 绑定「实例」或「解析器函数」，能力经 ctx.engine.* 调用；
 *           模块级 registry 在未绑定时调用会得到结构化 ENGINE_UNBOUND 错误）。
 *           F2 每会话隔离：relay 绑定的是解析器 () => sessionEngines.current()，
 *           每次调用现场按当前会话（ALS）解析到那个会话自己的引擎——所以包装是
 *           async 的，能力侧统一 await ctx.engine.*（同步方法也经此异步化）。
 * server —— relay 侧注入的工作台地址（capabilities 报告用）。
 */
const ENGINE_METHODS = [
  'navigate', 'snapshot', 'click', 'fill', 'press', 'select', 'scroll', 'act', 'drag',
  'wait', 'history', 'tabsAction', 'screenshot', 'screenshotBuffer',
  'evaluate', 'close', 'status', 'actionLog',
]

let currentEngine = null
let serverUrl = ''

/** relay 绑定引擎：实例（旧单引擎形态）或解析器函数（F2 每会话，返回引擎或 Promise<引擎>）。 */
export function setEngine(engine) {
  currentEngine = engine || null
}

/** relay 绑定工作台地址（capabilities 报告展示用）。 */
export function setServerUrl(url) {
  serverUrl = String(url || '')
}

export function getEngine() {
  return currentEngine
}

export function createKernelPorts({ serverBaseUrl = '' } = {}) {
  const base = serverBaseUrl || serverUrl
  const engine = {}
  for (const method of ENGINE_METHODS) {
    engine[method] = async (...args) => {
      /* F2：currentEngine 可以是解析器函数（每会话现场解析），也可以是实例（兼容旧形态）。 */
      const eng = typeof currentEngine === 'function' ? await currentEngine() : currentEngine
      if (!eng || typeof eng[method] !== 'function') {
        throw Object.assign(new Error('引擎未绑定（relay 未完成装配）'), {
          code: 'ENGINE_UNBOUND',
          hint: '该调用应经 relay 的 /mcp 进入；独立 import 工具面时没有引擎实例。',
        })
      }
      return eng[method](...args)
    }
  }
  return {
    engine,
    server: {
      url: () => base,
    },
  }
}

export const KERNEL_PORT_NAMES = Object.freeze(['engine', 'server'])
