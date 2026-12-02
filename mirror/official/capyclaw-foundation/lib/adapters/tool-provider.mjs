/**
 * tool-provider@1 适配器：描述符里的 provide() 产出注册表，内核负责注册与反注册。
 *
 * 应用侧写法：
 *   toolProvider({ namespace: 'browser', provide: () => registry })
 *
 * 工具实现不经过 foundation，foundation 只决定「什么时候挂上去、挂到哪个命名空间」。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

export const kind = 'tool-provider@1'

export function createToolProviderAdapter({ host, log }) {
  return {
    kind,
    compile(impl, { spec, config, context }) {
      const tools = host.tools()
      if (!tools?.register) {
        throw new AbiError(ERROR_CODES.E_CAP_MISSING,
          'ctx.toolHost 不可用：无法注册工具面', { plugin: spec.name, capability: 'os.tools' })
      }

      let registry
      try {
        registry = impl.provide({ spec, config, log, os: context?.os })
      } catch (error) {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          `工具注册表构建失败：${error.message}`, { plugin: spec.name, cause: error })
      }
      if (!registry || !Array.isArray(registry.TOOLS)) {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          'provide() 必须返回 { TOOLS, TOOL_IMPL } 形状的注册表', { plugin: spec.name })
      }

      /* prefixNamespace=false 用于工具名已经自带命名空间的存量注册表，
       * 避免 browser_navigate 被注册成 browser_browser_navigate。 */
      const namespace = impl.prefixNamespace === false ? '' : impl.namespace
      const dispose = tools.register(registry, {
        namespace,
        instructions: impl.instructions,
        capabilities: impl.capabilities,
      })
      log?.debug?.(`[foundation] ${spec.name} 注册 ${registry.TOOLS.length} 个工具（${namespace || '无前缀'}）`)
      return {
        registry,
        dispose: typeof dispose === 'function' ? dispose : () => {},
      }
    },
  }
}
