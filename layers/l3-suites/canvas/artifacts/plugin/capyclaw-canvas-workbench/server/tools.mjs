/** 工具 facade：能力清单在 tools/capabilities/，registry 派生工具面。 */
export { createRegistry, CAPABILITIES, TOOLS, TOOL_IMPL, TOOL_META, FEATURES, ROUTING } from './tools/index.mjs'
export { setLocalSession, setShadowProbe } from './bridge-client.mjs'
