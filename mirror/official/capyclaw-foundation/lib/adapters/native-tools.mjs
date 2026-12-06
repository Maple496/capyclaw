/**
 * native-tools@1 适配器：把一组 DSH 原生工具（ctx.tools.register）注册进宿主。
 *
 * 与 tool-provider@1 的区别：那边面向的是工具面注册表（MCP / toolHost 的
 * TOOLS/TOOL_IMPL 形状），这边是 DSH 自己的 tools 服务（file_* 这类进程内工具）。
 *
 * 应用侧写法：
 *   nativeTools({ provide: () => [ { name: 'file_put', ... }, ... ] })
 *
 * provide() 必须同步返回数组（或 { tools: [...] }）；每项必须有非空 name。
 * 注册失败时先回收已注册的工具再抛出，避免半挂载。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'
import { getService } from '../ctx-service.mjs'

export const kind = 'native-tools@1'

const normalize = (provided) => {
  if (Array.isArray(provided)) return provided
  if (provided && Array.isArray(provided.tools)) return provided.tools
  return null
}

export function createNativeToolsAdapter({ log }) {
  return {
    kind,
    compile(impl, { spec, config, context }) {
      /* 必须走 getService，不能直接读 context.ctx.tools：Cordis 的 ctx 是 Proxy，
       * 未写进 inject 的服务属性访问会直接抛 `cannot get property "tools" without inject`。
       * 标准插件只 inject 'os'（宿主服务名不外泄是 ABI 的设计），所以 ctx.tools 在生产
       * 宿主里必然抛错——2026-12-03 桌面宿主启动即 fatal 就是这一行。
       * getService 走 ctx.get/reflect.get/store 扫描，三种读法都不要求 inject。 */
      const tools = getService(context?.ctx, 'tools')
      if (!tools || typeof tools.register !== 'function') {
        throw new AbiError(ERROR_CODES.E_CAP_MISSING,
          'ctx.tools 不可用：无法注册原生工具', { plugin: spec.name, capability: 'os.native-tools' })
      }

      let list
      try {
        list = normalize(impl.provide({ spec, config, log, os: context?.os }))
      } catch (error) {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          `原生工具构建失败：${error.message}`, { plugin: spec.name, cause: error })
      }
      if (!list) {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          'provide() 必须返回工具数组或 { tools } 形状的对象', { plugin: spec.name })
      }

      const disposers = []
      try {
        for (const tool of list) {
          if (!tool || typeof tool.name !== 'string' || tool.name.length === 0) {
            throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
              '原生工具必须有非空 name', { plugin: spec.name })
          }
          const off = tools.register(tool)
          if (typeof off === 'function') disposers.push(off)
        }
      } catch (error) {
        for (const off of disposers.reverse()) {
          try { off() } catch { /* 回收失败不掩盖原始错误 */ }
        }
        if (error instanceof AbiError) throw error
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          `原生工具注册失败：${error?.message || error}`, { plugin: spec.name, cause: error })
      }

      log?.debug?.(`[foundation] ${spec.name} 注册 ${list.length} 个原生工具`)
      return {
        tools: list,
        start: typeof impl.start === 'function'
          ? () => impl.start({ tools: list, spec, config, log, os: context?.os })
          : undefined,
        dispose() {
          for (const off of disposers.reverse()) {
            try { off() } catch (error) {
              log?.warn?.(`[foundation] ${spec.name} 撤销原生工具失败：${error?.message || error}`)
            }
          }
          disposers.length = 0
        },
      }
    },
  }
}
