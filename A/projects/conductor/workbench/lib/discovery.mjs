/**
 * 能力发现客户端：只经公共 toolHost 的描述符面（tools.descriptors >= 1.1.0）。
 * conductor 不 import 任何套件——它按「类型/名字」发现能力，提供方是谁无关紧要。
 */
export function createDiscovery(toolHost) {
  if (!toolHost || typeof toolHost.discoverCapabilities !== 'function') {
    const e = new Error('toolHost 缺少描述符面（需 @capyclaw/tool-host >= 0.2.0 / tools.descriptors ^1.1.0）')
    e.code = 'DESCRIPTOR_FACE_UNAVAILABLE'
    throw e
  }
  return {
    discover(query = {}) { return toolHost.discoverCapabilities(query) },
    catalog() { return toolHost.capabilityCatalog() },
  }
}
